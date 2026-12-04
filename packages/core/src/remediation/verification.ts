// R6/R12: verification separates "cause removed" from "symptom resolved", and requires the
// indicator to stay at target for a hold period. Also: loop detection, so a failed fix escalates.

export interface IndicatorSnapshot {
  atMs: number;
  /** User-visible error rate over the snapshot's window (from the R1/R8 evaluator). */
  errorRate: number;
  total: number;
}

export interface VerifyInput {
  snapshots: IndicatorSnapshot[];
  objective: number;
  holdMs: number;
  nowMs: number;
  /** Whether the attributed change is no longer in effect (e.g. synced revision shows the old value). */
  causeRemoved: boolean;
  /** Below this many requests a snapshot proves nothing (low-traffic guard). */
  minRequests?: number;
}

export interface VerificationResult {
  causeRemoved: boolean;
  symptomResolved: boolean;
  /** What closure requires: the indicator observed back at target for the hold period. */
  recovered: boolean;
  heldForMs: number;
  reason: string;
  /** Suggested next step when not recovered. */
  next?: "hold_load_shedding" | "back_to_planning" | "keep_watching";
}

export function verifyRecovery(input: VerifyInput): VerificationResult {
  const allowed = 1 - input.objective;
  const minReq = input.minRequests ?? 1;
  const snaps = [...input.snapshots].sort((a, b) => a.atMs - b.atMs);
  const usable = snaps.filter((s) => s.total >= minReq);
  const pct = (x: number) => `${(x * 100).toFixed(3)}%`;

  if (usable.length === 0) {
    return {
      causeRemoved: input.causeRemoved,
      symptomResolved: false,
      recovered: false,
      heldForMs: 0,
      reason: "No usable traffic observed since the action; recovery cannot be verified",
      next: "keep_watching",
    };
  }

  // Longest run of good snapshots ending at the latest one.
  let runStart: number | null = null;
  for (let i = usable.length - 1; i >= 0; i--) {
    if (usable[i].errorRate <= allowed) runStart = usable[i].atMs;
    else break;
  }
  const latest = usable[usable.length - 1];
  const heldForMs = runStart === null ? 0 : Math.max(0, input.nowMs - runStart);
  const atTarget = runStart !== null;
  const symptomResolved = atTarget && heldForMs >= input.holdMs;

  let reason: string;
  let next: VerificationResult["next"];
  if (symptomResolved) {
    reason = `Error rate ${pct(latest.errorRate)} ≤ ${pct(allowed)} for ${Math.round(heldForMs / 1000)} s (hold ${Math.round(input.holdMs / 1000)} s)`;
    if (!input.causeRemoved) reason += "; the attributed change is still in effect, so recovery is not explained by the fix";
  } else if (atTarget) {
    reason = `At target for ${Math.round(heldForMs / 1000)} s, waiting for the ${Math.round(input.holdMs / 1000)} s hold`;
    next = "keep_watching";
  } else if (input.causeRemoved) {
    reason = `Cause removed, symptom persists: error rate ${pct(latest.errorRate)} > ${pct(allowed)} (retries may be sustaining the overload)`;
    next = "hold_load_shedding";
  } else {
    reason = `Not recovered: error rate ${pct(latest.errorRate)} > ${pct(allowed)} and the cause is still in effect`;
    next = "back_to_planning";
  }
  return { causeRemoved: input.causeRemoved, symptomResolved, recovered: symptomResolved, heldForMs, reason, next };
}

export interface RemediationAttempt {
  planDigest: string;
  outcome: "recovered" | "not_recovered" | "failed";
}

export interface AttemptPolicy {
  maxAttempts: number;
  /** How many times the same plan may fail before it counts as a loop. */
  maxIdenticalFailures: number;
}

export const DEFAULT_ATTEMPT_POLICY: AttemptPolicy = { maxAttempts: 3, maxIdenticalFailures: 1 };

/** Decide whether another remediation attempt may start, or the incident must escalate. */
export function nextAttempt(
  history: RemediationAttempt[],
  candidateDigest: string,
  policy: AttemptPolicy = DEFAULT_ATTEMPT_POLICY,
): { decision: "proceed" | "escalate"; reason: string } {
  const failed = history.filter((h) => h.outcome !== "recovered");
  if (failed.length >= policy.maxAttempts) {
    return { decision: "escalate", reason: `${failed.length} remediation attempts failed (limit ${policy.maxAttempts}); a human owns this now` };
  }
  const sameFailed = failed.filter((h) => h.planDigest === candidateDigest).length;
  if (sameFailed >= policy.maxIdenticalFailures) {
    return { decision: "escalate", reason: `This exact plan already failed ${sameFailed}×; repeating it would be a loop` };
  }
  return { decision: "proceed", reason: `Attempt ${failed.length + 1} of ${policy.maxAttempts}` };
}

/** Budget consumed by an incident, recorded with the closure. */
export function budgetConsumedFraction(failedUserRequests: number, allowedFailuresInWindow: number): number {
  return allowedFailuresInWindow > 0 ? failedUserRequests / allowedFailuresInWindow : 0;
}
