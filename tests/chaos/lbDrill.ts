// R17 kill-one-instance drill against REAL infrastructure: two `next start` instances (3001, 3002) behind nginx (:8088).
// Used by tests/chaos/chaos.test.ts only when CHAOS_LB=1, so the default suite stays hermetic.
//
// Spec, docs/problem-statement.txt L1401-1407 (R17): "One API instance killed mid-incident: the balancer stops routing
// to it within its health-check interval, the UI keeps working, and a replayed action is still applied once."
// L1442 (Section 19): "a chaos test that kills ... mid-incident with no action lost or duplicated."
//
// How an instance is killed "mid-action" deterministically: the drill holds a Postgres row lock on exactly one write
// the victim's execution needs (rows that belong only to this drill's run or incident), waits until the victim is
// provably inside the execution (idempotency key reserved, backend waiting on the lock), kills the process tree
// (taskkill /T /F, or SIGKILL), then releases the lock. Nothing else in the database is locked.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { createDb, type Sql } from "@ops/adapters";
import { repo } from "../helpers";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const LB = (process.env.LB_URL ?? "http://localhost:8088").replace(/\/$/, "");
export const PORTS = (process.env.CHAOS_LB_PORTS ?? "3001,3002").split(",").map(Number);
/** nginx.conf: max_fails=2 fail_timeout=10s. */
export const FAIL_TIMEOUT_MS = Number(process.env.CHAOS_LB_FAIL_TIMEOUT_MS ?? 10_000);
const APPROVER = { actor: "rakib.hasan@kolapata.example", role: "platform-engineer" };

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
export const log = (...a: unknown[]) => console.log(`[lb-drill +${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

// ---------------------------------------------------------------- HTTP

export interface Resp {
  status: number;
  json: any;
  upstream: number[];
  ms: number;
  bytes: number;
  complete: boolean;
  error?: string;
}

export async function call(base: string, method: string, path: string, body?: unknown, timeoutMs = 40_000): Promise<Resp> {
  const start = Date.now();
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* html */
    }
    const upstream = (res.headers.get("x-upstream-instance") ?? "").split(",").map((s) => Number(s.trim().split(":").pop())).filter((n) => n > 0);
    const isHtml = (res.headers.get("content-type") ?? "").includes("text/html");
    return { status: res.status, json, upstream, ms: Date.now() - start, bytes: text.length, complete: !isHtml || /<\/html>\s*$/.test(text) };
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } };
    return { status: 0, json: null, upstream: [], ms: Date.now() - start, bytes: 0, complete: false, error: err.cause?.code ?? err.name ?? err.message };
  }
}
const brief = (r: Resp) => `${r.status} ${r.error ?? ""}${r.json?.error ?? ""} ${String(r.json?.message ?? "").slice(0, 200)}`;

// ---------------------------------------------------------------- processes

export function pidListening(port: number): number | null {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf-8" });
      for (const line of out.split(/\r?\n/)) {
        const cols = line.trim().split(/\s+/);
        if (cols[0] === "TCP" && cols[3] === "LISTENING" && cols[1].endsWith(`:${port}`)) return Number(cols[4]);
      }
      return null;
    }
    const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf-8" }).trim();
    return out ? Number(out.split("\n")[0]) : null;
  } catch {
    return null;
  }
}

export function killTree(pid: number) {
  if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  else process.kill(pid, "SIGKILL");
}

/** Brings an instance back the project's way (scripts/serve-cluster.mjs start <port>), detached so it outlives the test. */
export function restartInstance(port: number, logDir?: string): number | undefined {
  const out = logDir ? openSync(join(logDir, `api-${port}-restart.log`), "a") : "ignore";
  const child = spawn(process.execPath, [repo("scripts/serve-cluster.mjs"), "start", String(port)], {
    cwd: repo("."),
    detached: true,
    windowsHide: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  return child.pid;
}

export async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs: number, everyMs = 100): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(everyMs);
  }
}

// ---------------------------------------------------------------- background traffic (the "UI keeps working" probe)

export interface Sample {
  at: number;
  path: string;
  status: number;
  upstream: number[];
  ms: number;
  complete: boolean;
  error?: string;
}

export function startTraffic(paths: () => string[], concurrency = 2) {
  const samples: Sample[] = [];
  let stop = false;
  let i = 0;
  const loops = Array.from({ length: concurrency }, async () => {
    while (!stop) {
      const list = paths();
      const path = list[i++ % list.length];
      const at = Date.now();
      const r = await call(LB, "GET", path, undefined, 40_000);
      samples.push({ at, path, status: r.status, upstream: r.upstream, ms: r.ms, complete: r.complete, ...(r.error ? { error: r.error } : {}) });
      await sleep(50);
    }
  });
  return {
    samples,
    async stop() {
      stop = true;
      await Promise.all(loops);
    },
  };
}

export interface RoutingReport {
  victim: number;
  survivor: number;
  windowMs: number;
  requests: number;
  non2xx: number;
  incompletePages: number;
  servedByVictim: number;
  servedBySurvivor: number;
  attemptsOnVictim: number;
  failedOverInline: number;
  lastAttemptOnVictimAfterKillMs: number | null;
  attemptsOnVictimAfterFirstFailTimeout: number;
  victimAttemptOffsetsMs: number[];
  failures: Sample[];
}

/** What the balancer did with requests that STARTED between the kill and the restart. */
export function routingReport(samples: Sample[], victim: number, survivor: number, killAt: number, restartAt: number): RoutingReport {
  const w = samples.filter((s) => s.at >= killAt && s.at < restartAt);
  const onVictim = w.filter((s) => s.upstream.includes(victim));
  const offsets = onVictim.map((s) => s.at - killAt);
  return {
    victim,
    survivor,
    windowMs: restartAt - killAt,
    requests: w.length,
    non2xx: w.filter((s) => s.status < 200 || s.status >= 300).length,
    incompletePages: w.filter((s) => !s.complete).length,
    servedByVictim: w.filter((s) => s.upstream.at(-1) === victim).length,
    servedBySurvivor: w.filter((s) => s.upstream.at(-1) === survivor).length,
    attemptsOnVictim: onVictim.length,
    failedOverInline: onVictim.filter((s) => s.upstream.at(-1) === survivor).length,
    lastAttemptOnVictimAfterKillMs: offsets.length ? Math.max(...offsets) : null,
    attemptsOnVictimAfterFirstFailTimeout: offsets.filter((o) => o > FAIL_TIMEOUT_MS).length,
    victimAttemptOffsetsMs: offsets,
    failures: w.filter((s) => s.status < 200 || s.status >= 300 || !s.complete),
  };
}

// ---------------------------------------------------------------- incident set-up through the balancer

export interface Prepared {
  id: string;
  runId: string;
  planId: string;
  actionId: string;
  objectRef: string;
}

/** Scenario A replayed through the LB, attribution confirmed and the Git revert approved: the incident is EXECUTING. */
export async function prepareExecutingIncident(): Promise<Prepared> {
  const play = await call(LB, "POST", "/api/scenarios/A/play", { actor: "sre-demo" }, 120_000);
  if (play.status !== 201) throw new Error(`play A: ${brief(play)}`);
  const runId: string = play.json.run.id;
  const listed = await call(LB, "GET", `/api/incidents?run=${encodeURIComponent(runId)}`, undefined, 120_000);
  const inc = listed.json?.incidents?.[0];
  if (!inc) throw new Error(`no incident for ${runId}: ${brief(listed)}`);
  const id: string = inc.id;
  const d = await call(LB, "GET", `/api/incidents/${id}`);
  const plan = d.json?.plan;
  const git = plan?.actions?.find((a: any) => a.channel === "git_pr");
  if (!git) throw new Error(`${id}: no git_pr action in plan`);
  const c = inc.attributedCause;
  const confirm = await call(LB, "POST", `/api/incidents/${id}/attribution`, {
    object_kind: c.objectKind,
    object_name: c.objectName,
    field: c.field,
    previous_value: c.previousValue,
    current_value: c.currentValue,
    change_event: c.changeEvent,
    actor: "sre-demo",
    ruled_out: ["ledger-service pod failure: all replicas Ready, no restarts in window"],
  });
  if (confirm.status !== 200) throw new Error(`${id}: confirm attribution: ${brief(confirm)}`);
  const approve = await call(LB, "POST", `/api/incidents/${id}/approvals`, { decision: "approve", action_id: git.id, ...APPROVER, note: "R17 drill" });
  if (approve.status !== 200 || approve.json?.incident?.status !== "EXECUTING") throw new Error(`${id}: approve: ${brief(approve)} status=${approve.json?.incident?.status}`);
  // A dry run seeds the simulated cluster rows for this run, so the drill can lock them.
  const dry = await call(LB, "POST", `/api/incidents/${id}/actions`, { plan_id: plan.id, action_id: git.id, actor: "auto-agent", idempotency_key: `dry-${runId}`, dry_run: true });
  if (dry.status !== 200) throw new Error(`${id}: dry run: ${brief(dry)}`);
  return { id, runId, planId: plan.id, actionId: git.id, objectRef: `${c.objectKind}/${c.objectName}` };
}

// ---------------------------------------------------------------- side-effect ledger (what really happened)

export async function ledger(sql: Sql, p: Prepared, key: string) {
  const scoped = `${p.id}:${key}`;
  const prs = await sql<any[]>`SELECT number, status FROM git_pull_requests WHERE idempotency_key = ${scoped}`;
  const changes = await sql<any[]>`SELECT field, before, after, channel FROM sim_cluster_changes WHERE run_id = ${p.runId} AND idempotency_key = ${scoped}`;
  const [idem] = await sql<any[]>`SELECT status, replays, (lease_until < now()) AS lease_expired, lease_until FROM idempotency_keys WHERE key = ${scoped}`;
  const ev = await sql<any[]>`
    SELECT event_type, count(*)::int AS n FROM incident_events
     WHERE incident_id = ${p.id} AND payload->>'idempotencyKey' IN (${key}, ${scoped}) GROUP BY event_type`;
  const [inc] = await sql<any[]>`SELECT status FROM incidents WHERE id = ${p.id}`;
  const events = Object.fromEntries(ev.map((r) => [r.event_type, r.n])) as Record<string, number>;
  const replays = (idem?.replays ?? []) as { kind?: string }[];
  return {
    prs: prs.map((r) => ({ number: r.number, status: r.status })),
    clusterChanges: changes.map((r) => ({ field: r.field, before: r.before, after: r.after, channel: r.channel })),
    idempotency: idem ? { status: idem.status, leaseExpired: idem.lease_expired, replays: replays.length, leaseRecovered: replays.filter((r) => r.kind === "lease_recovered").length } : null,
    events,
    incidentStatus: inc?.status as string,
  };
}

/** Holds row locks in one transaction until release() (bounded by maxHoldMs and Postgres timeouts as a safety net). */
export async function holdLock(sql: Sql, lockQuery: (tx: any) => Promise<any[]>, maxHoldMs = 20_000) {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let locked!: (v: { rows: number; pid: number }) => void;
  let failed!: (e: Error) => void;
  const ready = new Promise<{ rows: number; pid: number }>((r, j) => ((locked = r), (failed = j)));
  const done = sql
    .begin(async (tx: any) => {
      await tx`SET LOCAL lock_timeout = '5s'`;
      await tx`SET LOCAL idle_in_transaction_session_timeout = '30s'`;
      const rows = await lockQuery(tx);
      const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
      locked({ rows: rows.length, pid: Number(pid) });
      await Promise.race([released, sleep(maxHoldMs)]);
      throw new Error("rollback"); // release without writing anything
    })
    .catch((e: Error) => {
      if (e.message !== "rollback") failed(e); // never leave the caller waiting on a lock that was not taken
    });
  const { rows, pid } = await ready;
  return { rows, pid, release: async () => (release(), done) };
}

/** Backends currently waiting on a lock held by `holderPid` (proof the victim is blocked inside the execution). */
export async function waitersOn(sql: Sql, holderPid: number): Promise<number> {
  const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))`;
  return n;
}

