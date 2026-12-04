// One "pod": an HTTP server for one service, running the code in services/<id>.mjs behind an Envoy-like sidecar.
//   node runtime/service-host.mjs <service-id>
// Started by the supervisor (IPC: mesh/endpoints/reload in, ready/crash/tel out; see PROTOCOL.md). Started by hand,
// it runs with default policy and drops its telemetry, which is handy for debugging a service on its own.

import http from "node:http";
import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EDGE, RATE_LIMIT_FILTER, SERVICES, configMapOf } from "./topology.mjs";
import { createSidecar, durationMs, flagDetail, hex, isoBst } from "./sidecar.mjs";

const SERVICE = process.argv[2];
if (!SERVICES[SERVICE]) {
  console.error(`usage: node runtime/service-host.mjs <${Object.keys(SERVICES).join("|")}>`);
  process.exit(2);
}
const PORT = SERVICES[SERVICE].port;
const IS_GATEWAY = SERVICE === EDGE.gateway;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MODULE_PATH = join(ROOT, "services", `${SERVICE}.mjs`);
const MAX_BODY = 1_000_000;

let pod = process.env.POD_NAME || `${SERVICE}-local`;
let version = process.env.CODE_VERSION || codeHash();
let handler = null;

function codeHash() {
  try {
    return createHash("sha256").update(readFileSync(MODULE_PATH)).digest("hex").slice(0, 12);
  } catch {
    return String(Date.now());
  }
}

// ---------------------------------------------------------------- IPC + telemetry

const ipc = typeof process.send === "function";
function send(msg, cb) {
  if (!ipc || !process.connected) return cb?.();
  try {
    process.send(msg, undefined, {}, () => cb?.());
  } catch {
    cb?.();
  }
}
// Ctrl+C reaches every process in the console: the supervisor stops the pods, so a pod ignores it.
if (ipc) process.on("SIGINT", () => {});
if (ipc) process.on("disconnect", () => process.exit(0)); // the supervisor is gone: do not linger holding the port

const tel = { requests: [], spans: [], logs: [], metrics: new Map() };
const CAP = 20_000;
const emit = {
  span(s) {
    if (ipc && tel.spans.length < CAP) tel.spans.push(s);
  },
  log(l) {
    if (ipc && tel.logs.length < CAP) tel.logs.push(l);
    else if (!ipc && l.level !== "info") console.log(`[${SERVICE}] ${l.level}: ${l.message}`);
  },
  metric(name, labels, value, agg = "sum") {
    if (!ipc) return;
    const sec = Math.floor(Date.now() / 1000);
    const key = `${name}\u0000${JSON.stringify(labels)}\u0000${sec}`;
    const m = tel.metrics.get(key);
    if (!m) {
      if (tel.metrics.size < CAP) tel.metrics.set(key, { tsMs: sec * 1000, name, labels, value, agg });
    } else m.value = agg === "max" ? Math.max(m.value, value) : m.value + value;
  },
  edge(row) {
    if (ipc && tel.requests.length < CAP) tel.requests.push(row);
  },
};
function flush() {
  if (!ipc) return;
  if (!tel.requests.length && !tel.spans.length && !tel.logs.length && !tel.metrics.size) return;
  const batch = { type: "tel", requests: tel.requests, spans: tel.spans, logs: tel.logs, metrics: [...tel.metrics.values()] };
  tel.requests = [];
  tel.spans = [];
  tel.logs = [];
  tel.metrics = new Map();
  send(batch);
}
setInterval(flush, 500).unref();

const sidecar = createSidecar({ service: SERVICE, emit });

// ---------------------------------------------------------------- loading the service code

async function loadModule() {
  const mod = await import(`${pathToFileURL(MODULE_PATH).href}?v=${encodeURIComponent(version)}`);
  if (typeof mod.handle !== "function") throw new Error(`services/${SERVICE}.mjs must export: async function handle(req, ctx)`);
  return mod.handle;
}

function describe(err) {
  if (!(err instanceof Error)) return String(err);
  const where = (err.stack ?? "").split("\n").find((l) => l.includes(`${SERVICE}.mjs`));
  return `${err.name}: ${err.message}${where ? ` (${where.trim().replace(/^at\s+/, "").replace(/\?v=[^:)]*/, "")})` : ""}`;
}

/** The container dies: tell the supervisor why, then exit (it restarts us with back-off: CrashLoopBackOff). */
function crash(err) {
  const error = describe(err);
  console.error(`[${SERVICE}] crashed: ${error}`);
  flush();
  send({ type: "crash", error }, () => process.exit(1));
  setTimeout(() => process.exit(1), 500).unref();
}

process.on("uncaughtException", (err) => crash(err));
process.on("unhandledRejection", (err) => crash(err));

// ---------------------------------------------------------------- gateway rate limiter (EnvoyFilter)

