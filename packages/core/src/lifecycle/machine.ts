// Section 9 lifecycle as a State machine over an append-only event stream (Event Sourcing).
// dispatch() validates a command against the current state and returns the events to append;
// fold() rebuilds the incident from events. Invalid transitions never produce a status change:
// they return INVALID_TRANSITION (and, for closure attempts, a recorded refusal event).

import type { Actor, EventContext, IncidentEvent, IncidentEventType, IncidentStatus, Result } from "./types";

// ---------- what the platform did (processing) vs what humans decided (decision) ----------

export interface AttributionRef {
  objectKind: string;
  objectName: string;
  field: string;
  previousValue: string;
  currentValue: string;
  /** Change event id (commit SHA / change record) that introduced the difference. */
  changeEvent: string;
  revisionId?: string;
}

export interface VerificationRecord {
  causeRemoved: boolean;
  symptomResolved: boolean;
  recovered: boolean;
  heldForMs: number;
  reason: string;
  atMs: number;
}

export interface ClosureRecord {
  closedBy: Actor;
  atMs: number;
  recovery: string;
  budgetConsumedFraction: number;
}

export interface ProcessingState {
  attribution?: { cause: AttributionRef; evidence: string[]; ruledOut: string[]; by: Actor; atMs: number };
  declined?: { reason: string; missing: string[]; atMs: number };
  planId?: string;
  pendingApproval?: { actionId: string; approverRole: string; reason: string; requestedAtMs: number };
  lastExecution?: { actionId: string; before?: unknown; after?: unknown; atMs: number };
  verification?: VerificationRecord;
  failedVerifications: number;
}

export interface DecisionState {
  attributionConfirmedBy?: Actor;
  /** A human declined the attribution or asked for review after it was made (ATTRIBUTED/PLANNING/AWAITING_APPROVAL → NEEDS_REVIEW). */
  reviewRequests: { by: Actor; atMs: number; decision: ReviewDecision; reason: string; from: IncidentStatus }[];
  approvals: { actionId: string; decision: "approved" | "rejected"; by: Actor; atMs: number; note?: string }[];
  corrections: { by: Actor; atMs: number; field: string; before: unknown; after: unknown; note?: string }[];
  closure?: ClosureRecord;
}

export interface IncidentState {
  id: string;
  status: IncidentStatus;
  severity?: string;
  severityReason?: string;
  processing: ProcessingState;
  decisions: DecisionState;
  /** Every closure ever recorded, kept across reopenings. */
  closures: ClosureRecord[];
  reopenings: { by: Actor; atMs: number; reason: string }[];
  escalations: { by: Actor; atMs: number; reason: string; from: IncidentStatus }[];
  events: IncidentEvent[];
}

// ---------- commands ----------

export type ReviewDecision = "declined" | "review_requested";

export type LifecycleCommand =
  | { kind: "start_attribution" }
  | { kind: "attribute"; cause: AttributionRef; evidence: string[]; ruledOut: string[] }
  | { kind: "decline"; reason: string; missing: string[] }
  | { kind: "reviewer_input"; note: string }
  | { kind: "confirm_attribution"; correction?: { field: string; before: unknown; after: unknown; note?: string } }
  /** A human declines the claimed cause, or asks for review, after attribution: back to NEEDS_REVIEW. */
  | { kind: "request_review"; reason: string; decision?: ReviewDecision }
  /** From ATTRIBUTED: the first plan. From PLANNING: a re-plan (a new version, no status change, `replaces` the current one). */
  | { kind: "plan"; planId: string; summary: string; note?: string }
  | { kind: "request_approval"; actionId: string; approverRole: string; reason: string }
  | { kind: "execute_auto"; actionId: string }
  | { kind: "approve"; actionId: string; note?: string }
  | { kind: "reject"; actionId: string; reason: string }
  | { kind: "approval_timeout"; actionId: string; waitedMs: number }
  | { kind: "complete_execution"; actionId: string; before?: unknown; after?: unknown }
  | { kind: "record_verification"; verification: Omit<VerificationRecord, "atMs"> }
  | { kind: "not_recovered"; reason: string }
  | { kind: "close"; recovery: string; budgetConsumedFraction: number }
  | { kind: "escalate"; reason: string; evidence?: string[] }
  | { kind: "resume"; note: string }
  | { kind: "reopen"; reason: string };

