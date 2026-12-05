// Stalled-incident sweep: no incident may hang in a state the platform itself is responsible for finishing.
//
// Two statuses are the platform's own work and are normally left within seconds:
//   - EXECUTING   (an approved or auto action is being run: POST /actions executes it inline and records the result)
//   - ATTRIBUTING (the attribution engine is working; a reopened incident also comes back here)
// If the request that should finish them never arrives or dies half-way (a closed tab, a killed API instance, an
// interrupted test run), nothing else moves the incident on. Approvals already have a bounded wait
// (approvalTimeout.ts); this applies the same bound to these two states, on the same sweep tick and the same way:
// the core lifecycle command through dispatch() on the folded stream, appended with optimistic concurrency, the row taken
// with FOR UPDATE SKIP LOCKED and the status re-checked, the scheduler as the recorded actor, and the audit
// (history_events) and on-call notification (outbox) written in the same transaction by PgIncidentStore.append.
//
//   EXECUTING   → ESCALATED     core `escalate` (allowed from EXECUTING for the platform). Never re-runs the action: the
//                               reason says what the idempotency record shows (never started / died with an expired
//                               lease / ran but the result was not recorded); a human resumes and re-plans, and a retry
//                               with the same key applies the effect at most once.
//   ATTRIBUTING → NEEDS_REVIEW  core `decline` (the only platform exit from ATTRIBUTING; escalate is not a transition
//                               from it): a human supplies or confirms the cause.
//
// Left alone: an execution whose idempotency lease is still live, or with a queued saga step (in flight, not stalled).
// Time: wall time since the incident's last recorded event (incidents.updated_at). Timeout: env STALL_TIMEOUT_MS, else
// the stored platform config's safety.stallTimeoutMinutes, else DEFAULT_STALL_TIMEOUT_MS (15 min).

import { dispatch, GITOPS_TERMINAL, type IncidentEvent, type IncidentState, type LifecycleCommand } from "@ops/core";
import type { Sql } from "@ops/adapters/src/db/client";
import { newEventId, PgIncidentStore } from "@ops/adapters/src/db/incidentStore";
import { SCHEDULER } from "./approvalTimeout";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const STALLED_STATUSES = ["EXECUTING", "ATTRIBUTING"] as const;
export type StalledStatus = (typeof STALLED_STATUSES)[number];

export const DEFAULT_STALL_TIMEOUT_MS = 15 * 60_000;

export interface StallTimeoutSetting {
  ms: number;
  source: "env STALL_TIMEOUT_MS" | "platform config safety.stallTimeoutMinutes" | "default";
}

/** Resolve the stall timeout: env override, then the stored platform config, then the default (15 min). */
export async function resolveStallTimeout(sql: Sql, env: Record<string, string | undefined> = process.env): Promise<StallTimeoutSetting> {
  const fromEnv = Number(env.STALL_TIMEOUT_MS);
  if (env.STALL_TIMEOUT_MS && Number.isFinite(fromEnv) && fromEnv > 0) return { ms: fromEnv, source: "env STALL_TIMEOUT_MS" };
  try {
    const [row] = await sql`SELECT config FROM platform_config ORDER BY version DESC LIMIT 1`;
    const min = Number((row?.config as any)?.safety?.stallTimeoutMinutes);
    if (Number.isFinite(min) && min > 0) return { ms: min * 60_000, source: "platform config safety.stallTimeoutMinutes" };
  } catch {
    /* no config table yet */
  }
  return { ms: DEFAULT_STALL_TIMEOUT_MS, source: "default" };
}

export interface StallSweepOptions {
  timeoutMs: number;
  workerId: string;
  limit?: number;
  /** Wall clock (ms) to measure against; defaults to Date.now(). */
  wallNowMs?: number;
  /** Only these incidents (an operator sweeping one incident, or a test scoping to its own rows). */
  incidentIds?: string[];
}

export interface StallSweepOutcome {
  examined: number;
  recovered: { incidentId: string; from: StalledStatus; to: string; stalledMs: number; actionId: string | null; finding: string; eventIds: string[] }[];
  /** Locked by another sweeper or the API, or no longer stalled. */
  skipped: number;
  /** Still within the timeout, or work in flight (live lease, queued saga step). */
  waiting: number;
  errors: { incidentId: string; error: string }[];
}

/** The action an EXECUTING incident was running: the last approved one, else the last auto-executed one. */
function executingActionOf(state: IncidentState): string | null {
  for (let i = state.events.length - 1; i >= 0; i--) {
    const e = state.events[i];
    const p = e.payload as any;
    if (e.type === "approval_decided" && p?.subject === "action" && p?.decision === "approved" && p.actionId) return String(p.actionId);
    if (e.type === "status_changed" && p?.to === "EXECUTING" && p?.actionId) return String(p.actionId);
  }
  return null;
}

type IdemRow = { key: string; action_id: string; status: string; lease_until: Date | null; outcome: any };

