#!/usr/bin/env node
// demo-mesh: a small, real payments mesh for the platform to watch.
//
//   node demo-mesh/start.mjs [--rps 20] [--platform http://localhost:3000] [--every 30] [--window 300] [--no-publish] [--no-remediate] [--quiet]
//
// Starts five real services (one Node process each), sends them traffic, watches mesh/ and services/ for your
// edits, and posts a snapshot of the last 5 minutes to the platform every 30 s (POST /api/live/runs).
// Open http://localhost:3000/?s=LIVE to watch it. Break something in services/ or mesh/ and see what happens.
// The platform's approved reverts are pulled every 3 s (GET /api/live/remediations) and applied to these files.

import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { ChangeWatcher } from "./runtime/changes.mjs";
import { Collector } from "./runtime/collector.mjs";
import { startLoad } from "./runtime/loadgen.mjs";
import { startPublisher } from "./runtime/publisher.mjs";
import { startRemediator } from "./runtime/remediator.mjs";
import { Supervisor } from "./runtime/supervisor.mjs";
import { EDGE, SERVICES, SERVICE_IDS } from "./runtime/topology.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(ROOT, "..");

// ---------- options ----------
function parseArgs(argv) {
  const o = {
    rps: Number(process.env.MESH_RPS ?? 20),
    platform: process.env.PLATFORM_URL ?? "http://localhost:3000",
    every: Number(process.env.MESH_PUBLISH_EVERY ?? 30),
    window: Number(process.env.MESH_WINDOW ?? 300),
    publish: true,
    remediate: true,
    quiet: false,
    token: process.env.LIVE_INGEST_TOKEN || undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = a.includes("=") ? a.split("=").slice(1).join("=") : argv[++i];
      if (v === undefined) fail(`${a} needs a value`);
      return v;
    };
    const flag = a.split("=")[0];
    if (flag === "--rps") o.rps = Number(val());
    else if (flag === "--platform") o.platform = val();
    else if (flag === "--every") o.every = Number(val());
    else if (flag === "--window") o.window = Number(val());
    else if (flag === "--no-publish") o.publish = false;
    else if (flag === "--no-remediate") o.remediate = false;
    else if (flag === "--quiet") o.quiet = true;
    else if (flag === "--help" || flag === "-h") {
      console.log("usage: node demo-mesh/start.mjs [--rps 20] [--platform http://localhost:3000] [--every 30] [--window 300] [--no-publish] [--no-remediate] [--quiet]");
      process.exit(0);
    } else fail(`unknown option ${a} (try --help)`);
  }
  if (!(o.rps > 0 && o.rps <= 500)) fail("--rps must be between 0 and 500");
  if (!(o.every >= 5)) fail("--every must be at least 5 seconds");
  if (!(o.window >= 30 && o.window <= 900)) fail("--window must be 30..900 seconds");
  return o;
}
function fail(msg) {
  console.error(`demo-mesh: ${msg}`);
  process.exit(2);
}
const opts = parseArgs(process.argv.slice(2));

