// The worker's saga_step handler: continue a Git revert saga whose CI/merge/sync was queued with a delay, and
// escalate if it compensated. Its collaborators (Git saga, incident store, settings) are built per message from
// the claiming transaction; tests swap them for fakes through `deps`.
//
// The kill switch and the autonomy level are re-read when the step runs, not when it was queued: a step queued
// before a human pressed the kill switch (or lowered the level to L0) is halted, recorded and escalated, and the
// saga does not merge or sync. Unreadable settings throw, so nothing runs and the outbox retries the step.

import { controlGate, dispatch as dispatchCommand, makeEvent, type Actor, type IncidentEvent, type IncidentState } from "@ops/core";
import { newEventId, PgIncidentStore, PgSettingsStore, type ClaimedMessage } from "@ops/adapters/src/db/incidentStore";
import { SimulatedCluster } from "@ops/adapters/src/remediation/simulatedCluster";
import { GitPullRequestRemediation } from "@ops/adapters/src/remediation/gitPullRequest";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface SagaStepResult {
  incidentId: string;
  prNumber: number;
  prStatus?: string;
  sagaStatus?: string;
  log?: { phase: string; step: string; ok: boolean }[];
  /** True when the platform controls refused the step: the saga was not continued. */
  halted?: boolean;
  haltReason?: string;
}

export interface SagaStepDeps {
  /** The Git remediation that continues the queued saga. */
  git(tx: any, p: Record<string, any>): { continueQueued(prNumber: number): Promise<{ saga: any; pr: any }> };
  /** The incident event store. */
  store(tx: any): {
    load(incidentId: string): Promise<{ row: { clockAnchorMs: number; wallAnchorMs: number }; state: IncidentState } | null>;
    append(incidentId: string, events: IncidentEvent[]): Promise<unknown>;
  };
  /** The platform controls (kill switch, autonomy level), read with the claiming transaction. */
  settings(tx: any): { get(): Promise<{ autonomy: string; killSwitch: boolean }> };
  wallNowMs(): number;
  newId(): string;
}

export const defaultSagaStepDeps: SagaStepDeps = {
  git: (tx, p) =>
    new GitPullRequestRemediation({
      sql: tx,
      cluster: new SimulatedCluster(tx, String(p.runId)),
      incidentId: String(p.incidentId),
      controller: p.controller ? String(p.controller) : undefined,
      ciFail: process.env.GIT_SIM_CI_FAIL === "1",
    }),
  store: (tx) => new PgIncidentStore(tx),
  settings: (tx) => ({ get: () => new PgSettingsStore(tx).get(tx) }),
  wallNowMs: () => Date.now(),
  newId: newEventId,
};

/** Continue a Git revert saga whose CI/merge/sync was queued with a delay; escalate if it compensated. */
export async function runSagaStep(tx: any, m: ClaimedMessage, worker: Actor, deps: SagaStepDeps = defaultSagaStepDeps): Promise<SagaStepResult> {
  const p = m.payload;
  if (p.kind !== "git_pr.continue") throw new Error(`unknown saga step kind "${String(p.kind)}"`);
  const incidentId = String(p.incidentId);
  const prNumber = Number(p.prNumber);

  // Controls first, before any CI/merge/sync step: merging is an execution, which needs L1 or above (the
  // autonomy guard's own line: L0 and the kill switch block, an unknown level fails closed).
  const gate = controlGate(await deps.settings(tx).get(), "L1", `continuing revert PR #${prNumber} (CI → merge → sync)`);

  const store = deps.store(tx);
  const loaded = await store.load(incidentId);
  if (!loaded) throw new Error(`incident ${incidentId} not found`);
  const nowMs = loaded.row.clockAnchorMs + Math.max(0, deps.wallNowMs() - loaded.row.wallAnchorMs);
  const ctx = { newId: deps.newId, nowMs };

  if (!gate.allowed) {
    const events = [
      makeEvent(ctx, incidentId, "saga_halted" as never, worker, {
        prNumber,
        actionId: p.actionId,
        code: gate.code,
        effectiveAutonomy: gate.effective,
        reason: gate.reason,
      }),
    ];
    // A human owns it now: the PR stays open and unmerged for them to merge, close or re-approve.
    const r = dispatchCommand(loaded.state, { kind: "escalate", reason: `Revert PR #${prNumber} not continued: ${gate.reason}` }, worker, ctx);
    if (r.ok) events.push(...r.value);
    await store.append(incidentId, events);
    return { incidentId, prNumber, halted: true, haltReason: gate.reason };
  }

  const { saga, pr } = await deps.git(tx, p).continueQueued(prNumber);
  const events = [
    makeEvent(ctx, incidentId, "saga_continued" as never, worker, {
      prNumber: pr.number,
      prStatus: pr.status,
      actionId: p.actionId,
      sagaStatus: saga.status,
      failedStep: saga.failedStep ?? null,
      log: saga.log,
    }),
  ];
  if (saga.escalate) {
    const r = dispatchCommand(loaded.state, { kind: "escalate", reason: `Revert PR #${pr.number} saga ${saga.status} at ${saga.failedStep}: compensations ran in reverse` }, worker, ctx);
    if (r.ok) events.push(...r.value);
  }
  await store.append(incidentId, events);
  return { incidentId, prNumber: pr.number, prStatus: pr.status, sagaStatus: saga.status, log: saga.log };
}
