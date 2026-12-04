// Envoy-like outbound proxy for one pod. Every ctx.call() goes through here, and here the mesh policy applies:
// connection pool + pending queue (UO), outlier detection (UH), timeouts (UT), retries, connect failures (UF),
// resets (UC). It records what a real sidecar records: a CLIENT span, cluster stats, istio_requests_total
// (reporter=source) and an Envoy access-log line for every non-2xx answer.

import http from "node:http";
import { randomBytes } from "node:crypto";
import { SERVICES, VIRTUAL_SERVICES, clusterName } from "./topology.mjs";

export const hex = (bytes) => randomBytes(bytes).toString("hex");

/** "3s", "500ms", "1.5s", "1m", 3 (seconds) → milliseconds; fallback when absent or unparseable. */
export function durationMs(v, fallback) {
  if (typeof v === "number" && Number.isFinite(v)) return v * 1000;
  if (typeof v !== "string") return fallback;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/.exec(v);
  if (!m) return fallback;
  const n = Number(m[1]);
  return n * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] ?? "s"];
}

const num = (v, fallback) => {
  const n = Number(v);
  return v === undefined || v === null || v === "" || !Number.isFinite(n) ? fallback : n;
};

/** Timestamps in the access log use +06:00, like the platform's fixtures. */
export function isoBst(ms) {
  return new Date(ms + 6 * 3_600_000).toISOString().replace("Z", "+06:00");
}

const DETAIL = {
  UO: "upstream_reset_before_response_started{overflow}",
  UF: "upstream_reset_before_response_started{connection_failure}",
  UT: "response_timeout",
  UH: "no_healthy_upstream",
  UC: "upstream_reset_after_response_started{connection_termination}",
  RL: "local_rate_limited",
};
export const flagDetail = (flags, status) => DETAIL[flags] ?? (status >= 500 ? "via_upstream" : "-");

/** Default endpoints when no supervisor pushes them (a host started by hand). */
export function defaultEndpoints() {
  return Object.fromEntries(Object.entries(SERVICES).map(([id, s]) => [id, { port: s.port, pod: `${id}-local`, ready: true }]));
}

/**
 * @param {{ service: string, emit: { span(s): void, log(l): void, metric(name, labels, value, agg): void } }} opts
 */