// ---------------------------------------------------------------- settings guard

export async function withDrillSettings<T>(fn: () => Promise<T>): Promise<T> {
  const before = (await call(LB, "GET", "/api/settings")).json;
  const need = before.autonomy !== "L2" || before.killSwitch !== false || before.gitCiDelayMs !== 0;
  if (need) {
    const set = await call(LB, "PUT", "/api/settings", { autonomy: "L2", kill_switch: false, git_ci_delay_ms: 0, actor: "sre-demo", reason: "R17 drill baseline" });
    if (set.status !== 200) throw new Error(`settings: ${brief(set)}`);
  }
  try {
    return await fn();
  } finally {
    if (need) {
      await call(LB, "PUT", "/api/settings", { autonomy: before.autonomy, kill_switch: before.killSwitch, git_ci_delay_ms: before.gitCiDelayMs, actor: "sre-demo", reason: "R17 drill restore" });
    }
  }
}

/** The database the API instances use (DATABASE_URL, else the root .env, else the compose default). Read lazily: importing this file changes nothing. */
export function openDb(): Sql {
  const fromFile = existsSync(repo(".env")) ? parseEnv(readFileSync(repo(".env"), "utf-8")).DATABASE_URL : undefined;
  return createDb(process.env.DATABASE_URL ?? fromFile ?? "postgres://ops:ops@localhost:5433/chabagan");
}

export function writeEvidence(name: string, data: unknown) {
  const dir = process.env.CHAOS_LB_EVIDENCE_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(data, null, 2));
}