export type LifecycleErrorCode =
  | "INVALID_TRANSITION"
  | "HUMAN_REQUIRED"
  | "VERIFICATION_REQUIRED"
  | "REASON_REQUIRED"
  | "EVIDENCE_REQUIRED"
  | "ACTION_MISMATCH";

export interface LifecycleError {
  code: LifecycleErrorCode;
  message: string;
  currentStatus: IncidentStatus;
  command: LifecycleCommand["kind"];
  /** Events to append even though the command failed (a recorded refusal). */
  recorded: IncidentEvent[];
}

/** Which commands may run from which status, and where they lead. The only source of transitions. */
const TRANSITIONS: Partial<Record<LifecycleCommand["kind"], { from: IncidentStatus[]; to?: IncidentStatus }>> = {
  start_attribution: { from: ["DETECTED"], to: "ATTRIBUTING" },
  attribute: { from: ["ATTRIBUTING"], to: "ATTRIBUTED" },
  decline: { from: ["ATTRIBUTING"], to: "NEEDS_REVIEW" },
  reviewer_input: { from: ["NEEDS_REVIEW"], to: "ATTRIBUTING" },
  confirm_attribution: { from: ["ATTRIBUTED", "PLANNING", "AWAITING_APPROVAL"] },
  request_review: { from: ["ATTRIBUTED", "PLANNING", "AWAITING_APPROVAL"], to: "NEEDS_REVIEW" },
  plan: { from: ["ATTRIBUTED", "PLANNING"], to: "PLANNING" },
  request_approval: { from: ["PLANNING"], to: "AWAITING_APPROVAL" },
  execute_auto: { from: ["PLANNING"], to: "EXECUTING" },
  approve: { from: ["AWAITING_APPROVAL"], to: "EXECUTING" },
  reject: { from: ["AWAITING_APPROVAL"], to: "NEEDS_REVIEW" },
  approval_timeout: { from: ["AWAITING_APPROVAL"], to: "ESCALATED" },
  complete_execution: { from: ["EXECUTING"], to: "VERIFYING" },
  record_verification: { from: ["VERIFYING"] },
  not_recovered: { from: ["VERIFYING"], to: "PLANNING" },
  close: { from: ["VERIFYING"], to: "RESOLVED" },
  // AWAITING_APPROVAL → ESCALATED: a human escalates instead of approving (the platform uses approval_timeout).
  escalate: { from: ["PLANNING", "AWAITING_APPROVAL", "EXECUTING", "VERIFYING"], to: "ESCALATED" },
  resume: { from: ["ESCALATED"], to: "PLANNING" },
  reopen: { from: ["RESOLVED"], to: "ATTRIBUTING" },
};

const HUMAN_ONLY = new Set<LifecycleCommand["kind"]>([
  "reviewer_input",
  "confirm_attribution",
  "request_review",
  "approve",
  "reject",
  "close",
  "resume",
  "reopen",
]);

export function allowedCommands(status: IncidentStatus): LifecycleCommand["kind"][] {
  return (Object.keys(TRANSITIONS) as LifecycleCommand["kind"][]).filter((k) => TRANSITIONS[k]!.from.includes(status));
}

export function newIncident(id: string): IncidentState {
  return {
    id,
    status: "DETECTED",
    processing: { failedVerifications: 0 },
    decisions: { approvals: [], corrections: [], reviewRequests: [] },
    closures: [],
    reopenings: [],
    escalations: [],
    events: [],
  };
}

