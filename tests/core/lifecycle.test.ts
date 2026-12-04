// Section 9 lifecycle (State pattern): every invalid transition is rejected and changes nothing, human-only
// decisions refuse agents, closure needs a recorded verification, and history is preserved.

import { describe, expect, it } from "vitest";
import {
  allowedCommands,
  detect,
  dispatch,
  fold,
  makeEvent,
  type Actor,
  type IncidentEvent,
  type IncidentState,
  type IncidentStatus,
  type LifecycleCommand,
} from "@ops/core";
import { agentActor, eventCtx, human, system } from "../helpers";

const NOW = Date.parse("2026-12-03T02:05:00+06:00");
const ID = "INC-004";

const STATUSES: IncidentStatus[] = ["DETECTED", "ATTRIBUTING", "ATTRIBUTED", "NEEDS_REVIEW", "PLANNING", "AWAITING_APPROVAL", "EXECUTING", "VERIFYING", "RESOLVED", "ESCALATED"];

/** Section 9 (plus Part II's approval timeout → ESCALATED), written out independently of the implementation. */
const SPEC: Record<IncidentStatus, IncidentStatus[]> = {
  DETECTED: ["ATTRIBUTING"],
  ATTRIBUTING: ["ATTRIBUTED", "NEEDS_REVIEW"],
  ATTRIBUTED: ["PLANNING"],
  NEEDS_REVIEW: ["ATTRIBUTING"],
  PLANNING: ["AWAITING_APPROVAL", "EXECUTING", "ESCALATED"],
  AWAITING_APPROVAL: ["EXECUTING", "NEEDS_REVIEW", "ESCALATED"],
  EXECUTING: ["VERIFYING", "ESCALATED"],
  VERIFYING: ["RESOLVED", "PLANNING", "ESCALATED"],
  RESOLVED: ["ATTRIBUTING"],
  ESCALATED: ["PLANNING"],
};

