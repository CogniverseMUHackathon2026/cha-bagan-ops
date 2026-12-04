// Approval-timeout sweep (Section 20: "An approval request that times out escalates; it never auto-approves").
//
// Every sweep finds incidents in AWAITING_APPROVAL whose pending approval is older than the timeout and applies
// the core's `approval_timeout` command (AWAITING_APPROVAL → ESCALATED) through the same event-store path as the
// API: dispatch() on the folded stream, then PgIncidentStore.append with optimistic concurrency.
//
// Safe with several workers: each incident is handled in its own transaction that first takes the incident row
// with FOR UPDATE SKIP LOCKED *and* re-checks status = 'AWAITING_APPROVAL'. A second sweeper either skips the
// row while the first holds it, or finds it already ESCALATED once the first commits; the append's
// expectedVersion is a third line of defence. So one pending approval escalates exactly once.
//
// Time: the wait is measured on the incident clock (scenario evaluation time + wall time since the replay),
// the same clock the API stamps approval_requested with and the core approval guard compares against.
// Timeout: env APPROVAL_TIMEOUT_MS, else the stored platform config's safety.approvalTimeoutMinutes, else the
// core default DEFAULT_SAFETY_POLICY.approvalTimeoutMinutes (15 min).

import { DEFAULT_SAFETY_POLICY, dispatch, type Actor } from "@ops/core";
import type { Sql } from "@ops/adapters/src/db/client";
import { newEventId, PgIncidentStore } from "@ops/adapters/src/db/incidentStore";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Who applies the timeout: the platform's scheduler, never a human and never the agent. */
export const SCHEDULER: Actor = { id: "scheduler", role: "platform", kind: "system" };

export const DEFAULT_APPROVAL_TIMEOUT_MS = DEFAULT_SAFETY_POLICY.approvalTimeoutMinutes * 60_000;

export interface TimeoutSetting {
  ms: number;
  source: "env APPROVAL_TIMEOUT_MS" | "platform config safety.approvalTimeoutMinutes" | "core default";
}

/** Resolve the approval timeout: env override, then the stored platform config, then the core default. */
export async function resolveApprovalTimeout(sql: Sql, env: Record<string, string | undefined> = process.env): Promise<TimeoutSetting> {
  const fromEnv = Number(env.APPROVAL_TIMEOUT_MS);
  if (env.APPROVAL_TIMEOUT_MS && Number.isFinite(fromEnv) && fromEnv > 0) return { ms: fromEnv, source: "env APPROVAL_TIMEOUT_MS" };
  try {
    const [row] = await sql`SELECT config FROM platform_config ORDER BY version DESC LIMIT 1`;
    const min = Number((row?.config as any)?.safety?.approvalTimeoutMinutes);
    if (Number.isFinite(min) && min > 0) return { ms: min * 60_000, source: "platform config safety.approvalTimeoutMinutes" };
  } catch {
    /* no config table yet: fall back to the core default */
  }
  return { ms: DEFAULT_APPROVAL_TIMEOUT_MS, source: "core default" };
}

export interface SweepOptions {
  timeoutMs: number;
  /** Recorded on the escalation so the audit shows which worker process applied it. */
  workerId: string;
  /** Most incidents examined per sweep. */
  limit?: number;
  /** Wall clock (ms) to measure against; defaults to Date.now(). */
  wallNowMs?: number;
  /** Only these incidents (an operator sweeping one incident, or a test scoping to its own rows). */
  incidentIds?: string[];
}

export interface SweepOutcome {
  examined: number;
  escalated: { incidentId: string; actionId: string; waitedMs: number; eventIds: string[] }[];
  /** Locked by another sweeper or the API at that moment, or no longer awaiting approval. */
  skipped: number;
  /** Still within the timeout. */
  waiting: number;
  errors: { incidentId: string; error: string }[];
}

export async function sweepApprovalTimeouts(sql: Sql, opts: SweepOptions): Promise<SweepOutcome> {
  const out: SweepOutcome = { examined: 0, escalated: [], skipped: 0, waiting: 0, errors: [] };
  const ids = opts.incidentIds?.length ? opts.incidentIds : null;
  const candidates = (
    await sql`
      SELECT id FROM incidents WHERE status = 'AWAITING_APPROVAL'
      ${ids ? sql`AND id = ANY(${ids}::text[])` : sql``}
      ORDER BY updated_at LIMIT ${opts.limit ?? 50}`
  ).map((r: any) => r.id as string);

  for (const id of candidates) {
    out.examined++;
    try {
      const r = await sql.begin(async (tx: any) => {
        // Take the row only if nobody else holds it and it is still waiting; otherwise leave it alone.
        const [locked] = await tx`SELECT id FROM incidents WHERE id = ${id} AND status = 'AWAITING_APPROVAL' FOR UPDATE SKIP LOCKED`;
        if (!locked) return { kind: "skipped" as const };
        const store = new PgIncidentStore(tx);
        const loaded = await store.load(id);
        if (!loaded || loaded.state.status !== "AWAITING_APPROVAL") return { kind: "skipped" as const };
        const pending = loaded.state.processing.pendingApproval;
        if (!pending) return { kind: "skipped" as const };

        const wall = opts.wallNowMs ?? Date.now();
        const nowMs = loaded.row.clockAnchorMs + Math.max(0, wall - loaded.row.wallAnchorMs);
        const waitedMs = nowMs - pending.requestedAtMs;
        if (waitedMs < opts.timeoutMs) return { kind: "waiting" as const };

        const d = dispatch(loaded.state, { kind: "approval_timeout", actionId: pending.actionId, waitedMs }, SCHEDULER, { newId: newEventId, nowMs });
        if (!d.ok) throw new Error(`${d.error.code}: ${d.error.message}`);
        // Who and why, on the escalation itself (the history row carries the actor "scheduler").
        const reason = `approval for ${pending.actionId} not decided within ${Math.round(opts.timeoutMs / 1000)} s (waited ${Math.round(waitedMs / 1000)} s); escalated by the scheduler, never auto-approved`;
        for (const e of d.value) {
          if (e.type === "incident_escalated" || e.type === "status_changed") {
            Object.assign(e.payload, {
              trigger: "approval_timeout",
              actionId: pending.actionId,
              pendingActionId: pending.actionId,
              approverRole: pending.approverRole,
              requestedAtMs: pending.requestedAtMs,
              waitedMs,
              timeoutMs: opts.timeoutMs,
              scheduler: { worker: opts.workerId },
              schedulerReason: reason,
            });
          }
        }
        await store.append(id, d.value, { expectedVersion: loaded.row.version });
        return { kind: "escalated" as const, actionId: pending.actionId, waitedMs, eventIds: d.value.map((e) => e.id) };
      });
      if (r.kind === "skipped") out.skipped++;
      else if (r.kind === "waiting") out.waiting++;
      else out.escalated.push({ incidentId: id, actionId: r.actionId, waitedMs: r.waitedMs, eventIds: r.eventIds });
    } catch (e) {
      // ConcurrencyError included: someone appended between our load and append; the next sweep re-reads.
      out.errors.push({ incidentId: id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}