export function detect(
  id: string,
  actor: Actor,
  ctx: EventContext,
  payload: { summary: string; severity?: string; severityReason?: string },
): IncidentEvent[] {
  const events = [mk(ctx, id, "incident_detected", actor, payload)];
  if (payload.severity) {
    events.push(mk(ctx, id, "severity_changed", actor, { to: payload.severity, reason: payload.severityReason ?? "" }));
  }
  return events;
}

/** Validate a command against state and return the events to append. Never mutates state. */
export function dispatch(
  state: IncidentState,
  cmd: LifecycleCommand,
  actor: Actor,
  ctx: EventContext,
): Result<IncidentEvent[], LifecycleError> {
  const fail = (code: LifecycleErrorCode, message: string, recorded: IncidentEvent[] = []) =>
    ({ ok: false, error: { code, message, currentStatus: state.status, command: cmd.kind, recorded } }) as const;

  const rule = TRANSITIONS[cmd.kind]!;
  if (!rule.from.includes(state.status)) {
    const refusal =
      cmd.kind === "close"
        ? [mk(ctx, state.id, "transition_refused", actor, { command: cmd.kind, code: "INVALID_TRANSITION", status: state.status })]
        : [];
    return fail(
      "INVALID_TRANSITION",
      `Cannot ${cmd.kind.replace(/_/g, " ")} while the incident is ${state.status}; allowed now: ${allowedCommands(state.status).join(", ") || "none"}`,
      refusal,
    );
  }
  if (HUMAN_ONLY.has(cmd.kind) && actor.kind !== "human") {
    return fail("HUMAN_REQUIRED", `${cmd.kind.replace(/_/g, " ")} is a human decision; ${actor.kind} "${actor.id}" cannot do it`);
  }
  if (cmd.kind === "escalate" && state.status === "AWAITING_APPROVAL" && actor.kind !== "human") {
    return fail(
      "HUMAN_REQUIRED",
      `Escalating a pending approval is a human decision; ${actor.kind} "${actor.id}" cannot do it (an unanswered request escalates through approval_timeout)`,
    );
  }

  const out: IncidentEvent[] = [];
  const e = (type: IncidentEventType, payload: Record<string, unknown>) => out.push(mk(ctx, state.id, type, actor, payload));
  const move = (reason?: string) => {
    if (rule.to && rule.to !== state.status) e("status_changed", { from: state.status, to: rule.to, command: cmd.kind, ...(reason ? { reason } : {}) });
  };

  switch (cmd.kind) {
    case "start_attribution":
      move();
      break;
    case "attribute":
      if (cmd.evidence.length === 0) return fail("EVIDENCE_REQUIRED", "An attribution must link at least one piece of evidence");
      if (cmd.ruledOut.length === 0) return fail("EVIDENCE_REQUIRED", "An attribution must name at least one ruled-out alternative");
      e("cause_attributed", { cause: cmd.cause, evidence: cmd.evidence, ruledOut: cmd.ruledOut });
      move();
      break;
    case "decline":
      if (!cmd.reason) return fail("REASON_REQUIRED", "Declining to attribute needs a reason");
      e("cause_declined", { reason: cmd.reason, missing: cmd.missing });
      move(cmd.reason);
      break;
    case "reviewer_input":
      e("correction_recorded", { field: "review", before: null, after: cmd.note });
      move(cmd.note);
      break;
    case "confirm_attribution":
      if (cmd.correction) e("correction_recorded", { ...cmd.correction });
      e("approval_decided", { subject: "attribution", decision: "confirmed" });
      break;
    case "request_review": {
      if (!cmd.reason?.trim()) return fail("REASON_REQUIRED", "Declining an attribution or requesting review needs a reason");
      const pending = state.processing.pendingApproval;
      e("approval_decided", {
        subject: "attribution",
        decision: cmd.decision ?? "review_requested",
        reason: cmd.reason,
        from: state.status,
        cause: state.processing.attribution?.cause ?? null,
        ...(pending ? { pendingActionId: pending.actionId } : {}),
      });
      move(cmd.reason);
      break;
    }
    case "plan": {
      const replan = state.status === "PLANNING";
      if (replan && cmd.planId === state.processing.planId) {
        return fail("INVALID_TRANSITION", `Plan ${cmd.planId} is already the current plan; a re-plan needs a new plan version`);
      }
      e("plan_proposed", {
        planId: cmd.planId,
        summary: cmd.summary,
        command: "plan",
        replan,
        replaces: replan ? (state.processing.planId ?? null) : null,
        ...(cmd.note ? { note: cmd.note } : {}),
      });
      move();
      break;
    }
    case "request_approval":
      e("approval_requested", { actionId: cmd.actionId, approverRole: cmd.approverRole, reason: cmd.reason });
      move(cmd.reason);
      break;
    case "execute_auto":
      move("executed within guardrails (L3)");
      break;
    case "approve":
    case "reject": {
      const pending = state.processing.pendingApproval;
      if (!pending || pending.actionId !== cmd.actionId) {
        return fail("ACTION_MISMATCH", `No pending approval for action ${cmd.actionId}`);
      }
      if (cmd.kind === "reject" && !cmd.reason) return fail("REASON_REQUIRED", "A rejection needs a reason");
      e("approval_decided", {
        subject: "action",
        actionId: cmd.actionId,
        decision: cmd.kind === "approve" ? "approved" : "rejected",
        note: cmd.kind === "approve" ? cmd.note : cmd.reason,
      });
      move(cmd.kind === "reject" ? cmd.reason : undefined);
      break;
    }
    case "approval_timeout": {
      const reason = `Approval for ${cmd.actionId} timed out after ${Math.round(cmd.waitedMs / 60000)} min; escalating (never auto-approved)`;
      e("incident_escalated", { reason });
      move(reason);
      break;
    }
    case "complete_execution":
      e("action_executed", { actionId: cmd.actionId, before: cmd.before, after: cmd.after });
      move();
      break;
    case "record_verification":
      if (cmd.verification.recovered) e("recovery_verified", { ...cmd.verification });
      else e("verification_failed", { ...cmd.verification });
      break;
    case "not_recovered":
      if (!cmd.reason) return fail("REASON_REQUIRED", "Returning to planning needs a recorded reason");
      e("verification_failed", { reason: cmd.reason });
      move(cmd.reason);
      break;
    case "close": {
      const v = state.processing.verification;
      if (!v || !v.recovered) {
        const refusal = mk(ctx, state.id, "transition_refused", actor, {
          command: "close",
          code: "VERIFICATION_REQUIRED",
          status: state.status,
          reason: v ? "the last verification did not observe recovery" : "no verification has been recorded",
        });
        return fail(
          "VERIFICATION_REQUIRED",
          v
            ? "Closure refused: the indicator has not recovered (cause removed ≠ symptom resolved)"
            : "Closure refused: record a verified recovery first",
          [refusal],
        );
      }
      e("incident_resolved", { recovery: cmd.recovery, budgetConsumedFraction: cmd.budgetConsumedFraction });
      move();
      break;
    }
    case "escalate": {
      if (!cmd.reason) return fail("REASON_REQUIRED", "An escalation needs a reason");
      const pending = state.status === "AWAITING_APPROVAL" ? state.processing.pendingApproval : undefined;
      e("incident_escalated", { reason: cmd.reason, evidence: cmd.evidence ?? [], from: state.status, ...(pending ? { pendingActionId: pending.actionId } : {}) });
      move(cmd.reason);
      break;
    }
    case "resume":
      move(cmd.note);
      break;
    case "reopen":
      if (!cmd.reason) return fail("REASON_REQUIRED", "Reopening needs a reason");
      e("incident_reopened", { reason: cmd.reason });
      move(cmd.reason);
      break;
  }
  return { ok: true, value: out };
}

