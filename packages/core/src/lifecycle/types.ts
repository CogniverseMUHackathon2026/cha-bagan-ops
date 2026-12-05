// Section 9 lifecycle: statuses, actors, events and the Result type shared by safety/remediation.

export type IncidentStatus =
  | "DETECTED"
  | "ATTRIBUTING"
  | "ATTRIBUTED"
  | "NEEDS_REVIEW"
  | "PLANNING"
  | "AWAITING_APPROVAL"
  | "EXECUTING"
  | "VERIFYING"
  | "RESOLVED"
  | "ESCALATED";

export type ActorKind = "human" | "agent" | "system";

export interface Actor {
  id: string;
  /** e.g. "sre-on-call", "platform-engineer", "service-owner", "engineering-manager", "agent", "platform" */
  role: string;
  kind: ActorKind;
}

export type IncidentEventType =
  // Section 9 minimum history table
  | "incident_detected"
  | "indicator_computed"
  | "cause_attributed"
  | "cause_declined"
  | "severity_changed"
  | "plan_proposed"
  | "approval_requested"
  | "action_executed"
  | "action_replayed"
  | "action_refused"
  | "recovery_verified"
  | "incident_resolved"
  | "incident_escalated"
  // Part II additions
  | "correction_recorded"
  | "autonomy_changed"
  | "kill_switch"
  // lifecycle bookkeeping
  | "status_changed"
  | "approval_decided"
  | "verification_failed"
  | "incident_reopened"
  | "transition_refused"
  // GitOps remediation (R11 real Git path): an asynchronously started remediation and its sub-aggregate transitions.
  // fold() ignores both; the incident lifecycle still moves only through its commands.
  | "remediation_started"
  | "gitops_remediation";

export interface IncidentEvent<P = Record<string, unknown>> {
  id: string;
  entityId: string;
  type: IncidentEventType;
  actor: Actor;
  ts: number;
  payload: P;
}

export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

/** Pure event factory inputs: ids and time are injected, never read from globals. */
export interface EventContext {
  newId: () => string;
  nowMs: number;
}
