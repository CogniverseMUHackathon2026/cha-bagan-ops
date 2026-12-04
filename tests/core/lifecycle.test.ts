// Section 9 lifecycle (State pattern): every invalid transition is rejected and changes nothing, human-only
// decisions refuse agents, closure needs a recorded verification, and history is preserved.

import { describe, expect, it } from "vitest";
import {
  afterExecutionFailure,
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

/**
 * Section 9 (plus Part II's approval timeout → ESCALATED), written out independently of the implementation.
 * Section 11 additions: a human may decline a claimed cause / ask for review after attribution
 * (ATTRIBUTED, PLANNING → NEEDS_REVIEW) and may escalate instead of approving (AWAITING_APPROVAL → ESCALATED).
 */
const SPEC: Record<IncidentStatus, IncidentStatus[]> = {
  DETECTED: ["ATTRIBUTING"],
  ATTRIBUTING: ["ATTRIBUTED", "NEEDS_REVIEW"],
  ATTRIBUTED: ["PLANNING", "NEEDS_REVIEW"],
  NEEDS_REVIEW: ["ATTRIBUTING"],
  PLANNING: ["AWAITING_APPROVAL", "EXECUTING", "ESCALATED", "NEEDS_REVIEW"],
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
  { kind: "request_review", reason: "the cause looks wrong", decision: "declined" },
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

/** Humans for human-only decisions (and for escalating a pending approval); the agent for everything else. */
const actorFor = (c: LifecycleCommand, status?: IncidentStatus): Actor =>
  c.kind === "escalate" && status === "AWAITING_APPROVAL" ? human :
  ["reviewer_input", "confirm_attribution", "request_review", "approve", "reject", "close", "resume", "reopen"].includes(c.kind) ? human : agentActor;

describe("lifecycle: invalid transitions are impossible", () => {
  for (const status of STATUSES) {
    const allowed = new Set(allowedCommands(status));
    for (const cmd of COMMANDS) {
      const ok = allowed.has(cmd.kind);
      it(`${status} × ${cmd.kind} → ${ok ? "allowed" : "INVALID_TRANSITION"}`, () => {
        const state = stateAt(status);
        const r = dispatch(state, cmd, actorFor(cmd, status), eventCtx(NOW));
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
        const r = dispatch(state, cmd, actorFor(cmd, status), eventCtx(NOW));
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
        const r = dispatch(state, cmd, actorFor(cmd, status), eventCtx(NOW));
        if (r.ok) expect(fold(ID, [...state.events, ...r.value]).status).not.toBe("RESOLVED");
      }
    }
  });
});

describe("lifecycle: decisions that belong to humans", () => {
  const humanOnly: LifecycleCommand["kind"][] = ["reviewer_input", "confirm_attribution", "request_review", "approve", "reject", "close", "resume", "reopen"];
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
    [{ kind: "escalate", reason: "" }, "AWAITING_APPROVAL"],
    [{ kind: "request_review", reason: "" }, "ATTRIBUTED"],
    [{ kind: "request_review", reason: "   " }, "PLANNING"],
    [{ kind: "reopen", reason: "" }, "RESOLVED"],
  ] as [LifecycleCommand, IncidentStatus][])("%o without a reason → REASON_REQUIRED", (cmd, from) => {
    const r = dispatch(stateAt(from), cmd, actorFor(cmd, from), eventCtx(NOW));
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

describe("lifecycle: return paths the API needs (decline after attribution, escalate a pending approval, re-plan)", () => {
  const ctx = () => eventCtx(NOW);
  /** A real stream: detected → attributed by the engine → (optionally) planned → (optionally) awaiting approval. */
  function streamTo(until: "ATTRIBUTED" | "PLANNING" | "AWAITING_APPROVAL", confirm = false): IncidentEvent[] {
    const c = ctx();
    const events: IncidentEvent[] = detect(ID, system, c, { summary: "payments-api 503s" });
    const step = (cmd: LifecycleCommand, actor: Actor) => {
      const r = dispatch(fold(ID, events), cmd, actor, c);
      if (!r.ok) throw new Error(`${cmd.kind}: ${r.error.message}`);
      events.push(...r.value);
    };
    step({ kind: "start_attribution" }, system);
    step(COMMANDS[1], system);
    if (confirm) step({ kind: "confirm_attribution" }, human);
    if (until === "ATTRIBUTED") return events;
    step({ kind: "plan", planId: "PLAN-004-1", summary: "revert via Git" }, system);
    if (until === "PLANNING") return events;
    step({ kind: "request_approval", actionId: "ACT-1-1", approverRole: "platform-engineer", reason: "human change 8 min ago" }, system);
    return events;
  }

  describe("decline / request review after attribution → NEEDS_REVIEW", () => {
    it.each(["ATTRIBUTED", "PLANNING", "AWAITING_APPROVAL"] as const)("from %s, recorded as a human decision with the reason", (from) => {
      const events = streamTo(from, true);
      const before = fold(ID, events);
      expect(before.status).toBe(from);
      expect(before.decisions.attributionConfirmedBy).toEqual(human);
      const r = dispatch(before, { kind: "request_review", reason: "the canary, not the pool", decision: "declined" }, human, ctx());
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.value.map((e) => e.type)).toEqual(["approval_decided", "status_changed"]);
      expect(r.value[0].payload).toMatchObject({ subject: "attribution", decision: "declined", reason: "the canary, not the pool", from, cause });
      expect(r.value[1].payload).toMatchObject({ from, to: "NEEDS_REVIEW", command: "request_review", reason: "the canary, not the pool" });
      const after = fold(ID, [...events, ...r.value]);
      expect(after.status).toBe("NEEDS_REVIEW");
      expect(after.decisions.reviewRequests).toEqual([{ by: human, atMs: NOW, decision: "declined", reason: "the canary, not the pool", from }]);
      // the earlier confirmation no longer stands; the platform's claim stays as processing history
      expect(after.decisions.attributionConfirmedBy).toBeUndefined();
      expect(after.processing.attribution?.cause).toEqual(cause);
      expect(after.processing.pendingApproval).toBeUndefined();
      if (from === "AWAITING_APPROVAL") expect(r.value[0].payload).toMatchObject({ pendingActionId: "ACT-1-1" });
      // …and the normal review path continues: reviewer input → ATTRIBUTING
      const resumed = dispatch(after, { kind: "reviewer_input", note: "look at the canary route" }, human, ctx());
      expect(resumed.ok && fold(ID, [...after.events, ...resumed.value]).status).toBe("ATTRIBUTING");
    });

    it("request_review defaults to decision review_requested", () => {
      const r = dispatch(fold(ID, streamTo("ATTRIBUTED")), { kind: "request_review", reason: "need a second pair of eyes" }, human, ctx());
      expect(r.ok && r.value[0].payload).toMatchObject({ decision: "review_requested" });
    });

    it("the agent cannot send a claimed cause back to review (HUMAN_REQUIRED), state unchanged", () => {
      for (const who of [agentActor, system]) {
        const s = fold(ID, streamTo("PLANNING"));
        const r = dispatch(s, { kind: "request_review", reason: "unsure" }, who, ctx());
        expect(!r.ok && r.error.code).toBe("HUMAN_REQUIRED");
        expect(!r.ok && r.error.recorded).toEqual([]);
      }
    });

    it.each(["DETECTED", "NEEDS_REVIEW", "EXECUTING", "VERIFYING", "RESOLVED", "ESCALATED"] as const)("refused from %s (INVALID_TRANSITION)", (status) => {
      const r = dispatch(stateAt(status), { kind: "request_review", reason: "x" }, human, ctx());
      expect(!r.ok && r.error.code).toBe("INVALID_TRANSITION");
    });
  });

  describe("escalate from AWAITING_APPROVAL", () => {
    it("a human escalates instead of approving → ESCALATED, pending approval dropped, escalation recorded with its origin", () => {
      const events = streamTo("AWAITING_APPROVAL");
      const r = dispatch(fold(ID, events), { kind: "escalate", reason: "escalated from the console" }, human, ctx());
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.value.map((e) => e.type)).toEqual(["incident_escalated", "status_changed"]);
      expect(r.value[0].payload).toMatchObject({ reason: "escalated from the console", from: "AWAITING_APPROVAL", pendingActionId: "ACT-1-1" });
      const s = fold(ID, [...events, ...r.value]);
      expect(s.status).toBe("ESCALATED");
      expect(s.processing.pendingApproval).toBeUndefined();
      expect(s.escalations).toEqual([{ by: human, atMs: NOW, reason: "escalated from the console", from: "AWAITING_APPROVAL" }]);
      // a human resumes → PLANNING with the escalating reason preserved
      const resumed = dispatch(s, { kind: "resume", note: "taking over" }, human, ctx());
      const s2 = resumed.ok ? fold(ID, [...s.events, ...resumed.value]) : s;
      expect(s2.status).toBe("PLANNING");
      expect(s2.escalations[0].reason).toBe("escalated from the console");
    });

    it("the agent and the platform cannot escalate a pending approval (only approval_timeout can)", () => {
      const s = fold(ID, streamTo("AWAITING_APPROVAL"));
      for (const who of [agentActor, system]) {
        const r = dispatch(s, { kind: "escalate", reason: "give up" }, who, ctx());
        expect(!r.ok && r.error.code).toBe("HUMAN_REQUIRED");
      }
      const timeout = dispatch(s, { kind: "approval_timeout", actionId: "ACT-1-1", waitedMs: 20 * 60_000 }, system, ctx());
      expect(timeout.ok && fold(ID, [...s.events, ...timeout.value]).status).toBe("ESCALATED");
    });

    it("the platform still escalates from PLANNING, EXECUTING and VERIFYING (Section 9)", () => {
      for (const status of ["PLANNING", "EXECUTING", "VERIFYING"] as const) {
        const r = dispatch(stateAt(status), { kind: "escalate", reason: "cannot proceed" }, system, ctx());
        expect(r.ok, status).toBe(true);
      }
    });

    it.each(["DETECTED", "ATTRIBUTING", "ATTRIBUTED", "NEEDS_REVIEW", "RESOLVED", "ESCALATED"] as const)("escalate from %s → INVALID_TRANSITION (not a Section 9 entry point)", (status) => {
      const r = dispatch(stateAt(status), { kind: "escalate", reason: "x" }, human, ctx());
      expect(!r.ok && r.error.code).toBe("INVALID_TRANSITION");
    });
  });

  describe("re-plan from PLANNING is the plan command", () => {
    it("a new plan version replaces the current one, with no status change", () => {
      const events = streamTo("PLANNING");
      const s = fold(ID, events);
      expect(s.processing.planId).toBe("PLAN-004-1");
      const r = dispatch(s, { kind: "plan", planId: "PLAN-004-2", summary: "raise the pool via Git", note: "first plan did not recover" }, system, ctx());
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.value.map((e) => e.type)).toEqual(["plan_proposed"]);
      expect(r.value[0].payload).toMatchObject({ planId: "PLAN-004-2", command: "plan", replan: true, replaces: "PLAN-004-1", note: "first plan did not recover" });
      const after = fold(ID, [...events, ...r.value]);
      expect(after.status).toBe("PLANNING");
      expect(after.processing.planId).toBe("PLAN-004-2");
    });

    it("the first plan from ATTRIBUTED moves to PLANNING and replaces nothing", () => {
      const r = dispatch(fold(ID, streamTo("ATTRIBUTED")), { kind: "plan", planId: "PLAN-004-1", summary: "revert" }, system, ctx());
      expect(r.ok && r.value.map((e) => e.type)).toEqual(["plan_proposed", "status_changed"]);
      expect(r.ok && r.value[0].payload).toMatchObject({ replan: false, replaces: null });
    });

    it("re-proposing the current plan id is refused (a re-plan is a new version)", () => {
      const r = dispatch(fold(ID, streamTo("PLANNING")), { kind: "plan", planId: "PLAN-004-1", summary: "same" }, system, ctx());
      expect(!r.ok && r.error.code).toBe("INVALID_TRANSITION");
    });

    it("a failed verification returns to PLANNING (recorded reason), then re-plans; VERIFYING itself cannot plan", () => {
      const c = ctx();
      const events: IncidentEvent[] = [
        makeEvent(c, ID, "status_changed", system, { from: "EXECUTING", to: "VERIFYING" }),
        makeEvent(c, ID, "plan_proposed", system, { planId: "PLAN-004-1", summary: "revert" }),
      ];
      const atVerifying = fold(ID, events);
      expect(dispatch(atVerifying, { kind: "plan", planId: "PLAN-004-2", summary: "x" }, system, c).ok).toBe(false);
      const back = dispatch(atVerifying, { kind: "not_recovered", reason: "error rate still 14%" }, system, c);
      expect(back.ok).toBe(true);
      if (!back.ok) return;
      const planning = fold(ID, [...events, ...back.value]);
      expect(planning.status).toBe("PLANNING");
      const replan = dispatch(planning, { kind: "plan", planId: "PLAN-004-2", summary: "retry storm: shed load" }, system, c);
      expect(replan.ok && replan.value[0].payload).toMatchObject({ replan: true, replaces: "PLAN-004-1" });
    });
  });
});

describe("a failed execution never strands the incident in EXECUTING (Section 9 + 12)", () => {
  const detail = "DestinationRule/ledger-service trafficPolicy.outlierDetection.consecutive5xxErrors is 2 on the cluster, expected 1; the world changed since the plan";

  it("precondition failed after approval (EXECUTING) → escalate: ESCALATED from EXECUTING, reason recorded", () => {
    const s = stateAt("EXECUTING");
    const out = afterExecutionFailure({ status: "EXECUTING", actionId: "ACT-2-2", kind: "precondition_failed", detail });
    expect(out.nextStatus).toBe("ESCALATED");
    expect(out.command?.kind).toBe("escalate");
    expect(out.command?.reason).toMatch(/Precondition failed for ACT-2-2/);
    expect(out.explanation).toMatch(/left EXECUTING for ESCALATED/);
    const r = dispatch(s, out.command!, system, eventCtx(NOW));
    expect(r.ok).toBe(true);
    const after = fold(ID, [...s.events, ...(r.ok ? r.value : [])]);
    expect(after.status).toBe("ESCALATED");
    expect(after.escalations.at(-1)).toMatchObject({ from: "EXECUTING" });
    expect(after.escalations.at(-1)?.reason).toContain("expected 1");
  });

  it("…then a human resumes (→ PLANNING, escalating reason kept) and can re-plan", () => {
    const s = stateAt("EXECUTING");
    const out = afterExecutionFailure({ status: "EXECUTING", actionId: "ACT-2-2", kind: "precondition_failed", detail });
    const ctx = eventCtx(NOW);
    const esc = dispatch(s, out.command!, system, ctx);
    const escalated = fold(ID, [...s.events, ...(esc.ok ? esc.value : [])]);
    const resume = dispatch(escalated, { kind: "resume", note: "re-plan against the live value" }, human, ctx);
    expect(resume.ok).toBe(true);
    const planning = fold(ID, [...escalated.events, ...(resume.ok ? resume.value : [])]);
    expect(planning.status).toBe("PLANNING");
    expect(planning.escalations).toHaveLength(1);
    expect(dispatch(planning, { kind: "plan", planId: "PLAN-006-3", summary: "re-plan" }, agentActor, ctx).ok).toBe(true);
  });

  it("an adapter failure in EXECUTING escalates too", () => {
    const out = afterExecutionFailure({ status: "EXECUTING", actionId: "ACT-1-1", kind: "execution_failed", detail: "CI failed" });
    expect(out.nextStatus).toBe("ESCALATED");
    expect(out.command?.reason).toMatch(/Remediation ACT-1-1 failed: CI failed/);
  });

  it("from PLANNING (an autonomous action that never moved the incident) nothing changes: re-plan", () => {
    const out = afterExecutionFailure({ status: "PLANNING", actionId: "ACT-1-2", kind: "precondition_failed", detail });
    expect(out.command).toBeNull();
    expect(out.nextStatus).toBe("PLANNING");
    expect(out.explanation).toMatch(/stays PLANNING; re-plan/);
  });

  it("a human can always take over an EXECUTING incident (escalate), the agent cannot resume it", () => {
    const s = stateAt("EXECUTING");
    expect(dispatch(s, { kind: "escalate", reason: "execution stalled" }, human, eventCtx(NOW)).ok).toBe(true);
    const esc = dispatch(s, { kind: "escalate", reason: "execution stalled" }, human, eventCtx(NOW));
    const escalated = fold(ID, [...s.events, ...(esc.ok ? esc.value : [])]);
    const byAgent = dispatch(escalated, { kind: "resume", note: "x" }, agentActor, eventCtx(NOW));
    expect(!byAgent.ok && byAgent.error.code).toBe("HUMAN_REQUIRED");
  });
});
