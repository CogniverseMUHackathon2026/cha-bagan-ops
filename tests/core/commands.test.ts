// IncidentCommand driving port (Command pattern): the pure handler runs the Section 12 order (validation →
// idempotency → safety chain → State machine) and the in-memory CommandBus appends what it returns. The plan and the
// safety contexts come from the incident pipeline on scenario A, so the gate decisions are the real ones:
// the revert of a human's change made 8 minutes ago is held for a platform-engineer's approval.

import { beforeAll, describe, expect, it } from "vitest";
import {
  InMemoryCommandBus,
  IncidentCommandDispatcher,
  actionDigest,
  analyzeIncident,
  attributionRefOf,
  commandDigest,
  decideIncidentCommand,
  detect,
  fold,
  safetyPolicyFrom,
  sameObjectTarget,
  type Actor,
  type IncidentAnalysis,
  type IncidentCommand,
  type IncidentEvent,
  type ProposedAction,
  type SafetyContext,
} from "@ops/core";
import { MemoryNotifier, NotifyingSubscriber } from "@ops/adapters";
import { agentActor, config, eventCtx, human, scenario, system } from "../helpers";

const A = scenario("A");
const INC = "INC-A-CMD";
const platformEngineer: Actor = { id: "farid.platform", role: "platform-engineer", kind: "human" };

let analysis: IncidentAnalysis;
let revert: ProposedAction;

function safetyFor(killSwitch: () => boolean) {
  return (_incidentId: string, actionId: string): SafetyContext | null => {
    const action = analysis.plan?.actions.find((a) => a.id === actionId);
    if (!action) return null;
    return {
      action,
      argsDigest: actionDigest(action),
      targetRevision: sameObjectTarget(action, { revisions: A.revisions, causeRevision: analysis.causeRevision }),
      changeRecords: analysis.facts.changeRecords.map((c) => ({ id: c.id, type: c.type, status: c.status, openedBy: c.openedBy })),
      gitops: analysis.gitops,
      autonomy: "L2",
      killSwitch: killSwitch(),
      executedActionsLastHour: 0,
      nowMs: A.evaluationMs,
      policy: safetyPolicyFrom(config),
    };
  };
}

function newBus(opts: { killSwitch?: () => boolean } = {}) {
  let t = A.evaluationMs;
  const bus = new InMemoryCommandBus({ clock: { now: () => (t += 1000) }, safetyFor: safetyFor(opts.killSwitch ?? (() => false)) });
  bus.open(INC, detect(INC, system, eventCtx(A.evaluationMs, "DET"), { summary: "payments-api 503 UO", severity: "SEV-1", severityReason: "user-visible 14.2%" }));
  return bus;
}

const cmd = (c: Omit<IncidentCommand, "incidentId"> & { incidentId?: string }) => ({ incidentId: INC, ...c }) as IncidentCommand;

/** Drive the incident to PLANNING with the pipeline's attribution and plan. */
async function toPlanning(bus: InMemoryCommandBus) {
  const att = analysis.attribution;
  expect((await bus.dispatch(cmd({ kind: "start_attribution", actor: agentActor, payload: {} }))).ok).toBe(true);
  const attributed = await bus.dispatch(
    cmd({
      kind: "attribute",
      actor: agentActor,
      payload: {
        cause: attributionRefOf(att.cause!),
        evidence: [...att.evidence.metrics, ...att.evidence.logs, ...att.evidence.spans].map((e) => e.id),
        ruledOut: att.ruledOut.map((r) => r.alternative),
      },
    }),
  );
  expect(attributed).toMatchObject({ ok: true, statusAfter: "ATTRIBUTED" });
  const planned = await bus.dispatch(cmd({ kind: "plan", actor: agentActor, payload: { planId: analysis.plan!.id, summary: `${analysis.plan!.actions.length} actions` } }));
  expect(planned).toMatchObject({ ok: true, statusAfter: "PLANNING" });
}

beforeAll(() => {
  let t = 0;
  analysis = analyzeIncident(
    { incidentId: INC, planId: "PLAN-A-1", windowStartMs: A.windowStartMs, windowEndMs: A.windowEndMs, evaluationMs: A.evaluationMs, requests: A.requests, metrics: A.metrics, logs: A.logs, spans: A.spans, revisions: A.revisions, context: A.context, config, gate: { autonomy: "L2", killSwitch: false } },
    { now: () => ++t },
    {},
    { targetRevision: sameObjectTarget },
  );
  revert = analysis.plan!.actions.find((a) => a.revertsRevisionId)!;
  expect(revert).toBeDefined();
});

