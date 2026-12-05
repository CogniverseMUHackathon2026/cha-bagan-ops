// Background worker, separate from the API (R17): drains the transactional outbox and writes a heartbeat.
//
// - Claims due messages with FOR UPDATE SKIP LOCKED, so several workers never take the same message.
// - Each message's effect is written with the claiming transaction and committed together with its
//   dispatched mark: notifications are recorded once (UNIQUE outbox_id) and relayed to the configured Notifier
//   (NOTIFIER: console log line by default, webhook POST with NOTIFY_WEBHOOK_URL; notifications.ts); a notifier
//   failure rolls the record back and the message is retried with backoff. Queued saga steps run once.
// - A heartbeat row every loop is the input of the dead-man's switch (/api/readyz, /api/metrics).
// - Every APPROVAL_SWEEP_MS it escalates approvals left undecided past the timeout (approvalTimeout.ts):
//   core approval_timeout, applied once even with several workers (SKIP LOCKED + status re-check + version).
//   On the same tick it bounds the platform's own work (stallTimeout.ts): an incident with no progress in EXECUTING
//   past STALL_TIMEOUT_MS is escalated (the action is never re-run), one in ATTRIBUTING goes to human review.
//
// Run: pnpm worker   (env: DATABASE_URL from the root .env; WORKER_POLL_MS, WORKER_BATCH, GIT_SIM_CI_FAIL,
//                     NOTIFIER (console | webhook), NOTIFY_WEBHOOK_URL, NOTIFY_WEBHOOK_SECRET, NOTIFY_WEBHOOK_TIMEOUT_MS,
//                     APPROVAL_TIMEOUT_MS (default: config safety.approvalTimeoutMinutes, else 15 min),
//                     APPROVAL_SWEEP_MS (default 15000; 0 disables the sweep, approvals and stalls alike),
//                     STALL_TIMEOUT_MS (default: config safety.stallTimeoutMinutes, else 15 min),
//                     APPROVAL_SWEEP_INCIDENTS (optional comma list: sweep only these incidents, e.g. for a demo),
//                     GITOPS_DRIVER_MS (default 5000; 0 disables the GitOps remediation driver, gitops.ts))

import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dispatch as dispatchCommand, makeEvent, type Actor } from "@ops/core";
import { createDb, migrate } from "@ops/adapters/src/db/client";
import { newEventId, PgHeartbeat, PgIncidentStore, PgOutbox, type ClaimedMessage } from "@ops/adapters/src/db/incidentStore";
import { SimulatedCluster } from "@ops/adapters/src/remediation/simulatedCluster";
import { GitPullRequestRemediation } from "@ops/adapters/src/remediation/gitPullRequest";
import { resolveApprovalTimeout, sweepApprovalTimeouts } from "./approvalTimeout";
import { deliverNotification, workerNotifier } from "./notifications";
import { resolveStallTimeout, sweepStalledIncidents } from "./stallTimeout";
import { createGitOpsLoop } from "./gitops";

/* eslint-disable @typescript-eslint/no-explicit-any */

function repoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const up = dirname(dir);
    if (up === dir) return process.cwd();
    dir = up;
  }
}

const root = repoRoot();
if (existsSync(join(root, ".env"))) process.loadEnvFile(join(root, ".env"));
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("[worker] DATABASE_URL is not set (copy .env.example to .env at the repository root)");
  process.exit(1);
}

const WORKER_ID = process.env.WORKER_ID ?? `worker-${hostname()}-${process.pid}`;
const POLL_MS = Number(process.env.WORKER_POLL_MS) || 1000;
const BATCH = Number(process.env.WORKER_BATCH) || 25;
const SWEEP_MS = process.env.APPROVAL_SWEEP_MS === undefined ? 15_000 : Math.max(0, Number(process.env.APPROVAL_SWEEP_MS) || 0);
const SWEEP_ONLY = (process.env.APPROVAL_SWEEP_INCIDENTS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const WORKER: Actor = { id: WORKER_ID, role: "platform", kind: "system" };

const sql = createDb(url);
const outbox = new PgOutbox(sql);
// One notifier for the process: a webhook notifier keeps its circuit breaker and retry budget across messages.
const notifier = workerNotifier(process.env);
const heartbeat = new PgHeartbeat(sql);
// GitOps remediation driver (gitops.ts): every GITOPS_DRIVER_MS (default 5000; 0 disables), stats in the heartbeat.
const gitops = createGitOpsLoop({ sql, workerId: WORKER_ID, log: (m, e) => log(m, e) });
const stats = {
  startedAt: new Date().toISOString(),
  loops: 0,
  dispatched: 0,
  failed: 0,
  notifications: 0,
  sagaSteps: 0,
  approvalSweeps: 0,
  approvalTimeouts: 0,
  approvalTimeoutMs: null as number | null,
  stallSweeps: 0,
  stallRecoveries: 0,
  stallTimeoutMs: null as number | null,
  lastError: null as string | null,
};
let lastSweepAt = 0;

/** Escalate approvals left undecided past the timeout (never auto-approve). */
async function sweepApprovals() {
  if (SWEEP_MS === 0 || Date.now() - lastSweepAt < SWEEP_MS) return;
  lastSweepAt = Date.now();
  const timeout = await resolveApprovalTimeout(sql);
  stats.approvalTimeoutMs = timeout.ms;
  const r = await sweepApprovalTimeouts(sql, { timeoutMs: timeout.ms, workerId: WORKER_ID, incidentIds: SWEEP_ONLY });
  stats.approvalSweeps++;
  stats.approvalTimeouts += r.escalated.length;
  for (const e of r.escalated) {
    log("approval_timeout", { incident: e.incidentId, action: e.actionId, waitedS: Math.round(e.waitedMs / 1000), timeoutS: Math.round(timeout.ms / 1000), timeoutSource: timeout.source, actor: "scheduler" });
  }
  for (const e of r.errors) log("approval_timeout_error", { incident: e.incidentId, error: e.error });
  await sweepStalled().catch((e) => log("stall_sweep_error", { error: e instanceof Error ? e.message : String(e) }));
}

/** Same tick: escalate EXECUTING / send ATTRIBUTING to review once no progress was made past the bound (stallTimeout.ts). */
async function sweepStalled() {
  const timeout = await resolveStallTimeout(sql);
  stats.stallTimeoutMs = timeout.ms;
  const r = await sweepStalledIncidents(sql, { timeoutMs: timeout.ms, workerId: WORKER_ID, incidentIds: SWEEP_ONLY });
  stats.stallSweeps++;
  stats.stallRecoveries += r.recovered.length;
  for (const e of r.recovered) {
    log("stall_timeout", { incident: e.incidentId, from: e.from, to: e.to, action: e.actionId, stalledS: Math.round(e.stalledMs / 1000), timeoutS: Math.round(timeout.ms / 1000), timeoutSource: timeout.source, finding: e.finding, actor: "scheduler" });
  }
  for (const e of r.errors) log("stall_timeout_error", { incident: e.incidentId, error: e.error });
}

const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: "cha-bagan-worker", worker: WORKER_ID, msg, ...extra }));