export async function sweepStalledIncidents(sql: Sql, opts: StallSweepOptions): Promise<StallSweepOutcome> {
  const out: StallSweepOutcome = { examined: 0, recovered: [], skipped: 0, waiting: 0, errors: [] };
  const ids = opts.incidentIds?.length ? opts.incidentIds : null;
  const wall = opts.wallNowMs ?? Date.now();
  const statuses = [...STALLED_STATUSES] as string[];
  const candidates = (
    await sql`
      SELECT id FROM incidents
      WHERE status = ANY(${statuses}::text[]) AND updated_at < ${new Date(wall - opts.timeoutMs)}
      ${ids ? sql`AND id = ANY(${ids}::text[])` : sql``}
      ORDER BY updated_at LIMIT ${opts.limit ?? 50}`
  ).map((r: any) => r.id as string);

  for (const id of candidates) {
    out.examined++;
    try {
      const r = await sql.begin(async (tx: any) => {
        const [locked] = await tx`SELECT id FROM incidents WHERE id = ${id} AND status = ANY(${statuses}::text[]) FOR UPDATE SKIP LOCKED`;
        if (!locked) return { kind: "skipped" as const };
        const store = new PgIncidentStore(tx);
        const loaded = await store.load(id);
        const from = loaded?.state.status as StalledStatus | undefined;
        if (!loaded || !from || !statuses.includes(from)) return { kind: "skipped" as const };
        const stalledMs = wall - loaded.row.updatedAtMs;
        if (stalledMs < opts.timeoutMs) return { kind: "waiting" as const };
        const nowMs = loaded.row.clockAnchorMs + Math.max(0, wall - loaded.row.wallAnchorMs);
        const mins = (ms: number) => `${Math.round(ms / 60_000)} min`;

        let cmd: LifecycleCommand;
        let actionId: string | null = null;
        let finding: string;
        const facts: Record<string, unknown> = {};
        if (from === "EXECUTING") {
          actionId = executingActionOf(loaded.state);
          const keys: IdemRow[] = await tx`
            SELECT key, action_id, status, lease_until, outcome FROM idempotency_keys
            WHERE incident_id = ${id} ${actionId ? tx`AND action_id = ${actionId}` : tx``}
            ORDER BY updated_at DESC`;
          const live = keys.find((k) => k.status === "IN_PROGRESS" && k.lease_until && k.lease_until.getTime() > wall);
          if (live) return { kind: "waiting" as const }; // an executor still holds the lease: in flight, not stalled
          const [saga] = await tx`SELECT id FROM outbox WHERE aggregate_id = ${id} AND topic = 'saga_step' AND dispatched_at IS NULL LIMIT 1`;
          if (saga) return { kind: "waiting" as const }; // a queued saga step will move it on
          // A real GitOps remediation (ADR 0006) keeps the incident EXECUTING until the controller confirms the sync;
          // the GitOps driver bounds each of its waits (CI, merge approval, sync) itself and escalates on timeout.
          const [gitopsActive] = await tx`SELECT id FROM gitops_remediations WHERE incident_id = ${id} AND state <> ALL(${[...GITOPS_TERMINAL]}::text[]) LIMIT 1`;
          if (gitopsActive) return { kind: "waiting" as const };
          const done = keys.find((k) => k.status === "DONE");
          const expired = keys.find((k) => k.status === "IN_PROGRESS");
          finding = done
            ? `the action ran (idempotency key ${done.key}: ${String(done.outcome?.status ?? "done")}) but its result was never recorded on the incident`
            : expired
              ? `the executor died mid-action (idempotency key ${expired.key} IN_PROGRESS, lease expired ${expired.lease_until?.toISOString() ?? "unknown"}); the effect may be partly applied, and a retry with the same key takes the lease over and applies it at most once`
              : "the action was never started (no idempotency reservation exists): the execute request never arrived";
          Object.assign(facts, { idempotency: keys.map((k) => ({ key: k.key, status: k.status, leaseUntil: k.lease_until?.toISOString() ?? null })) });
          cmd = {
            kind: "escalate",
            reason: `Execution of ${actionId ?? "the approved action"} did not complete: no progress for ${mins(stalledMs)} (bound ${mins(opts.timeoutMs)}); ${finding}. Escalated by the scheduler, the action was not re-run; a human resumes and re-plans.`,
          };
        } else {
          const prior = loaded.state.processing.attribution?.cause;
          finding = prior
            ? `attribution did not finish (the earlier cause ${prior.objectKind}/${prior.objectName} ${prior.field} was not re-confirmed)`
            : "attribution did not finish";
          cmd = {
            kind: "decline",
            reason: `${finding[0].toUpperCase()}${finding.slice(1)}: no progress for ${mins(stalledMs)} (bound ${mins(opts.timeoutMs)}); sent to human review by the scheduler.`,
            missing: [`a completed attribution (none within ${mins(opts.timeoutMs)})`],
          };
        }

        const d = dispatch(loaded.state, cmd, SCHEDULER, { newId: newEventId, nowMs });
        if (!d.ok) throw new Error(`${d.error.code}: ${d.error.message}`);
        const meta = {
          trigger: "stall_timeout",
          stalledStatus: from,
          stalledMs,
          timeoutMs: opts.timeoutMs,
          lastProgressAt: new Date(loaded.row.updatedAtMs).toISOString(),
          actionId,
          finding,
          ...facts,
          scheduler: { worker: opts.workerId },
        };
        for (const e of d.value as IncidentEvent[]) {
          if (e.type === "incident_escalated" || e.type === "cause_declined" || e.type === "status_changed") Object.assign(e.payload, meta);
        }
        await store.append(id, d.value, { expectedVersion: loaded.row.version });
        const to = (d.value.find((e) => e.type === "status_changed")?.payload as any)?.to ?? from;
        return { kind: "recovered" as const, from, to, stalledMs, actionId, finding, eventIds: d.value.map((e) => e.id) };
      });
      if (r.kind === "skipped") out.skipped++;
      else if (r.kind === "waiting") out.waiting++;
      else out.recovered.push({ incidentId: id, from: r.from, to: r.to, stalledMs: r.stalledMs, actionId: r.actionId, finding: r.finding, eventIds: r.eventIds });
    } catch (e) {
      out.errors.push({ incidentId: id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}
