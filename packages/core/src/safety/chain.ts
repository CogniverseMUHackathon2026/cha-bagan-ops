// Runs the guards in order. A block stops the chain (later guards are recorded as not evaluated);
// holds accumulate and are resolved only by the approval guard. The model never runs this; code does.

import { DEFAULT_GUARDS } from "./guards";
import type { GateDecision, Guard, GuardTrace, SafetyContext } from "./types";

export function runSafetyChain(ctx: SafetyContext, guards: Guard[] = DEFAULT_GUARDS): GateDecision {
  const trace: GuardTrace[] = [];
  let blocked: GuardTrace | undefined;
  guards.forEach((g, i) => {
    if (blocked) {
      trace.push({ guardId: g.id, guardName: g.name, order: i + 1, outcome: "pass", reason: "Not evaluated: an earlier guard refused", facts: { skipped: true } });
      return;
    }
    const v = g.check(ctx, trace);
    const entry: GuardTrace = { ...v, guardId: g.id, guardName: g.name, order: i + 1 };
    trace.push(entry);
    if (v.outcome === "block") blocked = entry;
  });

  const heldBy = trace.filter((t) => t.outcome === "hold").map((t) => t.guardId);
  const approverRole = trace.find((t) => t.approverRole)?.approverRole;

  if (blocked) {
    return {
      outcome: "refused",
      escalate: !!blocked.escalate,
      blockedBy: blocked.guardId,
      heldBy,
      trace,
      summary: `Refused by ${blocked.guardName}: ${blocked.reason}`,
    };
  }
  // A matching human approval answers every hold ("needs a human"); it never overrides a block.
  const approval = trace.find((t) => t.guardId === "approval" && t.outcome === "pass" && t.facts?.approvedBy);
  if (approval && heldBy.length > 0) {
    return {
      outcome: "execute",
      mode: "approved",
      escalate: false,
      heldBy,
      trace,
      summary: `${approval.reason}. Held by ${heldBy.join(", ")}; the approval covers this exact action and arguments.`,
    };
  }
  if (heldBy.length > 0) {
    const reasons = trace.filter((t) => t.outcome === "hold" && t.guardId !== "approval").map((t) => t.reason);
    return {
      outcome: "requires_approval",
      approverRole: approverRole ?? ctx.policy.defaultApproverRole,
      escalate: false,
      heldBy,
      trace,
      summary: `Held for approval by a ${approverRole ?? ctx.policy.defaultApproverRole}. ${reasons.join(" ")}`.trim(),
    };
  }
  const approved = trace.find((t) => t.guardId === "approval" && t.facts?.approvedBy);
  return {
    outcome: "execute",
    mode: approved ? "approved" : "autonomous",
    escalate: false,
    heldBy,
    trace,
    summary: approved
      ? `Cleared: ${approved.reason}`
      : ctx.action.level === "escalate"
        ? "Escalation changes no system: always allowed, at any autonomy level and with the kill switch on"
        : `Cleared every guard at ${ctx.autonomy}: runs within guardrails, then reports`,
  };
}