async function relayNotification(tx: any, m: ClaimedMessage) {
  const receipt = await deliverNotification(tx, m, notifier);
  if (!receipt) return; // recorded by an earlier delivery of this message: nothing is sent twice
  stats.notifications++;
  // The console notifier's own JSON line is the delivery; other notifiers get a relay record here.
  if (notifier.name !== "console") log("notification_relayed", { notifier: receipt.notifier, channel: m.payload.channel, entity: m.aggregateId, subject: m.payload.subject, detail: receipt.detail });
}

/** Continue a Git revert saga whose CI/merge/sync was queued with a delay; escalate if it compensated. */
async function runSagaStep(tx: any, m: ClaimedMessage) {
  const p = m.payload;
  if (p.kind !== "git_pr.continue") throw new Error(`unknown saga step kind "${String(p.kind)}"`);
  const incidentId = String(p.incidentId);
  const cluster = new SimulatedCluster(tx, String(p.runId));
  const git = new GitPullRequestRemediation({
    sql: tx,
    cluster,
    incidentId,
    controller: p.controller ? String(p.controller) : undefined,
    ciFail: process.env.GIT_SIM_CI_FAIL === "1",
  });
  const { saga, pr } = await git.continueQueued(Number(p.prNumber));
  stats.sagaSteps++;
  log("saga_step", { incident: incidentId, pr: pr.number, status: saga.status, steps: saga.log.map((l) => `${l.phase}:${l.step}:${l.ok ? "ok" : "fail"}`) });

  const store = new PgIncidentStore(tx);
  const loaded = await store.load(incidentId);
  if (!loaded) throw new Error(`incident ${incidentId} not found`);
  const nowMs = loaded.row.clockAnchorMs + Math.max(0, Date.now() - loaded.row.wallAnchorMs);
  const ctx = { newId: newEventId, nowMs };
  const events = [
    makeEvent(ctx, incidentId, "saga_continued" as never, WORKER, {
      prNumber: pr.number,
      prStatus: pr.status,
      actionId: p.actionId,
      sagaStatus: saga.status,
      failedStep: saga.failedStep ?? null,
      log: saga.log,
    }),
  ];
  if (saga.escalate) {
    const r = dispatchCommand(loaded.state, { kind: "escalate", reason: `Revert PR #${pr.number} saga ${saga.status} at ${saga.failedStep}: compensations ran in reverse` }, WORKER, ctx);
    if (r.ok) events.push(...r.value);
  }
  await store.append(incidentId, events);
}

async function dispatch(tx: any, m: ClaimedMessage) {
  if (m.topic === "notification") return relayNotification(tx, m);
  if (m.topic === "saga_step") return runSagaStep(tx, m);
  throw new Error(`unknown outbox topic "${m.topic}"`);
}

let running = true;
async function loop() {
  await migrate(sql, resolve(root, "packages/adapters/src/db/migrations"));
  log("started", { pollMs: POLL_MS, batch: BATCH, notifier: notifier.name, approvalSweepMs: SWEEP_MS, approvalSweepOnly: SWEEP_ONLY.length ? SWEEP_ONLY : "all", approvalTimeout: await resolveApprovalTimeout(sql) });
  while (running) {
    stats.loops++;
    try {
      await sweepApprovals().catch((e) => log("approval_sweep_error", { error: e instanceof Error ? e.message : String(e) }));
      await gitops.tick();
      const r = await outbox.drain(WORKER_ID, BATCH, dispatch);
      stats.dispatched += r.dispatched;
      stats.failed += r.failed;
      const s = await outbox.stats();
      await heartbeat.beat(WORKER_ID, { ...stats, outboxPending: s.pending, outboxLagS: s.oldestPendingAgeS, gitops: gitops.stats });
      if (r.dispatched === BATCH) continue; // more due: go again without sleeping
    } catch (e) {
      stats.lastError = e instanceof Error ? e.message : String(e);
      log("loop_error", { error: stats.lastError });
    }
    await new Promise((res) => setTimeout(res, POLL_MS));
  }
}

const stop = async (signal: string) => {
  if (!running) return;
  running = false;
  log("stopping", { signal });
  await sql.end({ timeout: 5 });
  process.exit(0);
};
process.on("SIGINT", () => void stop("SIGINT"));
process.on("SIGTERM", () => void stop("SIGTERM"));

loop().catch((e) => {
  log("fatal", { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
