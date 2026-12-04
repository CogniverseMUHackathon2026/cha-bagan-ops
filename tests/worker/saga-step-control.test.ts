// P0 regression: a saga step queued before the kill switch was pressed (or before autonomy was lowered to L0)
// must not continue the Git saga (CI → merge → sync) when the worker picks it up later. The worker re-reads the
// platform controls at execution time, records the halt and escalates; it never merges on a stale authorisation.
// Pure: the Git saga, incident store and settings are fakes, so this runs without Postgres.

import { describe, expect, it } from "vitest";
import { detect, dispatch, fold, type Actor, type IncidentEvent, type LifecycleCommand } from "@ops/core";
import type { ClaimedMessage } from "@ops/adapters/src/db/incidentStore";
import { runSagaStep, type SagaStepDeps } from "../../apps/worker/src/sagaStep";
import { MIN, agentActor, eventCtx, human, system } from "../helpers";

/* eslint-disable @typescript-eslint/no-explicit-any */

const WORKER: Actor = { id: "worker-test", role: "platform", kind: "system" };
const NOW = Date.parse("2026-12-03T02:05:00+06:00");
const cause = { objectKind: "DestinationRule", objectName: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections", previousValue: "200", currentValue: "20", changeEvent: "a41f9c2" };

/** An incident in EXECUTING: the revert PR was approved, opened, and its CI/merge/sync queued. */
function executingIncident(id: string): IncidentEvent[] {
  const ctx = eventCtx(NOW - 10 * MIN, `EV-${id}`);
  const events: IncidentEvent[] = detect(id, system, ctx, { summary: "payments-api 503s", severity: "SEV-1", severityReason: "test" });
  const script: [LifecycleCommand, Actor][] = [
    [{ kind: "start_attribution" }, agentActor],
    [{ kind: "attribute", cause, evidence: ["MET-1"], ruledOut: ["ledger-service down: 8/8 ready"] }, agentActor],
    [{ kind: "plan", planId: "PLAN-001-1", summary: "revert via Git" }, agentActor],
    [{ kind: "request_approval", actionId: "ACT-1-1", approverRole: "platform-engineer", reason: "Git remediation" }, agentActor],
    [{ kind: "approve", actionId: "ACT-1-1", argsDigest: "d1", note: "revert it" } as never, { ...human, role: "platform-engineer" }],
  ];
  for (const [cmd, actor] of script) {
    ctx.advance(MIN);
    const r = dispatch(fold(id, events), cmd, actor, ctx);
    if (!r.ok) throw new Error(`${cmd.kind}: ${r.error.message}`);
    events.push(...r.value);
  }
  return events;
}

function harness(id: string, settings: { autonomy: string; killSwitch: boolean } | (() => never)) {
  const events = executingIncident(id);
  const calls = { continueQueued: 0, appended: [] as IncidentEvent[] };
  const deps: SagaStepDeps & { settings: (tx: any) => { get(): Promise<any> } } = {
    git: () => ({
      async continueQueued(prNumber: number) {
        calls.continueQueued++;
        return {
          saga: { status: "completed", escalate: false, log: [{ phase: "forward", step: "merge", ok: true }] },
          pr: { number: prNumber, status: "merged" },
        };
      },
    }),
    store: () => ({
      async load() {
        return { row: { clockAnchorMs: NOW, wallAnchorMs: NOW }, state: fold(id, events) };
      },
      async append(_id: string, evs: IncidentEvent[]) {
        calls.appended.push(...evs);
      },
    }),
    settings: () => ({
      async get() {
        if (typeof settings === "function") return settings();
        return { ...settings, effectiveAutonomy: settings.killSwitch ? "L0" : settings.autonomy };
      },
    }),
    wallNowMs: () => NOW,
    newId: (() => {
      let n = 0;
      return () => `EV-W-${++n}`;
    })(),
  };
  const message: ClaimedMessage = {
    id: 1,
    topic: "saga_step",
    aggregateId: id,
    payload: { kind: "git_pr.continue", incidentId: id, runId: "RUN-1", prNumber: 7, actionId: "ACT-1-1", idempotencyKey: "k", controller: "argocd" },
    attempts: 0,
    createdAtMs: NOW - 5 * MIN,
  };
  return { deps, calls, message, statusBefore: fold(id, events).status };
}

describe("worker saga step honours the kill switch and autonomy level at execution time (P0)", () => {
  it("precondition: the fake incident is EXECUTING", () => {
    expect(harness("INC-S0", { autonomy: "L2", killSwitch: false }).statusBefore).toBe("EXECUTING");
  });

  it("kill switch on: the queued saga does not continue (no CI/merge/sync), the halt is recorded and the incident escalates", async () => {
    const h = harness("INC-S1", { autonomy: "L3", killSwitch: true });
    const r = await runSagaStep({}, h.message, WORKER, h.deps);
    expect(h.calls.continueQueued).toBe(0);
    expect(r.halted).toBe(true);
    const types = h.calls.appended.map((e) => e.type);
    expect(types).toContain("saga_halted");
    expect(types).not.toContain("saga_continued");
    expect(types).toContain("incident_escalated");
    const halted = h.calls.appended.find((e) => (e.type as string) === "saga_halted")!;
    expect(halted.payload).toMatchObject({ prNumber: 7, actionId: "ACT-1-1", code: "KILL_SWITCH", effectiveAutonomy: "L0" });
  });

  it("autonomy lowered to L0 after queueing: the saga does not continue", async () => {
    const h = harness("INC-S2", { autonomy: "L0", killSwitch: false });
    const r = await runSagaStep({}, h.message, WORKER, h.deps);
    expect(h.calls.continueQueued).toBe(0);
    expect(r.halted).toBe(true);
    expect(h.calls.appended.find((e) => (e.type as string) === "saga_halted")!.payload).toMatchObject({ code: "AUTONOMY" });
  });

  it("an unknown autonomy level fails closed", async () => {
    const h = harness("INC-S3", { autonomy: "L9", killSwitch: false });
    await runSagaStep({}, h.message, WORKER, h.deps);
    expect(h.calls.continueQueued).toBe(0);
  });

  it("settings unreadable: nothing runs and the step is retried (the error propagates)", async () => {
    const h = harness("INC-S4", () => {
      throw new Error("settings table unreachable");
    });
    await expect(runSagaStep({}, h.message, WORKER, h.deps)).rejects.toThrow(/settings table unreachable/);
    expect(h.calls.continueQueued).toBe(0);
    expect(h.calls.appended).toHaveLength(0);
  });

  it("controls still allow it (L2, kill switch off): the saga continues as before", async () => {
    const h = harness("INC-S5", { autonomy: "L2", killSwitch: false });
    const r = await runSagaStep({}, h.message, WORKER, h.deps);
    expect(h.calls.continueQueued).toBe(1);
    expect(r.halted).toBeFalsy();
    expect(h.calls.appended.map((e) => e.type)).toEqual(["saga_continued"]);
  });
});