describe("IncidentCommand port: CommandBus drives the State machine", () => {
  it("walks attribution → plan → approval request → approval → execution → verification → closure", async () => {
    const bus = newBus();
    await toPlanning(bus);
    const req = await bus.dispatch(cmd({ kind: "request_approval", actor: agentActor, payload: { actionId: revert.id, approverRole: "platform-engineer", reason: "human change 8 min ago" } }));
    expect(req).toMatchObject({ ok: true, statusBefore: "PLANNING", statusAfter: "AWAITING_APPROVAL" });
    expect(req.gate?.outcome).toBe("requires_approval");
    expect(req.gate?.heldBy).toContain("human_recency");
    expect(req.events.find((e) => e.type === "approval_requested")?.payload).toMatchObject({ actionId: revert.id, argsDigest: actionDigest(revert) });

    const ok = await bus.dispatch(cmd({ kind: "approve", actor: platformEngineer, payload: { actionId: revert.id, note: "revert the cap" } }));
    expect(ok).toMatchObject({ ok: true, statusAfter: "EXECUTING" });
    expect(ok.gate).toMatchObject({ outcome: "execute", mode: "approved" });
    expect(ok.events.find((e) => e.type === "approval_decided")?.payload).toMatchObject({ decision: "approved", argsDigest: actionDigest(revert) });

    expect((await bus.dispatch(cmd({ kind: "complete_execution", actor: system, payload: { actionId: revert.id, before: "20", after: "200" } }))).statusAfter).toBe("VERIFYING");
    expect(
      (await bus.dispatch(cmd({ kind: "record_verification", actor: system, payload: { verification: { causeRemoved: true, symptomResolved: true, recovered: true, heldForMs: 300_000, reason: "error rate back under 0.1% for 5 min" } } }))).ok,
    ).toBe(true);
    const closed = await bus.dispatch(cmd({ kind: "close", actor: human, payload: { recovery: "revert PR merged and synced", budgetConsumedFraction: 0.0164 } }));
    expect(closed).toMatchObject({ ok: true, statusAfter: "RESOLVED" });

    // Event sourcing: the state is the fold of the stream; nothing was written except through the handler.
    const events = bus.events(INC);
    expect(fold(INC, events)).toEqual(bus.state(INC));
    expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
  });

  it("the safety chain gates execute_auto: held actions are refused with APPROVAL_REQUIRED and nothing changes", async () => {
    const bus = newBus();
    await toPlanning(bus);
    const before = bus.events(INC).length;
    const r = await bus.dispatch(cmd({ kind: "execute_auto", actor: agentActor, payload: { actionId: revert.id } }));
    expect(r).toMatchObject({ ok: false, statusAfter: "PLANNING", refusal: { code: "APPROVAL_REQUIRED", by: "safety" } });
    expect(r.refusal!.guard).toBe("human_recency");
    expect(bus.events(INC)).toHaveLength(before);
  });

  it("the kill switch: execute_auto is refused by the autonomy guard and the refusal is recorded", async () => {
    let kill = false;
    const bus = newBus({ killSwitch: () => kill });
    await toPlanning(bus);
    kill = true;
    const r = await bus.dispatch(cmd({ kind: "execute_auto", actor: agentActor, payload: { actionId: revert.id }, idempotencyKey: "exec-1" }));
    expect(r).toMatchObject({ ok: false, refusal: { code: "GUARD_REFUSED", by: "safety", guard: "autonomy" } });
    const refused = bus.events(INC).find((e) => e.type === "action_refused");
    expect(refused?.payload).toMatchObject({ actionId: revert.id, code: "GUARD_REFUSED", blockedBy: "autonomy", idempotencyKey: "exec-1" });
  });

  it("the approval guard refuses a grant from the wrong role or a non-human, naming the role", async () => {
    const bus = newBus();
    await toPlanning(bus);
    await bus.dispatch(cmd({ kind: "request_approval", actor: agentActor, payload: { actionId: revert.id, approverRole: "platform-engineer", reason: "held" } }));
    const wrongRole = await bus.dispatch(cmd({ kind: "approve", actor: human, payload: { actionId: revert.id } }));
    expect(wrongRole).toMatchObject({ ok: false, statusAfter: "AWAITING_APPROVAL", refusal: { code: "ROLE_REQUIRED", by: "safety", guard: "approval" } });
    expect(wrongRole.refusal!.message).toMatch(/platform-engineer/);
    const byAgent = await bus.dispatch(cmd({ kind: "approve", actor: agentActor, payload: { actionId: revert.id } }));
    expect(byAgent.refusal?.code).toBe("ROLE_REQUIRED");
    expect(bus.state(INC)!.status).toBe("AWAITING_APPROVAL");
  });

  it("an unknown action is refused before the State machine sees it", async () => {
    const bus = newBus();
    await toPlanning(bus);
    const r = await bus.dispatch(cmd({ kind: "request_approval", actor: agentActor, payload: { actionId: "ACT-999", approverRole: "sre-on-call", reason: "x" } }));
    expect(r.refusal).toMatchObject({ code: "ACTION_NOT_FOUND", by: "validation" });
  });

  it("invalid transitions and human-only commands are refused by the lifecycle; a refused closure is recorded", async () => {
    const bus = newBus();
    const early = await bus.dispatch(cmd({ kind: "close", actor: human, payload: { recovery: "x", budgetConsumedFraction: 0 } }));
    expect(early).toMatchObject({ ok: false, statusAfter: "DETECTED", refusal: { code: "INVALID_TRANSITION", by: "lifecycle" } });
    expect(bus.events(INC).some((e) => e.type === "transition_refused")).toBe(true);
    await toPlanning(bus);
    const confirm = await bus.dispatch(cmd({ kind: "confirm_attribution", actor: agentActor, payload: {} }));
    expect(confirm.refusal).toMatchObject({ code: "HUMAN_REQUIRED", by: "lifecycle" });
  });

  it("idempotency: the same key and command is answered once; the same key with other arguments is refused", async () => {
    const bus = newBus();
    await toPlanning(bus);
    const c = cmd({ kind: "request_approval", actor: agentActor, payload: { actionId: revert.id, approverRole: "platform-engineer", reason: "held" }, idempotencyKey: "req-1" });
    const first = await bus.dispatch(c);
    const n = bus.events(INC).length;
    const again = await bus.dispatch(c);
    expect(again).toMatchObject({ ok: true, replayed: true, events: [], command: "request_approval" });
    expect(bus.events(INC)).toHaveLength(n);
    expect(again.gate).toEqual(first.gate);
    const other = await bus.dispatch({ ...c, payload: { ...c.payload, reason: "different" } } as IncidentCommand);
    expect(other.refusal).toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED", by: "idempotency" });
    expect(bus.events(INC)).toHaveLength(n);
  });

  it("unknown incidents and mismatched ids are refused", async () => {
    const bus = newBus();
    expect((await bus.dispatch(cmd({ kind: "start_attribution", actor: agentActor, payload: {}, incidentId: "INC-NOPE" }))).refusal?.code).toBe("INCIDENT_NOT_FOUND");
    const state = bus.state(INC)!;
    const r = new IncidentCommandDispatcher().handle(state, cmd({ kind: "start_attribution", actor: agentActor, payload: {}, incidentId: "INC-OTHER" }), { events: eventCtx(A.evaluationMs) });
    expect(r.refusal?.code).toBe("INCIDENT_MISMATCH");
  });

  it("the handler is pure: the same state, command and context give the same result", () => {
    const state = fold(INC, detect(INC, system, eventCtx(A.evaluationMs, "DET"), { summary: "x" }));
    const c = cmd({ kind: "start_attribution", actor: agentActor, payload: {} });
    const a = decideIncidentCommand(state, c, { events: eventCtx(A.evaluationMs, "P") });
    const b = decideIncidentCommand(state, c, { events: eventCtx(A.evaluationMs, "P") });
    expect(a).toEqual(b);
    expect(commandDigest(c)).toBe(commandDigest({ ...c }));
    expect(commandDigest(c)).not.toBe(commandDigest({ ...c, actor: human }));
  });

  it("Observer: a notifier subscribed to the bus hears approval requests; a failing subscriber never undoes a command", async () => {
    const bus = newBus();
    const notifier = new MemoryNotifier();
    const sub = new NotifyingSubscriber(notifier);
    bus.subscribe(sub.onEvents);
    bus.subscribe(() => {
      throw new Error("UI socket closed");
    });
    await toPlanning(bus);
    const r = await bus.dispatch(cmd({ kind: "request_approval", actor: agentActor, payload: { actionId: revert.id, approverRole: "platform-engineer", reason: "held" } }));
    expect(r.ok).toBe(true);
    await sub.idle();
    const msg = notifier.sent.find((m) => m.eventType === "approval_requested");
    expect(msg).toMatchObject({ channel: "approvers", entityId: INC });
    expect(msg!.body).toContain(revert.id);
    const ids = (bus.events(INC) as IncidentEvent[]).filter((e) => e.type === "approval_requested").map((e) => `notify:${e.id}`);
    expect(msg!.dedupeKey).toBe(ids[0]);
    expect(notifier.sent.map((m) => m.eventType)).toEqual(expect.arrayContaining(["cause_attributed", "approval_requested"]));
  });
});
