// What happens to the incident when a remediation could not be applied (Section 9 + Section 12).
// An approved action moves the incident to EXECUTING before it runs. If it then fails - its precondition no longer
// holds (the world changed since the plan) or the adapter reports a failure - the incident must not be left in
// EXECUTING: Section 9 lets EXECUTING move only to VERIFYING (on completion) or to ESCALATED ("when the platform
// refuses or cannot proceed"). A human then resumes (ESCALATED → PLANNING, reason preserved) and re-plans.
// From PLANNING (an autonomous action whose execute_auto was not committed yet) nothing moved: the state is kept.

import type { LifecycleCommand } from "../lifecycle/machine";
import type { IncidentStatus } from "../lifecycle/types";

export type ExecutionFailureKind = "precondition_failed" | "execution_failed";

export interface ExecutionFailureInput {
  /** The incident status when the failure was observed. */
  status: IncidentStatus;
  actionId: string;
  kind: ExecutionFailureKind;
  /** What failed, in the adapter's or precondition's own words. */
  detail: string;
}

export interface ExecutionFailureOutcome {
  /** The lifecycle command to dispatch (by the platform), or null when the incident keeps its status. */
  command: Extract<LifecycleCommand, { kind: "escalate" }> | null;
  /** The status the incident ends in. */
  nextStatus: IncidentStatus;
  /** One sentence the caller can act on. */
  explanation: string;
}

export function afterExecutionFailure(input: ExecutionFailureInput): ExecutionFailureOutcome {
  const what =
    input.kind === "precondition_failed"
      ? `Precondition failed for ${input.actionId}: ${input.detail}`
      : `Remediation ${input.actionId} failed: ${input.detail}`;
  if (input.status === "EXECUTING") {
    return {
      command: {
        kind: "escalate",
        reason: `${what}. ${input.kind === "precondition_failed" ? "Nothing was applied; the plan is stale" : "The change did not complete"} and automatic handling stopped.`,
      },
      nextStatus: "ESCALATED",
      explanation: `${what}. The incident left EXECUTING for ESCALATED (Section 9: the platform cannot proceed); a human resumes it (PATCH status=PLANNING) and re-plans against the current state.`,
    };
  }
  return {
    command: null,
    nextStatus: input.status,
    explanation: `${what}. The incident stays ${input.status}${input.status === "PLANNING" ? "; re-plan against the current state (POST /plans)" : ""}.`,
  };
}