/** Rebuild an incident from its event stream. */
export function fold(id: string, events: IncidentEvent[]): IncidentState {
  return events.reduce(apply, newIncident(id));
}

export function apply(s: IncidentState, ev: IncidentEvent): IncidentState {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const p = ev.payload as any;
  const next: IncidentState = {
    ...s,
    processing: { ...s.processing },
    decisions: {
      ...s.decisions,
      approvals: [...s.decisions.approvals],
      corrections: [...s.decisions.corrections],
      reviewRequests: [...(s.decisions.reviewRequests ?? [])],
    },
    events: [...s.events, ev],
  };
  switch (ev.type) {
    case "status_changed":
      next.status = p.to;
      if (p.to === "ESCALATED") next.escalations = [...s.escalations, { by: ev.actor, atMs: ev.ts, reason: p.reason ?? "", from: p.from }];
      if (p.to !== "AWAITING_APPROVAL") next.processing.pendingApproval = undefined;
      break;
    case "severity_changed":
      next.severity = p.to;
      next.severityReason = p.reason;
      break;
    case "cause_attributed":
      next.processing.attribution = { cause: p.cause, evidence: p.evidence, ruledOut: p.ruledOut, by: ev.actor, atMs: ev.ts };
      next.processing.declined = undefined;
      break;
    case "cause_declined":
      next.processing.declined = { reason: p.reason, missing: p.missing ?? [], atMs: ev.ts };
      break;
    case "plan_proposed":
      next.processing.planId = p.planId;
      break;
    case "approval_requested":
      next.processing.pendingApproval = { actionId: p.actionId, approverRole: p.approverRole, reason: p.reason, requestedAtMs: ev.ts };
      break;
    case "approval_decided":
      if (p.subject === "attribution") {
        if (p.decision === "confirmed") next.decisions.attributionConfirmedBy = ev.actor;
        else {
          // Declined / sent back to review: an earlier confirmation no longer stands (it stays in the history).
          next.decisions.attributionConfirmedBy = undefined;
          next.decisions.reviewRequests.push({ by: ev.actor, atMs: ev.ts, decision: p.decision, reason: p.reason ?? "", from: p.from });
        }
      }
      else next.decisions.approvals.push({ actionId: p.actionId, decision: p.decision, by: ev.actor, atMs: ev.ts, note: p.note });
      break;
    case "correction_recorded":
      next.decisions.corrections.push({ by: ev.actor, atMs: ev.ts, field: p.field, before: p.before, after: p.after, note: p.note });
      break;
    case "action_executed":
      next.processing.lastExecution = { actionId: p.actionId, before: p.before, after: p.after, atMs: ev.ts };
      next.processing.verification = undefined;
      break;
    case "recovery_verified":
      next.processing.verification = { ...p, atMs: ev.ts };
      break;
    case "verification_failed":
      // A full verification record (cause/symptom split) is kept so closure can explain its refusal;
      // a bare return-to-planning counts as one failed recovery attempt.
      if (p.causeRemoved !== undefined) next.processing.verification = { ...p, atMs: ev.ts };
      else next.processing.failedVerifications = s.processing.failedVerifications + 1;
      break;
    case "incident_resolved": {
      const closure: ClosureRecord = { closedBy: ev.actor, atMs: ev.ts, recovery: p.recovery, budgetConsumedFraction: p.budgetConsumedFraction };
      next.decisions.closure = closure;
      next.closures = [...s.closures, closure];
      break;
    }
    case "incident_reopened":
      next.reopenings = [...s.reopenings, { by: ev.actor, atMs: ev.ts, reason: p.reason }];
      next.decisions.closure = undefined; // the previous closure stays in `closures`
      next.processing.verification = undefined;
      break;
    default:
      break;
  }
  return next;
}

function mk(ctx: EventContext, entityId: string, type: IncidentEventType, actor: Actor, payload: Record<string, unknown>): IncidentEvent {
  return { id: ctx.newId(), entityId, type, actor, ts: ctx.nowMs, payload };
}

export const makeEvent = mk;
