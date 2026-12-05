// GitOps remediation driver loop (ADR 0006, reports/gitops-design.md §5, §10 WP4).
//
// Every GITOPS_DRIVER_MS (default 5000; 0 disables) the worker claims due remediations (lease + SKIP LOCKED in
// PgGitOpsStore.claimDue, so several workers and the web's inline drive never act on the same record at once) and
// advances each one step with the pure core machine through driveDue: open the PR, poll CI, wait for the human merge
// approval, merge, wait for the controller's sync report, hand the incident to verification, time out and escalate.
// A compensating remediation (revert of a merged fix) settles its original on the same tick.
//
// The driver never closes an incident and never changes the live system: it changes Git, the controller syncs.
// The incident hooks (complete_execution once synced, escalate on failure/timeout) live with the web server
// (apps/web/src/server/gitops/hooks.ts) and only use package imports, so both processes share one implementation.

import type { Sql } from "@ops/adapters/src/db/client";
import { driveDue } from "@ops/adapters/src/gitops/driver";
import { createDriverDeps, settleCompensations } from "../../web/src/server/gitops/hooks";

export interface GitOpsLoopStats {
  enabled: boolean;
  intervalMs: number;
  lastTickAtMs: number | null;
  ticks: number;
  driven: number;
  compensationsSettled: number;
  errors: number;
  lastError: string | null;
}

export function gitopsIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  if (env.GITOPS_DRIVER_MS === undefined) return 5_000;
  const n = Number(env.GITOPS_DRIVER_MS);
  return Number.isFinite(n) && n > 0 ? Math.max(500, n) : 0;
}

export function createGitOpsLoop(o: { sql: Sql; workerId: string; env?: NodeJS.ProcessEnv; log: (msg: string, extra?: Record<string, unknown>) => void; batch?: number }) {
  const env = o.env ?? process.env;
  const intervalMs = gitopsIntervalMs(env);
  const stats: GitOpsLoopStats = { enabled: intervalMs > 0, intervalMs, lastTickAtMs: null, ticks: 0, driven: 0, compensationsSettled: 0, errors: 0, lastError: null };
  const deps = createDriverDeps({
    sql: o.sql,
    env,
    // notifier: the default OutboxNotifier, so driver notifications go through the outbox like every other one
    log: (e) => o.log(`gitops_${String((e as { level?: string }).level ?? "info")}`, e as Record<string, unknown>),
  });
  let lastAt = 0;
  let busy = false;

  /** One driver tick when due; never throws (errors are counted and logged; the record's lease simply expires). */
  async function tick(force = false): Promise<void> {
    if (!stats.enabled || busy) return;
    if (!force && Date.now() - lastAt < intervalMs) return;
    lastAt = Date.now();
    busy = true;
    try {
      const n = await driveDue(deps, o.workerId, o.batch ?? 10);
      const c = await settleCompensations(o.sql, deps);
      stats.driven += n;
      stats.compensationsSettled += c;
      if (n || c) o.log("gitops_tick", { driven: n, compensationsSettled: c });
    } catch (e) {
      stats.errors++;
      stats.lastError = e instanceof Error ? e.message : String(e);
      o.log("gitops_tick_error", { error: stats.lastError });
    } finally {
      stats.ticks++;
      stats.lastTickAtMs = Date.now();
      busy = false;
    }
  }

  return { tick, stats };
}
