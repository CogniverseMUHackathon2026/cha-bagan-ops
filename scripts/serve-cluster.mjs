#!/usr/bin/env node
// R17: run the platform API as two production instances (ports 3001 and 3002) behind the nginx load
// balancer on :8088 (infra/docker-compose.observability.yml), plus the worker as a separate process.
//
// REQUIRES A PRODUCTION BUILD FIRST (do not run it while `next dev` is using apps/web/.next):
//     env -u NODE_ENV pnpm --filter web build
//
// Usage:
//     node scripts/serve-cluster.mjs                 start api-3001, api-3002 and the worker; Ctrl+C stops all
//     node scripts/serve-cluster.mjs --no-worker     API instances only
//     node scripts/serve-cluster.mjs --stub          tiny stand-in HTTP servers on 3001/3002 (tests nginx without a build)
//     node scripts/serve-cluster.mjs kill 3001       kill-one drill: kill the 3001 instance (from another terminal)
//     node scripts/serve-cluster.mjs start 3001      bring it back
//     node scripts/serve-cluster.mjs status          which instances answer, directly and through the balancer
//
// Each instance gets its own OTel identity (service.instance.id=api-<port>) and shares Postgres, so
// idempotency keys and the outbox live in one store and either instance can serve any request.

import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const web = join(root, "apps", "web");
const worker = join(root, "apps", "worker");
const PORTS = [3001, 3002];
const stateDir = join(tmpdir(), "cha-bagan-cluster");
const pidFile = (name) => join(stateDir, `${name}.pid`);
const LB = process.env.LB_URL ?? "http://localhost:8088";

const args = process.argv.slice(2);
const cmd = args[0] && !args[0].startsWith("--") ? args[0] : "up";
const has = (f) => args.includes(`--${f}`);

mkdirSync(stateDir, { recursive: true });

function nextBin() {
  const candidates = [join(web, "node_modules", "next", "dist", "bin", "next"), join(root, "node_modules", "next", "dist", "bin", "next")];
  const found = candidates.find(existsSync);
  if (!found) throw new Error("next is not installed in apps/web (run pnpm install)");
  return found;
}

function childEnv(extra) {
  const env = { ...process.env, ...extra };
  // This machine has NODE_ENV=development set globally; a production server must not inherit it.
  env.NODE_ENV = "production";
  return env;
}

const children = new Map();

function prefix(name, stream) {
  let buf = "";
  stream.on("data", (d) => {
    buf += d.toString();
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const l of lines) if (l.trim()) console.log(`[${name}] ${l}`);
  });
}

function startApi(port) {
  const name = `api-${port}`;
  const env = childEnv({
    PORT: String(port),
    OPS_INSTANCE_ID: name,
    OTEL_SERVICE_NAME: process.env.OTEL_SERVICE_NAME ?? "cha-bagan-api",
    OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://localhost:4318",
  });
  const child = has("stub")
    ? spawn(process.execPath, [fileURLToPath(import.meta.url), "__stub", String(port)], { env, stdio: ["ignore", "pipe", "pipe"] })
    : spawn(process.execPath, [nextBin(), "start", "-p", String(port)], { cwd: web, env, stdio: ["ignore", "pipe", "pipe"] });
  track(name, child);
}

function startWorker() {
  const tsxCli = [join(worker, "node_modules", "tsx", "dist", "cli.mjs"), join(root, "node_modules", "tsx", "dist", "cli.mjs")].find(existsSync);
  if (!tsxCli) {
    console.warn("[cluster] tsx not found; worker not started");
    return;
  }
  const child = spawn(process.execPath, [tsxCli, "src/index.ts"], {
    cwd: worker,
    env: childEnv({ OTEL_SERVICE_NAME: "cha-bagan-worker", OPS_INSTANCE_ID: "worker-1" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  track("worker", child);
}

function track(name, child) {
  children.set(name, child);
  writeFileSync(pidFile(name), String(child.pid));
  prefix(name, child.stdout);
  prefix(name, child.stderr);
  child.on("exit", (code, sig) => {
    console.log(`[cluster] ${name} exited (${sig ?? code})`);
    children.delete(name);
    try {
      rmSync(pidFile(name));
    } catch {}
  });
  console.log(`[cluster] started ${name} (pid ${child.pid})`);
}

function killTree(pid) {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

async function probe(url) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return `${r.status} in ${Date.now() - t0} ms${r.headers.get("x-upstream-instance") ? ` via ${r.headers.get("x-upstream-instance")}` : ""}`;
  } catch (e) {
    return `DOWN (${e.cause?.code ?? e.message})`;
  }
}

async function status() {
  for (const p of PORTS) {
    console.log(`api-${p}  /api/livez ${await probe(`http://localhost:${p}/api/livez`)}   /api/readyz ${await probe(`http://localhost:${p}/api/readyz`)}`);
  }
  console.log(`nginx   /lb/health ${await probe(`${LB}/lb/health`)}`);
  for (let i = 0; i < 4; i++) console.log(`nginx   /api/readyz #${i + 1} ${await probe(`${LB}/api/readyz`)}`);
}

// ---------------------------------------------------------------- commands

if (cmd === "__stub") {
  // Stand-in API instance: answers like the real app's health routes, names itself.
  const port = Number(args[1]);
  createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ instance: `api-${port}`, path: req.url, status: "ok", stub: true }));
  }).listen(port, () => console.log(`stub api-${port} listening`));
} else if (cmd === "kill" || cmd === "stop") {
  const name = `api-${args[1]}`;
  if (!existsSync(pidFile(name))) {
    console.error(`no pid file for ${name} (is the cluster running from serve-cluster.mjs?)`);
    process.exit(1);
  }
  const pid = Number(readFileSync(pidFile(name), "utf-8"));
  killTree(pid);
  rmSync(pidFile(name), { force: true });
  console.log(`[cluster] killed ${name} (pid ${pid}) at ${new Date().toISOString()}; nginx takes it out of rotation after max_fails=2 (fail_timeout 10 s)`);
} else if (cmd === "start") {
  startApi(Number(args[1]));
} else if (cmd === "status") {
  await status();
} else {
  if (!has("stub") && !existsSync(join(web, ".next", "BUILD_ID"))) {
    console.error("No production build in apps/web/.next. Run first (with the dev server stopped):\n    env -u NODE_ENV pnpm --filter web build");
    process.exit(1);
  }
  for (const p of PORTS) startApi(p);
  if (!has("no-worker") && !has("stub")) startWorker();
  console.log(`[cluster] balancer: ${LB}  (nginx in Docker; start it with: pnpm infra:up)`);
  const shutdown = () => {
    for (const [, c] of children) killTree(c.pid);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