// ---------- output helpers ----------
const tty = process.stdout.isTTY;
const c = (code, s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = (s) => c(2, s);
const bold = (s) => c(1, s);
const red = (s) => c(31, s);
const green = (s) => c(32, s);
const yellow = (s) => c(33, s);
const cyan = (s) => c(36, s);
const clock = () => new Date().toTimeString().slice(0, 8);
const say = (s) => console.log(`${dim(clock())} ${s}`);
const consoleUrl = `${opts.platform.replace(/\/+$/, "")}/?s=LIVE`;

// ---------- wiring ----------
const collector = new Collector();
let supervisor;
const changes = new ChangeWatcher({
  meshDir: join(ROOT, "mesh"),
  servicesDir: join(ROOT, "services"),
  repoRoot: REPO,
  statePath: join(ROOT, ".state", "changes.json"),
  log: (rec) => {
    collector.addLog(rec);
    if (rec.service === "demo-mesh-sync") say(rec.level === "warning" ? yellow(rec.message) : cyan(rec.message));
  },
  onMesh: (mesh) => supervisor?.onMesh(mesh),
  onCode: (svc, version) => supervisor?.onCode(svc, version),
});
await changes.init();

supervisor = new Supervisor({
  changes,
  collector,
  echo: (svc, stream, line) => {
    if (opts.quiet && stream === "out") return;
    const text = line.startsWith(`[${svc}]`) ? line : `${dim(`[${svc}]`)} ${line}`;
    if (stream === "err") console.error(`${dim(clock())} ${red(text)}`);
    else console.log(`${dim(clock())} ${text}`);
  },
  onEvent: (text) => say(/crash/.test(text) ? red(text) : text),
});

// ---------- banner ----------
console.log("");
console.log(bold("  demo-mesh: a real payments mesh for the platform to watch"));
console.log("");
for (const svc of SERVICE_IDS) {
  const s = SERVICES[svc];
  console.log(`   ${svc.padEnd(18)} http://127.0.0.1:${s.port}${s.upstreams.length ? dim(`  → ${s.upstreams.join(", ")}`) : ""}`);
}
console.log("");
console.log(`   traffic     ${opts.rps} req/s to ${EDGE.gateway} (charge 50%, refund 20%, status 30%; clients retry 5xx twice)`);
console.log(`   break code  demo-mesh/services/*.mjs                 ${dim("(saved = rolled out; a syntax error = CrashLoopBackOff)")}`);
console.log(`   break mesh  demo-mesh/mesh/<kind>/*.json            ${dim("(pool limits, timeouts, retries, rate limit, ConfigMaps)")}`);
console.log(`   commit it   git commit → the change is attributed to the commit; uncommitted = "changed outside Git"`);
console.log(
  opts.publish
    ? `   publishing  a ${opts.window}s window every ${opts.every}s → ${opts.platform}/api/live/runs${opts.token ? " (with LIVE_INGEST_TOKEN)" : ""}`
    : `   publishing  ${yellow("off (--no-publish)")}`,
);
console.log(
  opts.remediate
    ? `   fixes       the platform's approved reverts are applied to these files ${dim(`(pulled from ${opts.platform}/api/live/remediations every 3 s)`)}`
    : `   fixes       ${yellow("off (--no-remediate)")}: approved reverts are not applied; undo your change yourself`,
);
console.log(`   watch it    ${bold(consoleUrl)}   ${dim("(and /incidents/LIVE)")}`);
console.log(`   stop        Ctrl+C`);
console.log("");

// ---------- start ----------
let load = null;
let publisher = null;
let remediator = null;
let stopping = false;

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  say("stopping…");
  publisher?.stop();
  remediator?.stop();
  load?.stop();
  changes.stop();
  await supervisor.stop();
  process.exit(code);
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
process.on("SIGHUP", () => shutdown(0));
process.on("uncaughtException", (e) => {
  console.error(red(`demo-mesh: ${e.stack ?? e}`));
  shutdown(1);
});

supervisor.start();
changes.start();

const readyBy = Date.now() + 20_000;
while (!supervisor.allReady() && Date.now() < readyBy) await new Promise((r) => setTimeout(r, 200));
if (!supervisor.allReady()) say(yellow(`not ready after 20 s: ${supervisor.notReady().join(", ")} — sending traffic anyway`));
else say(green("all pods ready"));
await new Promise((r) => setTimeout(r, 2000));

load = startLoad({ rps: opts.rps, collector, gatewayPod: () => supervisor.podOf(EDGE.gateway) });
say(`traffic started (${opts.rps} req/s)${opts.publish ? `; first snapshot in about 30 s` : ""}`);

// ---------- status ----------
const pct = (x) => `${(x * 100).toFixed(2)}%`;
function lastChangeText() {
  const r = changes.lastChange();
  if (!r) return "none";
  const ago = Math.round((Date.now() - r.syncedAtMs) / 1000);
  const when = ago < 120 ? `${ago}s ago` : `${Math.round(ago / 60)}m ago`;
  const short = (v) => (v.startsWith("registry.local/") ? v.split(":").pop() : v);
  return `${r.objectKind}/${r.objectName} ${r.field.split(".").slice(-1)[0]} ${short(r.previousValue)}→${short(r.currentValue)} (${r.source === "git" ? r.commitSha : "uncommitted"}, ${when})`;
}
function statusLine(extra) {
  const s = collector.stats(60_000);
  const nr = supervisor.notReady();
  const err = s.errorRate >= 0.01 ? red(pct(s.errorRate)) : s.errorRate > 0 ? yellow(pct(s.errorRate)) : green(pct(s.errorRate));
  return [
    `${bold("LIVE")} ${s.rps.toFixed(1)} rps`,
    `errors ${err} (1 min)`,
    `p50 ${s.p50 ?? "-"} ms`,
    nr.length ? red(`not ready: ${nr.join(", ")}`) : green("pods ok"),
    `last change: ${lastChangeText()}`,
    ...(extra ? [extra] : []),
  ].join(dim(" · "));
}

if (opts.publish) {
  publisher = startPublisher({
    platform: opts.platform,
    everyS: opts.every,
    windowS: opts.window,
    token: opts.token,
    trafficStartMs: () => collector.firstTrafficMs,
    build: (startMs, endMs) =>
      collector.snapshot({
        startMs,
        endMs,
        pods: supervisor.podsContext(),
        revisions: changes.revisions,
        rps: opts.rps,
        windowSeconds: Math.round((endMs - startMs) / 1000),
      }),
    onPublished: ({ response, bytes, ms }) => {
      const run = response?.run?.id ?? "?";
      const inc = response?.incident;
      const incText = inc ? `${inc.created ? red("NEW ") : ""}${inc.id} ${inc.status}` : "no incident";
      say(statusLine(`${run} ${dim(`(${Math.round(bytes / 1024)} KB, ${ms} ms)`)} · ${incText}`));
    },
    onFailed: ({ error, status }) => {
      say(yellow(`publish failed${status ? ` (HTTP ${status})` : ""}: ${error}`));
      if (!status) say(dim(`  is the platform running? start it with: pnpm dev   (or pass --platform <url>)`));
    },
  });
} else {
  setInterval(() => say(statusLine()), opts.every * 1000);
}

// ---------- remediation (also with --no-publish: it uses the --platform URL either way) ----------
if (opts.remediate) {
  remediator = startRemediator({
    platform: opts.platform,
    token: opts.token,
    changes,
    log: (rec) => {
      collector.addLog(rec);
      say(rec.level === "warning" ? yellow(rec.message) : cyan(rec.message));
    },
  });
}