export function createSidecar({ service, emit }) {
  let mesh = {};
  let endpoints = defaultEndpoints();
  const clusters = new Map(); // upstream → { active, queue, consecutive5xx, ejectedUntil, agent }

  const state = (dest) => {
    let c = clusters.get(dest);
    if (!c) {
      c = {
        active: 0,
        queue: [],
        consecutive5xx: 0,
        ejectedUntil: 0,
        agent: new http.Agent({ keepAlive: true, maxSockets: 4096 }),
      };
      clusters.set(dest, c);
    }
    return c;
  };

  /** The policy in force for calls from this pod to `dest`. */
  function policy(dest) {
    const tp = mesh?.DestinationRule?.[dest]?.trafficPolicy ?? {};
    const pool = tp.connectionPool ?? {};
    const od = tp.outlierDetection ?? {};
    const vsName = VIRTUAL_SERVICES[`${service}>${dest}`];
    const route = (vsName && mesh?.VirtualService?.[vsName]?.http?.[0]) || {};
    const retries = route.retries ?? {};
    const timeoutMs = durationMs(route.timeout, 15_000);
    return {
      maxConnections: Math.max(0, num(pool.tcp?.maxConnections, 1024)),
      maxPending: Math.max(0, num(pool.http?.http1MaxPendingRequests, 1024)),
      // Envoy: 0 (or absent) turns consecutive-5xx ejection off.
      consecutive5xx: num(od.consecutive5xxErrors, 0) > 0 ? num(od.consecutive5xxErrors, 0) : null,
      baseEjectionMs: durationMs(od.baseEjectionTime, 30_000),
      maxEjectionPercent: num(od.maxEjectionPercent, 100),
      timeoutMs,
      attempts: Math.max(0, Math.floor(num(retries.attempts, 0))),
      perTryMs: durationMs(retries.perTryTimeout, timeoutMs),
      retryOn: String(retries.retryOn ?? "5xx,connect-failure"),
    };
  }

  /** Take a pool slot: immediately, after queueing (until deadline), or never (overflow). */
  function acquire(c, p, deadline) {
    if (c.active < p.maxConnections) {
      c.active++;
      return Promise.resolve({ ok: true, queued: false });
    }
    if (c.queue.length >= p.maxPending) return Promise.resolve({ ok: false, overflow: true });
    return new Promise((resolve) => {
      const waiter = {
        resolve: () => {
          clearTimeout(waiter.timer);
          resolve({ ok: true, queued: true });
        },
      };
      waiter.timer = setTimeout(() => {
        const i = c.queue.indexOf(waiter);
        if (i >= 0) c.queue.splice(i, 1);
        resolve({ ok: false, timedOut: true, queued: true });
      }, Math.max(0, deadline - Date.now()));
      c.queue.push(waiter);
    });
  }

  function release(c, p) {
    c.active = Math.max(0, c.active - 1);
    // Admit queued calls while the pool (possibly resized by a mesh push) has room.
    while (c.queue.length > 0 && c.active < p.maxConnections) {
      c.active++;
      c.queue.shift().resolve();
    }
  }

  /** One HTTP try. Resolves { status, body, relayedFlags, servedBy, pod, flags } — never rejects. */
  function attempt(c, ep, req, timeoutMs, headers) {
    return new Promise((resolve) => {
      const payload = req.body === undefined || req.method === "GET" ? null : Buffer.from(JSON.stringify(req.body));
      let settled = false;
      const done = (r) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      const out = http.request(
        {
          host: "127.0.0.1",
          port: ep.port,
          method: req.method,
          path: req.path,
          agent: c.agent,
          headers: { ...headers, ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}) },
        },
        (res) => {
          const chunks = [];
          res.on("data", (d) => chunks.push(d));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let body = text;
            try {
              body = text ? JSON.parse(text) : null;
            } catch {
              /* keep text */
            }
            done({
              status: res.statusCode ?? 502,
              body,
              bytes: Buffer.byteLength(text),
              flags: "-",
              relayedFlags: String(res.headers["x-envoy-response-flags"] ?? "-"),
              servedBy: res.headers["x-served-by"] ? String(res.headers["x-served-by"]) : undefined,
              pod: res.headers["x-served-by-pod"] ? String(res.headers["x-served-by-pod"]) : undefined,
            });
          });
          res.on("error", () => done({ status: 503, body: null, bytes: 0, flags: "UC" }));
          res.on("aborted", () => done({ status: 503, body: null, bytes: 0, flags: "UC" }));
        },
      );
      const timer = setTimeout(() => {
        done({ status: 504, body: null, bytes: 0, flags: "UT" });
        out.destroy(new Error("per-try timeout"));
      }, Math.max(1, timeoutMs));
      out.on("error", (err) => {
        const code = err?.code ?? "";
        const refused = code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EADDRNOTAVAIL" || code === "EHOSTUNREACH";
        done({ status: 503, body: null, bytes: 0, flags: refused ? "UF" : "UC" });
      });
      if (payload) out.write(payload);
      out.end();
    });
  }

  /** Outlier detection, per upstream response: consecutive 5xx (connect failures and resets included) eject the host. */
  function outlier(c, p, dest, r, traceId) {
    if (p.consecutive5xx === null) return;
    if (r.status < 500) {
      c.consecutive5xx = 0;
      return;
    }
    c.consecutive5xx++;
    if (c.consecutive5xx >= p.consecutive5xx && p.maxEjectionPercent > 0 && c.ejectedUntil <= Date.now()) {
      c.ejectedUntil = Date.now() + p.baseEjectionMs;
      c.consecutive5xx = 0;
      emit.log({
        tsMs: Date.now(),
        service,
        level: "error",
        message: `health: 1/1 ${dest} hosts ejected by outlier detection (consecutive_5xx); max_ejection_percent=${p.maxEjectionPercent}`,
        traceId,
      });
    }
  }

  const retryable = (p, r) => {
    const on = p.retryOn.split(",").map((s) => s.trim());
    if (r.flags === "UF" && (on.includes("connect-failure") || on.includes("5xx"))) return true;
    if (r.flags === "UC" && (on.includes("reset") || on.includes("5xx"))) return true;
    if (r.status >= 500 && on.includes("5xx")) return true;
    if (r.status === 503 && on.includes("retriable-status-codes")) return true;
    return false;
  };

  /**
   * Call `dest` through the mesh.
   * @param {{ dest: string, method: string, path: string, body?: unknown, traceId: string, parentSpanId: string|null,
   *           requestId: string, attempt?: number|string, merchantId?: string }} req
   * @returns {Promise<{ ok: boolean, status: number, body: unknown, flags: string, hopFlags: string, servedBy?: string, pod?: string, latencyMs: number }>}
   */
  async function call(req) {
    const dest = req.dest;
    const t0 = Date.now();
    const p0 = performance.now();
    const cluster = clusterName(dest);
    const base = { reporter: service, cluster };
    const ep = endpoints[dest] ?? (SERVICES[dest] ? { port: SERVICES[dest].port, pod: `${dest}-unknown`, ready: false } : null);
    const spanId = hex(8);
    const c = state(dest);
    const p = policy(dest);
    const deadline = t0 + p.timeoutMs;
    let result;

    if (!ep) {
      result = { status: 503, body: null, bytes: 0, flags: "UH" };
    } else if (c.ejectedUntil > t0) {
      result = { status: 503, body: null, bytes: 0, flags: "UH" };
      emit.metric("outlier_detection_ejections_active", base, 1, "max");
    } else {
      const slot = await acquire(c, p, deadline);
      if (slot.queued) emit.metric("upstream_cx_overflow", base, 1, "sum");
      if (!slot.ok && slot.overflow) {
        emit.metric("upstream_rq_pending_overflow", base, 1, "sum");
        result = { status: 503, body: null, bytes: 0, flags: "UO" };
      } else if (!slot.ok) {
        emit.metric("upstream_rq_timeout", base, 1, "sum");
        result = { status: 504, body: null, bytes: 0, flags: "UT" };
      } else {
        emit.metric("upstream_rq_pending_overflow", base, 0, "sum");
        emit.metric("upstream_cx_active", { ...base, stat: "max" }, c.active, "max");
        try {
          const headers = {
            "x-request-id": req.requestId,
            "x-attempt": String(req.attempt ?? 1),
            ...(req.merchantId ? { "x-merchant-id": req.merchantId } : {}),
            traceparent: `00-${req.traceId}-${spanId}-01`,
            "x-ops-caller": service,
            "user-agent": `${service}/1.0`,
          };
          for (let i = 0; ; i++) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
              result = { status: 504, body: null, bytes: 0, flags: "UT" };
              emit.metric("upstream_rq_timeout", base, 1, "sum");
              break;
            }
            if (c.ejectedUntil > Date.now()) {
              result = { status: 503, body: null, bytes: 0, flags: "UH" }; // ejected by an earlier try of this call
              break;
            }
            emit.metric("upstream_rq_total", base, 1, "sum");
            result = await attempt(c, ep, req, Math.min(p.perTryMs, remaining), headers);
            if (result.flags === "UT") emit.metric("upstream_rq_timeout", base, 1, "sum");
            outlier(c, p, dest, result, req.traceId);
            if (i < p.attempts && retryable(p, result) && Date.now() < deadline) {
              emit.metric("upstream_rq_retry", base, 1, "sum");
              continue;
            }
            break;
          }
        } finally {
          release(c, p);
        }

        emit.metric("outlier_detection_ejections_active", base, c.ejectedUntil > Date.now() ? 1 : 0, "max");
      }
    }

    const latencyMs = Math.round(performance.now() - p0);
    const hopFlags = result.flags ?? "-";
    const relayed = result.relayedFlags && result.relayedFlags !== "-" ? result.relayedFlags : "-";
    const flags = hopFlags !== "-" ? hopFlags : relayed;
    const status = result.status;

    emit.metric(
      "istio_requests_total",
      { reporter: "source", source_workload: service, destination_workload: dest, response_code: String(status), response_flags: hopFlags },
      1,
      "sum",
    );
    emit.span({
      tsMs: t0,
      durationMs: latencyMs,
      traceId: req.traceId,
      spanId,
      parentSpanId: req.parentSpanId ?? null,
      service,
      kind: "CLIENT",
      statusCode: status,
      attributes: {
        "peer.service": dest,
        upstream_cluster: cluster,
        "envoy.response_flags": hopFlags,
        "http.response.status_code": status,
        "http.request.method": req.method,
        "net.peer.name": result.pod ?? ep?.pod ?? dest,
      },
    });
    if (status < 200 || status >= 300) {
      emit.log({
        tsMs: t0,
        service,
        level: "warning",
        message:
          `[${isoBst(t0)}] "${req.method} ${req.path} HTTP/1.1" ${status} ${hopFlags} ${flagDetail(hopFlags, status)} - "-" 0 ${result.bytes ?? 0} ${latencyMs} - "-" ` +
          `"${service}/1.0" "${req.requestId}" "-" "-" ${cluster}`,
        traceId: req.traceId,
      });
    }

    return {
      ok: status >= 200 && status < 400,
      status,
      body: result.body ?? null,
      flags,
      hopFlags,
      servedBy: result.servedBy,
      pod: result.pod ?? ep?.pod,
      latencyMs,
    };
  }

  return {
    call,
    setMesh(m) {
      mesh = m && typeof m === "object" ? m : {};
    },
    setEndpoints(e) {
      if (e && typeof e === "object") endpoints = { ...defaultEndpoints(), ...e };
    },
    getMesh: () => mesh,
    getEndpoints: () => endpoints,
  };
}