const bucket = { tokens: null, last: Date.now(), sig: "" };
function rateLimited() {
  const spec = sidecar.getMesh()?.EnvoyFilter?.[RATE_LIMIT_FILTER];
  const tb = spec?.local_rate_limit?.token_bucket;
  if (!tb) return false;
  const max = Number(tb.max_tokens);
  const perFill = Number(tb.tokens_per_fill ?? max);
  const interval = durationMs(tb.fill_interval, 1000);
  if (!Number.isFinite(max) || !Number.isFinite(perFill) || interval <= 0) return false;
  const sig = `${max}/${perFill}/${interval}`;
  const now = Date.now();
  if (bucket.sig !== sig || bucket.tokens === null) {
    bucket.sig = sig;
    bucket.tokens = max;
    bucket.last = now;
  }
  const fills = Math.floor((now - bucket.last) / interval);
  if (fills > 0) {
    bucket.tokens = Math.min(max, bucket.tokens + fills * perFill);
    bucket.last += fills * interval;
  }
  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    return false;
  }
  return true;
}

// ---------------------------------------------------------------- inbound requests

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (d) => {
      size += d.length;
      if (size > MAX_BODY) tooLarge = true;
      else chunks.push(d);
    });
    req.on("end", () => resolve({ text: Buffer.concat(chunks).toString("utf8"), tooLarge }));
    req.on("error", () => resolve({ text: "", tooLarge: false }));
  });
}

function parseTraceparent(h) {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(String(h ?? "").trim());
  return m ? { traceId: m[1], parentSpanId: m[2] } : { traceId: hex(16), parentSpanId: null };
}

function makeCtx(reqInfo, trace, serverSpanId) {
  const log = (level) => (message) =>
    emit.log({ tsMs: Date.now(), service: SERVICE, level, message: String(message), traceId: trace.traceId });
  const call = (service, method, path, body) =>
    sidecar.call({
      dest: service,
      method: String(method || "GET").toUpperCase(),
      path: String(path || "/"),
      body,
      traceId: trace.traceId,
      parentSpanId: serverSpanId,
      requestId: reqInfo.requestId,
      attempt: reqInfo.headers["x-attempt"] ?? 1,
      merchantId: reqInfo.headers["x-merchant-id"],
    });
  return {
    service: SERVICE,
    pod,
    config: { ...(sidecar.getMesh()?.ConfigMap?.[configMapOf(SERVICE)] ?? {}) },
    call,
    async forward(service) {
      const r = await call(service, reqInfo.method, reqInfo.path, reqInfo.body);
      return { status: r.status, body: r.body, flags: r.flags, servedBy: r.servedBy ?? service, pod: r.pod };
    },
    fail(result, message) {
      log("error")(message ?? `call failed with ${result?.status}`);
      const status = Number(result?.status) >= 500 ? Number(result.status) : 502;
      return { status, body: { error: message ?? "upstream failure" }, flags: result?.flags ?? "-", pod: result?.pod };
    },
    log: { info: log("info"), warn: log("warning"), error: log("error") },
    metrics: {
      gauge: (name, labels = {}, value = 0) => emit.metric(String(name), { service: SERVICE, ...labels }, Number(value) || 0, "max"),
      count: (name, labels = {}, n = 1) => emit.metric(String(name), { service: SERVICE, ...labels }, Number(n) || 0, "sum"),
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0))),
  };
}