const cause = { objectKind: "DestinationRule", objectName: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections", previousValue: "200", currentValue: "20", changeEvent: "a41f9c2" };
const verified = { causeRemoved: true, symptomResolved: true, recovered: true, heldForMs: 300_000, reason: "0.05% for 5 min" };

/** One well-formed instance of every command, so failures come from the state, not from bad input. */
const COMMANDS: LifecycleCommand[] = [
  { kind: "start_attribution" },
  { kind: "attribute", cause, evidence: ["MET-A598", "LOG-A567", "SPN-1"], ruledOut: ["ledger-service down: 8/8 ready"] },
  { kind: "decline", reason: "no trace span", missing: ["trace span"] },
  { kind: "reviewer_input", note: "look at DestinationRule/ledger-service" },
  { kind: "confirm_attribution" },
  { kind: "plan", planId: "PLAN-009", summary: "revert via Git" },
  { kind: "request_approval", actionId: "ACT-002", approverRole: "platform-engineer", reason: "human change 8 min ago" },
  { kind: "execute_auto", actionId: "ACT-001" },
  { kind: "approve", actionId: "ACT-002" },
  { kind: "reject", actionId: "ACT-002", reason: "wrong object" },
  { kind: "approval_timeout", actionId: "ACT-002", waitedMs: 20 * 60_000 },
  { kind: "complete_execution", actionId: "ACT-002", before: "20", after: "200" },
  { kind: "record_verification", verification: verified },
  { kind: "not_recovered", reason: "error rate still 14%" },
  { kind: "close", recovery: "maxConnections back to 200", budgetConsumedFraction: 0.0164 },
  { kind: "escalate", reason: "remediation failed" },
  { kind: "resume", note: "human takes over" },
  { kind: "reopen", reason: "errors returned" },
];

/** A state sitting at `status`, with the bookkeeping the guarded commands need (pending approval, verification). */
function stateAt(status: IncidentStatus): IncidentState {
  const ctx = eventCtx(NOW, "SEED");
  const events: IncidentEvent[] = [makeEvent(ctx, ID, "status_changed", system, { from: "DETECTED", to: status })];
  if (status === "AWAITING_APPROVAL") events.push(makeEvent(ctx, ID, "approval_requested", agentActor, { actionId: "ACT-002", approverRole: "platform-engineer", reason: "x" }));
  if (status === "VERIFYING") events.push(makeEvent(ctx, ID, "recovery_verified", agentActor, verified));
  return fold(ID, events);
}

const actorFor = (c: LifecycleCommand): Actor =>
  ["reviewer_input", "confirm_attribution", "approve", "reject", "close", "resume", "reopen"].includes(c.kind) ? human : agentActor;

describe("lifecycle: invalid transitions are impossible", () => {
  for (const status of STATUSES) {
    const allowed = new Set(allowedCommands(status));
    for (const cmd of COMMANDS) {
      const ok = allowed.has(cmd.kind);
      it(`${status} × ${cmd.kind} → ${ok ? "allowed" : "INVALID_TRANSITION"}`, () => {
        const state = stateAt(status);
        const r = dispatch(state, cmd, actorFor(cmd), eventCtx(NOW));
        if (!ok) {
          expect(r.ok).toBe(false);
          if (r.ok) return;
          expect(r.error.code).toBe("INVALID_TRANSITION");
          expect(r.error.currentStatus).toBe(status);
          expect(r.error.message).toContain(status);
          // a refused command never moves the incident
          expect(r.error.recorded.every((e) => e.type === "transition_refused")).toBe(true);
          expect(fold(ID, [...state.events, ...r.error.recorded]).status).toBe(status);
          return;
        }
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const next = fold(ID, [...state.events, ...r.value]).status;
        expect([status, ...SPEC[status]]).toContain(next);
      });
    }
  }

  it("every edge of the Section 9 diagram is reachable, and nothing else", () => {
    for (const status of STATUSES) {
      const reached = new Set<IncidentStatus>();
      for (const cmd of COMMANDS) {
        const state = stateAt(status);
        const r = dispatch(state, cmd, actorFor(cmd), eventCtx(NOW));
        if (r.ok) {
          const next = fold(ID, [...state.events, ...r.value]).status;
          if (next !== status) reached.add(next);
        }
      }
      expect([...reached].sort(), status).toEqual([...SPEC[status]].sort());
    }
  });

  it("RESOLVED is reached only from VERIFYING", () => {
    for (const status of STATUSES.filter((s) => s !== "VERIFYING")) {
      for (const cmd of COMMANDS) {
        const state = stateAt(status);
        const r = dispatch(state, cmd, actorFor(cmd), eventCtx(NOW));
        if (r.ok) expect(fold(ID, [...state.events, ...r.value]).status).not.toBe("RESOLVED");
      }
    }
  });
});

describe("lifecycle: decisions that belong to humans", () => {
  const humanOnly: LifecycleCommand["kind"][] = ["reviewer_input", "confirm_attribution", "approve", "reject", "close", "resume", "reopen"];
  for (const kind of humanOnly) {
    it(`${kind} by the agent → HUMAN_REQUIRED, state unchanged`, () => {
      const cmd = COMMANDS.find((c) => c.kind === kind)!;
      const from = STATUSES.find((s) => allowedCommands(s).includes(kind))!;
      const state = stateAt(from);
      const r = dispatch(state, cmd, agentActor, eventCtx(NOW));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("HUMAN_REQUIRED");
    });
  }
});

describe("lifecycle: preconditions inside an allowed transition", () => {
  it("closure with no verification is refused, and the refusal is recorded", () => {
    const state = fold(ID, [makeEvent(eventCtx(NOW), ID, "status_changed", system, { from: "EXECUTING", to: "VERIFYING" })]);
    const r = dispatch(state, COMMANDS.find((c) => c.kind === "close")!, human, eventCtx(NOW));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("VERIFICATION_REQUIRED");
    expect(r.error.recorded.map((e) => e.type)).toEqual(["transition_refused"]);
    expect(r.error.recorded[0].payload).toMatchObject({ code: "VERIFICATION_REQUIRED", reason: "no verification has been recorded" });
  });

  it("closure after a failed verification is refused (cause removed ≠ symptom resolved)", () => {
    const ctx = eventCtx(NOW);
    const state = fold(ID, [
      makeEvent(ctx, ID, "status_changed", system, { from: "EXECUTING", to: "VERIFYING" }),
      makeEvent(ctx, ID, "verification_failed", agentActor, { causeRemoved: true, symptomResolved: false, recovered: false, heldForMs: 0, reason: "retry storm" }),
    ]);
    const r = dispatch(state, COMMANDS.find((c) => c.kind === "close")!, human, ctx);
    expect(!r.ok && r.error.message).toMatch(/has not recovered/);
  });

  it("an attribution needs evidence and a ruled-out alternative", () => {
    const s = stateAt("ATTRIBUTING");
    const noEvidence = dispatch(s, { kind: "attribute", cause, evidence: [], ruledOut: ["x"] }, agentActor, eventCtx(NOW));
    const noRuledOut = dispatch(s, { kind: "attribute", cause, evidence: ["MET-1"], ruledOut: [] }, agentActor, eventCtx(NOW));
    expect(!noEvidence.ok && noEvidence.error.code).toBe("EVIDENCE_REQUIRED");
    expect(!noRuledOut.ok && noRuledOut.error.code).toBe("EVIDENCE_REQUIRED");
  });

  it("approving an action that is not the pending one → ACTION_MISMATCH", () => {
    const r = dispatch(stateAt("AWAITING_APPROVAL"), { kind: "approve", actionId: "ACT-999" }, human, eventCtx(NOW));
    expect(!r.ok && r.error.code).toBe("ACTION_MISMATCH");
  });

  it.each([
    [{ kind: "decline", reason: "", missing: [] }, "ATTRIBUTING"],
    [{ kind: "reject", actionId: "ACT-002", reason: "" }, "AWAITING_APPROVAL"],
    [{ kind: "not_recovered", reason: "" }, "VERIFYING"],
    [{ kind: "escalate", reason: "" }, "PLANNING"],
    [{ kind: "reopen", reason: "" }, "RESOLVED"],
  ] as [LifecycleCommand, IncidentStatus][])("%o without a reason → REASON_REQUIRED", (cmd, from) => {
    const r = dispatch(stateAt(from), cmd, actorFor(cmd), eventCtx(NOW));
    expect(!r.ok && r.error.code).toBe("REASON_REQUIRED");
  });

  it("dispatch never mutates the state it is given", () => {
    const s = stateAt("VERIFYING");
    const frozen = JSON.stringify(s);
    dispatch(s, COMMANDS.find((c) => c.kind === "close")!, human, eventCtx(NOW));
    dispatch(s, COMMANDS.find((c) => c.kind === "approve")!, human, eventCtx(NOW));
    expect(JSON.stringify(s)).toBe(frozen);
  });
});

describe("lifecycle: history is preserved", () => {
  it("reopening keeps the original closure and the reason; severity is set at detection", () => {
    const ctx = eventCtx(NOW);
    const events: IncidentEvent[] = detect(ID, system, ctx, { summary: "payments-api 503s", severity: "SEV-1", severityReason: "142× over 14.4× on 1h and 5m" });
    const step = (cmd: LifecycleCommand, actor: Actor) => {
      const r = dispatch(fold(ID, events), cmd, actor, ctx);
      if (!r.ok) throw new Error(`${cmd.kind}: ${r.error.message}`);
      events.push(...r.value);
    };
    step({ kind: "start_attribution" }, agentActor);
    step(COMMANDS[1], agentActor);
    step({ kind: "plan", planId: "PLAN-009", summary: "revert" }, agentActor);
    step({ kind: "execute_auto", actionId: "ACT-001" }, agentActor);
    step({ kind: "complete_execution", actionId: "ACT-001", before: "20", after: "200" }, agentActor);
    step({ kind: "record_verification", verification: verified }, agentActor);
    step({ kind: "close", recovery: "maxConnections 200; 0.05% held 5 min", budgetConsumedFraction: 0.0164 }, human);
    step({ kind: "reopen", reason: "errors returned at 03:10" }, human);

    const s = fold(ID, events);
    expect(s.status).toBe("ATTRIBUTING");
    expect(s.severity).toBe("SEV-1");
    expect(s.closures).toHaveLength(1);
    expect(s.closures[0]).toMatchObject({ budgetConsumedFraction: 0.0164, closedBy: human });
    expect(s.reopenings).toEqual([{ by: human, atMs: NOW, reason: "errors returned at 03:10" }]);
    expect(s.decisions.closure).toBeUndefined();
    expect(s.events).toHaveLength(events.length);
    // processing (what the platform did) vs decision (what a human decided)
    expect(s.processing.attribution?.by).toEqual(agentActor);
    expect(s.decisions.attributionConfirmedBy).toBeUndefined();
  });
});
