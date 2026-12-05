#!/usr/bin/env node
// demo-mesh: a small, real payments mesh for the platform to watch.
//
//   node demo-mesh/start.mjs [--rps 20] [--platform http://localhost:3000] [--every 30] [--window 300] [--no-publish] [--no-remediate] [--quiet]
//
// Starts five real services (one Node process each), sends them traffic, watches mesh/ and services/ for your
// edits, and posts a snapshot of the last 5 minutes to the platform every 30 s (POST /api/live/runs).
// Open http://localhost:3000/?s=LIVE to watch it. Break something in services/ or mesh/ and see what happens.
// The platform's approved reverts are pulled every 3 s (GET /api/live/remediations) and applied to these files.
//
// GitOps mode (opt-in; without --gitops nothing below changes):
//   node demo-mesh/start.mjs --gitops [<bare repo path | git URL>] [--gitops-branch main] [--gitops-repo-id local/demo-mesh-mesh]
//        [--gitops-style argocd|flux] [--gitops-interval <s>] [--self-heal | --no-self-heal]
//        [--sync-window-closed-for <s>] [--gitops-paused] [--gitops-allow-live-patch]
// Git (default demo-mesh/.gitops/mesh.git, made by `pnpm mesh:gitops-init`) is the source of truth: a controller
// (runtime/gitops-controller.mjs) syncs it to a live directory (.state/cluster/mesh) that the pods use. Mesh fixes
// then go through pull requests; the remediator no longer writes GitOps-owned files.

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { ChangeWatcher } from "./runtime/changes.mjs";
import { Collector } from "./runtime/collector.mjs";
import { DEFAULT_BRANCH, DEFAULT_INTERVAL_S, DEFAULT_MANAGED_PATHS, DEFAULT_REPO_ID, GitOpsController, platformReporter, redactSource } from "./runtime/gitops-controller.mjs";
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
    gitops: null,
    gitopsBranch: DEFAULT_BRANCH,
    gitopsRepoId: DEFAULT_REPO_ID,
    gitopsStyle: "argocd",
    gitopsInterval: null,
    selfHeal: false,
    windowClosedFor: 0,
    gitopsPaused: false,
    allowLivePatch: false,
  };
  const gitopsOnly = [];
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
    // ---- GitOps mode (all opt-in)
    else if (flag === "--gitops") {
      // The source is optional: --gitops alone uses the local bare repo made by `pnpm mesh:gitops-init`.
      if (a.includes("=")) o.gitops = a.split("=").slice(1).join("=");
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) o.gitops = argv[++i];
      else o.gitops = join(ROOT, ".gitops", "mesh.git");
    } else if (flag === "--gitops-branch") (o.gitopsBranch = val()), gitopsOnly.push(flag);
    else if (flag === "--gitops-repo-id") (o.gitopsRepoId = val()), gitopsOnly.push(flag);
    else if (flag === "--gitops-style") (o.gitopsStyle = val()), gitopsOnly.push(flag);
    else if (flag === "--gitops-interval") (o.gitopsInterval = Number(val())), gitopsOnly.push(flag);
    else if (flag === "--self-heal") (o.selfHeal = true), gitopsOnly.push(flag);
    else if (flag === "--no-self-heal") (o.selfHeal = false), gitopsOnly.push(flag);
    else if (flag === "--sync-window-closed-for") (o.windowClosedFor = Number(val())), gitopsOnly.push(flag);
    else if (flag === "--gitops-paused") (o.gitopsPaused = true), gitopsOnly.push(flag);
    else if (flag === "--gitops-allow-live-patch") (o.allowLivePatch = true), gitopsOnly.push(flag);
    else if (flag === "--help" || flag === "-h") {
      console.log("usage: node demo-mesh/start.mjs [--rps 20] [--platform http://localhost:3000] [--every 30] [--window 300] [--no-publish] [--no-remediate] [--quiet]");
      console.log(
        "       GitOps mode: [--gitops [<bare repo path | git URL>]] [--gitops-branch main] [--gitops-repo-id local/demo-mesh-mesh] [--gitops-style argocd|flux]\n" +
          "                    [--gitops-interval <s> (argocd 30, flux 600)] [--self-heal | --no-self-heal] [--sync-window-closed-for <s>] [--gitops-paused] [--gitops-allow-live-patch]",
      );
      process.exit(0);
    } else fail(`unknown option ${a} (try --help)`);
  }
  if (!(o.rps > 0 && o.rps <= 500)) fail("--rps must be between 0 and 500");
  if (!(o.every >= 5)) fail("--every must be at least 5 seconds");
  if (!(o.window >= 30 && o.window <= 900)) fail("--window must be 30..900 seconds");
  if (!o.gitops && gitopsOnly.length) fail(`${gitopsOnly[0]} needs --gitops`);
  if (o.gitops) {
    if (!["argocd", "flux"].includes(o.gitopsStyle)) fail("--gitops-style must be argocd or flux");
    if (o.gitopsInterval !== null && !(o.gitopsInterval >= 1 && o.gitopsInterval <= 3600)) fail("--gitops-interval must be 1..3600 seconds");
    if (!(o.windowClosedFor >= 0 && o.windowClosedFor <= 86_400)) fail("--sync-window-closed-for must be 0..86400 seconds");
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(o.gitopsRepoId)) fail("--gitops-repo-id must be a plain id such as local/demo-mesh-mesh");
    // A local path is made absolute (and must exist); anything else is a URL for `git clone --mirror`.
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(o.gitops) && !/^[^/\\:]+@[^:]+:/.test(o.gitops)) {
      o.gitops = resolve(o.gitops);
      if (!existsSync(o.gitops)) fail(`no Git repository at ${o.gitops}: create the local one with \`pnpm mesh:gitops-init\` (or pass --gitops <path|url>)`);
    }
  }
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
const meshLog = (rec) => {
  collector.addLog(rec);
  if (rec.service === "demo-mesh-sync") say(rec.level === "warning" ? yellow(rec.message) : cyan(rec.message));
};
// GitOps mode: the pods read the controller's live directory, and the cluster history is kept apart from the
// working-tree mode's (its own state file, revision ids CFG-G…).
const LIVE_DIR = join(ROOT, ".state", "cluster", "mesh");
const changes = new ChangeWatcher({
  meshDir: opts.gitops ? LIVE_DIR : join(ROOT, "mesh"),
  servicesDir: join(ROOT, "services"),
  repoRoot: REPO,
  statePath: opts.gitops ? join(ROOT, ".state", "gitops", "changes.json") : join(ROOT, ".state", "changes.json"),
  log: meshLog,
  onMesh: (mesh) => supervisor?.onMesh(mesh),
  onCode: (svc, version) => supervisor?.onCode(svc, version),
  ...(opts.gitops ? { gitopsMode: true, repositoryId: opts.gitopsRepoId, revisionPrefix: "CFG-G" } : {}),
});
let gitops = null;
if (opts.gitops) {
  gitops = new GitOpsController({
    source: opts.gitops,
    branch: opts.gitopsBranch,
    repoId: opts.gitopsRepoId,
    managedPaths: [...DEFAULT_MANAGED_PATHS],
    liveDir: LIVE_DIR,
    stateDir: join(ROOT, ".state", "gitops"),
    intervalS: opts.gitopsInterval ?? DEFAULT_INTERVAL_S[opts.gitopsStyle],
    selfHeal: opts.selfHeal,
    style: opts.gitopsStyle,
    changes,
    report: opts.publish ? platformReporter({ platform: opts.platform, token: opts.token }) : undefined,
    log: meshLog,
    syncWindow: opts.windowClosedFor > 0 ? { open: false, opensAtMs: Date.now() + opts.windowClosedFor * 1000, reason: `closed for ${opts.windowClosedFor} s (--sync-window-closed-for)` } : undefined,
    paused: opts.gitopsPaused,
  });
  try {
    // The first sync fills the live directory before the watcher reads it as its baseline.
    await gitops.start();
  } catch (e) {
    fail(`GitOps controller could not start: ${e.message}`);
  }
}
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
if (gitops) {
  const st = gitops.state();
  console.log(`   gitops      ${opts.gitopsStyle} controller ${st.controller} syncs ${redactSource(opts.gitops)} (${opts.gitopsBranch}) → demo-mesh/.state/cluster/mesh/ every ${st.reconcileIntervalSeconds} s`);
  console.log(`               repository id ${opts.gitopsRepoId} · self-heal ${opts.selfHeal ? green("on") : yellow("off")}${opts.gitopsStyle === "flux" ? dim(" (flux re-applies Git every interval anyway)") : ""}${st.syncWindow.open ? "" : ` · ${yellow(`sync window closed until ${new Date(st.syncWindow.opensAtMs).toTimeString().slice(0, 8)}`)}`}${opts.gitopsPaused ? ` · ${yellow("paused")}` : ""} · at ${st.revision ? st.revision.slice(0, 7) : "?"}`);
  console.log(`   break mesh  commit + push in demo-mesh/.gitops/work/<kind>/*.json ${dim("(synced within one interval; mesh/ in the project is not used in this mode)")}`);
  console.log(`   kubectl edit demo-mesh/.state/cluster/mesh/<kind>/*.json ${dim(`(out of band: ${opts.selfHeal && opts.gitopsStyle === "argocd" ? "self-heal reverts it" : opts.gitopsStyle === "flux" ? "the next interval overwrites it" : "reported as drift"})`)}`);
} else {
  console.log(`   break mesh  demo-mesh/mesh/<kind>/*.json            ${dim("(pool limits, timeouts, retries, rate limit, ConfigMaps)")}`);
  console.log(`   commit it   git commit → the change is attributed to the commit; uncommitted = "changed outside Git"`);
}
console.log(
  opts.publish
    ? `   publishing  a ${opts.window}s window every ${opts.every}s → ${opts.platform}/api/live/runs${opts.token ? " (with LIVE_INGEST_TOKEN)" : ""}`
    : `   publishing  ${yellow("off (--no-publish)")}`,
);
console.log(
  opts.remediate
    ? gitops
      ? `   fixes       mesh fixes: pull requests on ${opts.gitopsRepoId}, synced by the controller; code roll-backs are still applied here ${dim(`(${opts.platform}/api/live/remediations)`)}`
      : `   fixes       the platform's approved reverts are applied to these files ${dim(`(pulled from ${opts.platform}/api/live/remediations every 3 s)`)}`
    : `   fixes       ${yellow("off (--no-remediate)")}: approved reverts are not applied; undo your change yourself`,
);
if (!opts.token && (opts.publish || opts.remediate)) {
  // Without a token the platform accepts live calls only from its own machine (apps/web/src/server/liveAuth.ts).
  let local = false;
  try {
    local = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i.test(new URL(opts.platform).hostname);
  } catch {
    /* an invalid URL fails on the first call anyway */
  }
  console.log(
    local
      ? `   token       ${dim("none: fine on one machine; set LIVE_INGEST_TOKEN on the platform and here whenever either is reachable from other machines")}`
      : `   token       ${yellow(`none, but ${opts.platform} is not this machine: the platform refuses live calls from other machines without LIVE_INGEST_TOKEN (set the same value on both sides)`)}`,
  );
}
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
  gitops?.stop();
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
  return `${r.objectKind}/${r.objectName} ${r.field.split(".").slice(-1)[0]} ${short(r.previousValue)}→${short(r.currentValue)} (${r.source === "git" ? r.commitSha : r.source === "gitops" ? `gitops ${String(r.commitSha).slice(0, 7)}` : gitops ? "out of band" : "uncommitted"}, ${when})`;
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
        ...(gitops ? { gitops: gitops.state() } : {}),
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
    // GitOps mode: GitOps-owned mesh files are changed through Git, never written live (see remediator.mjs).
    ...(gitops ? { gitops: { ownerOf: (abs) => gitops.ownerOf(abs), allowLivePatch: opts.allowLivePatch } } : {}),
    log: (rec) => {
      collector.addLog(rec);
      say(rec.level === "warning" ? yellow(rec.message) : cyan(rec.message));
    },
  });
}