async function onRequest(req, res) {
  const t0 = Date.now();
  const p0 = performance.now();
  const url = new URL(req.url ?? "/", "http://localhost");
  const trace = parseTraceparent(req.headers.traceparent);
  const serverSpanId = hex(8);
  const requestId = String(req.headers["x-request-id"] ?? `rq-${randomBytes(6).toString("hex")}`);
  const caller = req.headers["x-ops-caller"] ? String(req.headers["x-ops-caller"]) : null;
  const { text, tooLarge } = await readBody(req);

  let result;
  let ownFlags = "-";
  let gatewayFault = false;
  let errorDetail;

  if (tooLarge) {
    result = { status: 413, body: { error: "body too large" } };
  } else if (IS_GATEWAY && rateLimited()) {
    ownFlags = "RL";
    result = { status: 429, body: { error: "local_rate_limited" }, flags: "RL" };
    emit.metric("envoy_http_local_rate_limited", { reporter: SERVICE, filter: RATE_LIMIT_FILTER }, 1, "sum");
  } else {
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    const reqInfo = {
      method: req.method ?? "GET",
      path: url.pathname + url.search,
      route: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body,
      headers: req.headers,
      requestId,
    };
    try {
      if (!handler) throw new Error("service code not loaded");
      result = await handler(reqInfo, makeCtx(reqInfo, trace, serverSpanId));
      if (!result || typeof result !== "object") throw new Error(`handle() returned ${JSON.stringify(result)} instead of { status, body }`);
      const st = Number(result.status ?? 200);
      if (!Number.isInteger(st) || st < 100 || st > 599) throw new Error(`handle() returned an invalid status ${JSON.stringify(result.status)}`);
      result = { ...result, status: st };
    } catch (err) {
      gatewayFault = true;
      errorDetail = err instanceof Error ? err.message : String(err);
      emit.log({ tsMs: Date.now(), service: SERVICE, level: "error", message: `Unhandled exception in ${SERVICE}: ${errorDetail}`, traceId: trace.traceId });
      result = { status: 500, body: { error: "internal error" }, flags: "-" };
    }
  }

  const status = result.status;
  const flags = ownFlags !== "-" ? ownFlags : String(result.flags ?? "-") || "-";
  const payload = result.body === undefined ? "" : JSON.stringify(result.body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "x-envoy-response-flags": flags,
    "x-served-by": SERVICE,
    "x-served-by-pod": pod,
  });
  res.end(payload);

  const latencyMs = Math.round(performance.now() - p0);
  emit.span({
    tsMs: t0,
    durationMs: latencyMs,
    traceId: trace.traceId,
    spanId: serverSpanId,
    parentSpanId: trace.parentSpanId,
    service: SERVICE,
    kind: "SERVER",
    statusCode: status,
    attributes: {
      "http.route": url.pathname,
      "http.request.method": req.method ?? "GET",
      "http.response.status_code": status,
      ...(ownFlags !== "-" ? { "envoy.response_flags": ownFlags } : {}),
      ...(errorDetail ? { "error.detail": errorDetail.slice(0, 200) } : {}),
    },
  });
  if (caller) {
    emit.metric(
      "istio_requests_total",
      { reporter: "destination", source_workload: caller, destination_workload: SERVICE, response_code: String(status), response_flags: "-" },
      1,
      "sum",
    );
  }
  // The service's own request counters (what its own /metrics would export). The gateway's are derived from the
  // edge rows by the collector, so it does not emit them here.
  if (!IS_GATEWAY) {
    emit.metric("http_requests_total", { reporter: SERVICE, service: SERVICE }, 1, "sum");
    if (status >= 500) emit.metric("http_requests_errors_total", { reporter: SERVICE, service: SERVICE, status: String(status) }, 1, "sum");
  }

  if (IS_GATEWAY) {
    const failed = status >= 500 || status === 429;
    const servedBy = gatewayFault ? SERVICE : (result.servedBy ?? EDGE.service);
    emit.edge({
      tsMs: t0,
      route: url.pathname,
      service: servedBy,
      outcome: failed ? "error" : "success",
      attempt: Math.max(1, Number(req.headers["x-attempt"] ?? 1) || 1),
      isCanary: false,
      meshRejected: status === 429 && flags === "RL",
      latencyMs,
      statusCode: status,
      responseFlags: flags,
      requestId,
      merchantId: req.headers["x-merchant-id"] ? String(req.headers["x-merchant-id"]) : undefined,
      pod: result.pod ?? (gatewayFault ? pod : sidecar.getEndpoints()[EDGE.service]?.pod),
    });
    if (failed) {
      emit.log({
        tsMs: t0,
        service: SERVICE,
        level: "warning",
        message:
          `[${isoBst(t0)}] "${req.method} ${url.pathname} HTTP/1.1" ${status} ${flags} ${flagDetail(flags, status)} - "-" 0 ${Buffer.byteLength(payload)} ${latencyMs} - "-" ` +
          `"${req.headers["user-agent"] ?? "-"}" "${requestId}" "${servedBy}" "-"${flags === "RL" ? " x-envoy-ratelimited: true" : ""}`,
        traceId: trace.traceId,
      });
    }
  }
}

// ---------------------------------------------------------------- IPC in

process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "mesh") sidecar.setMesh(msg.mesh);
  else if (msg.type === "endpoints") sidecar.setEndpoints(msg.endpoints);
  else if (msg.type === "reload") {
    version = String(msg.version ?? Date.now());
    if (msg.pod) pod = String(msg.pod);
    try {
      handler = await loadModule();
      send({ type: "ready", pod, version });
    } catch (err) {
      crash(err);
    }
  }
});

// ---------------------------------------------------------------- start

try {
  handler = await loadModule();
} catch (err) {
  crash(err);
}
if (handler) {
  const server = http.createServer((req, res) => {
    onRequest(req, res).catch((err) => {
      emit.log({ tsMs: Date.now(), service: SERVICE, level: "error", message: `host error: ${describe(err)}`, traceId: null });
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end('{"error":"host error"}');
    });
  });
  server.keepAliveTimeout = 65_000;
  server.on("error", (err) => crash(err));
  server.listen(PORT, "127.0.0.1", () => {
    if (!ipc) console.log(`[${SERVICE}] listening on http://127.0.0.1:${PORT} (pod ${pod}, standalone: default policy, telemetry dropped)`);
    send({ type: "ready", pod, version });
  });
}
