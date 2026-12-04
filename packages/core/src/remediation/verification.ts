// R6/R12: verification separates "cause removed" from "symptom resolved", and requires the
// indicator to stay at target for a hold period. Also: loop detection, so a failed fix escalates.

import type { ConfigRevision, MetricSample } from "../types";
import { routeNameFor } from "../config";
import { LADDER, actionDigest, type ProposedAction } from "./types";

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
  /** Below this many requests a snapshot proves nothing (low-traffic guard); it also breaks the good run. */
  minRequests?: number;
  /** Snapshot bucket width; inferred from the snapshot spacing when absent (60 s when it cannot be inferred). */
  bucketMs?: number;
  /** How old the newest usable snapshot may be at nowMs (default: one bucket). */
  maxStalenessMs?: number;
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

/** Median spacing between consecutive snapshots: the bucket the evaluator produced them at. */
function inferBucketMs(snaps: IndicatorSnapshot[]): number | undefined {
  const gaps: number[] = [];
  for (let i = 1; i < snaps.length; i++) {
    const g = snaps[i].atMs - snaps[i - 1].atMs;
    if (g > 0) gaps.push(g);
  }
  if (gaps.length === 0) return undefined;
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}

const duration = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);

/**
 * Recovery = the indicator observed at target, continuously, for the hold period, up to now. Missing data is
 * never read as healthy: a snapshot below minRequests BREAKS the good run (no traffic is not success), the hold
 * is measured only up to the latest usable snapshot, and that snapshot must be recent (within one bucket of
 * nowMs, or maxStalenessMs) — otherwise the result is "no data for N min — cannot confirm recovery".
 */
export function verifyRecovery(input: VerifyInput): VerificationResult {
  const allowed = 1 - input.objective;
  const minReq = input.minRequests ?? 1;
  const snaps = [...input.snapshots].sort((a, b) => a.atMs - b.atMs);
  const usableAt = (i: number) => snaps[i].total >= minReq;
  const pct = (x: number) => `${(x * 100).toFixed(3)}%`;
  const bucketMs = input.bucketMs ?? inferBucketMs(snaps) ?? 60_000;
  const maxStalenessMs = input.maxStalenessMs ?? bucketMs;
  const notRecovered = (heldForMs: number, reason: string, next: VerificationResult["next"]): VerificationResult => ({
    causeRemoved: input.causeRemoved,
    symptomResolved: false,
    recovered: false,
    heldForMs,
    reason,
    next,
  });

  let latestIdx = -1;
  for (let i = snaps.length - 1; i >= 0 && latestIdx < 0; i--) if (usableAt(i)) latestIdx = i;
  if (latestIdx < 0) {
    return notRecovered(
      0,
      snaps.length === 0
        ? "No traffic observed since the action — cannot confirm recovery"
        : `No usable traffic since the action (${snaps.length} snapshot(s), all below ${minReq} request(s)) — cannot confirm recovery`,
      "keep_watching",
    );
  }
  const latest = snaps[latestIdx];

  // The trailing run of good, usable snapshots ending at the latest usable one. A snapshot without enough
  // traffic ends the run just like a bad one: the indicator was not observed at target there.
  let runStart: number | null = null;
  for (let i = latestIdx; i >= 0; i--) {
    if (!usableAt(i) || snaps[i].errorRate > allowed) break;
    runStart = snaps[i].atMs;
  }
  // Measured to the latest usable snapshot, never to nowMs: time without data is not time at target.
  const heldForMs = runStart === null ? 0 : Math.max(0, latest.atMs - runStart);
  const atTarget = runStart !== null;

  // Data gap: newer snapshots without enough traffic, or nothing recent at all.
  const silentAfter = snaps.length - 1 - latestIdx;
  const staleMs = input.nowMs - latest.atMs;
  if (silentAfter > 0 || staleMs > maxStalenessMs) {
    const why = silentAfter > 0 ? `${silentAfter} later snapshot(s) below ${minReq} request(s)` : `newest usable snapshot is ${duration(staleMs)} old (bound ${duration(maxStalenessMs)})`;
    return notRecovered(
      heldForMs,
      `No data for ${duration(Math.max(0, staleMs))} — cannot confirm recovery (${why}; last usable error rate ${pct(latest.errorRate)})`,
      "keep_watching",
    );
  }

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

// ---------------------------------------------------------------------------------------------------------
// R12 / scenario M: after a remediation, record "cause removed" and "symptom resolved" SEPARATELY, using
// the indicator (R1/R8 evaluator snapshots) with a hold period. When the cause is gone but the symptom
// persists and retries/saturation sustain the overload (metastable failure), propose a HELD load-shedding
// step for approval — never re-run the same fix in a loop.


export interface CauseRemovalInput {
  /** The attributed change: the object/field and the value it introduced. */
  cause: { objectKind: string; objectName: string; field: string; previousValue: string; currentValue: string };
  revisions: ConfigRevision[];
  metrics: MetricSample[];
  /** When the remediation took effect. */
  appliedAtMs: number;
  /** Metric names whose non-zero value after the fix would mean the mechanism is still active. */
  mechanismSignals: string[];
}

export interface CauseRemoval {
  removed: boolean;
  evidence: string[];
  revertRevisionId: string | null;
}

/** Cause removed = a later revision restored the old value and synced, and the mechanism's own signal went quiet. */
export function assessCauseRemoved(input: CauseRemovalInput): CauseRemoval {
  const c = input.cause;
  const when = (r: ConfigRevision) => r.syncedAtMs ?? r.mergedAtMs ?? r.committedAtMs;
  const sameField = input.revisions.filter((r) => r.objectKind === c.objectKind && r.objectName === c.objectName && r.field === c.field);
  // The cause is the LATEST revision that set the bad value (it may have been re-applied after an earlier
  // revert, from any prior value); only a revision after it can have removed it — an older revert does not count.
  const causeRev = sameField
    .filter((r) => r.currentValue === c.currentValue && r.previousValue !== c.currentValue)
    .sort((a, b) => when(b) - when(a))[0];
  const revert = sameField
    .filter((r) => r.previousValue === c.currentValue && (!causeRev || when(r) > when(causeRev)))
    .sort((a, b) => when(b) - when(a))[0];
  const evidence: string[] = [];
  let removed = false;
  if (revert) {
    const effective = revert.syncedAtMs ?? revert.mergedAtMs ?? revert.committedAtMs;
    removed = effective <= input.appliedAtMs + 60_000;
    evidence.push(`${revert.id}: ${c.objectKind}/${c.objectName} ${c.field} ${revert.previousValue} → ${revert.currentValue}, ${revert.syncedAtMs ? "synced" : "committed"} at ${new Date(effective).toISOString()}`);
    if (revert.currentValue !== c.previousValue) evidence.push(`the restored value ${revert.currentValue} differs from the pre-incident value ${c.previousValue}`);
  } else {
    evidence.push(
      `no revision restores ${c.objectKind}/${c.objectName} ${c.field} from ${c.currentValue}${causeRev ? ` after ${causeRev.id} (${new Date(when(causeRev)).toISOString()})` : ""}`,
    );
  }
  const after = input.metrics.filter((m) => input.mechanismSignals.includes(m.name) && m.windowStartMs >= input.appliedAtMs - 1000);
  const active = after.filter((m) => m.value > 0);
  if (after.length > 0) {
    if (active.length === 0) evidence.push(`${after.map((m) => `${m.name} = 0 (${m.id})`).join(", ")} after the fix: the mechanism is no longer firing`);
    else {
      removed = false;
      evidence.push(`${active.map((m) => `${m.name} = ${m.value} (${m.id})`).join(", ")} after the fix: the mechanism is still active`);
    }
  }
  return { removed, evidence, revertRevisionId: revert?.id ?? null };
}

export interface PostRemediationInput {
  snapshots: IndicatorSnapshot[];
  objective: number;
  holdMs: number;
  nowMs: number;
  appliedAtMs: number;
  causeRemoval: CauseRemoval;
  /** Retry amplification after the fix (from R3 blast radius on post-fix traffic). */
  retry: { attemptsPerFailedRequest: number | null; retryAttempts: number; loadAmplification: number; retryCounterIds?: string[] };
  /** Saturation the upstream reports after the fix (e.g. a full worker queue). */
  saturation: string[];
  upstream: string | null;
  /** The service calling the upstream (the symptom service), used to name the route when retryRoute is unknown. */
  caller?: string | null;
  /** Route naming template from the platform config (EdgeConfig.routeTemplate). */
  routeTemplate?: string;
  /** The route whose retry policy feeds the storm (from platform facts), if known. */
  retryRoute?: string | null;
  /** The plan that was just executed, and the attempt history, for loop detection. */
  executedPlanDigest: string;
  history: RemediationAttempt[];
  minRequests?: number;
  bucketMs?: number;
  maxStalenessMs?: number;
}

export interface PostRemediationVerdict extends VerificationResult {
  metastable: boolean;
  explanation: string[];
  /** A held (approval-required) load-shedding step, when the overload is self-sustaining. */
  heldStep: ProposedAction | null;
  /** Re-running the executed plan is refused as a loop. */
  rerunExecutedPlan: { decision: "proceed" | "escalate"; reason: string };
}

export function verifyAfterRemediation(input: PostRemediationInput): PostRemediationVerdict {
  const after = input.snapshots.filter((s) => s.atMs > input.appliedAtMs);
  const base = verifyRecovery({
    snapshots: after,
    objective: input.objective,
    holdMs: input.holdMs,
    nowMs: input.nowMs,
    causeRemoved: input.causeRemoval.removed,
    minRequests: input.minRequests,
    bucketMs: input.bucketMs,
    maxStalenessMs: input.maxStalenessMs,
  });
  const explanation: string[] = [];
  explanation.push(`Cause removed: ${input.causeRemoval.removed ? "YES" : "NO"} — ${input.causeRemoval.evidence.join("; ")}.`);
  explanation.push(`Symptom resolved: ${base.symptomResolved ? "YES" : "NO"} — ${base.reason}.`);
  const amplified = input.retry.retryAttempts > 0 && (input.retry.attemptsPerFailedRequest ?? 1) > 1;
  const metastable = input.causeRemoval.removed && !base.symptomResolved && (amplified || input.saturation.length > 0);
  // Loop guard: the fix just executed must not be repeated.
  const history = [...input.history];
  if (!history.some((h) => h.planDigest === input.executedPlanDigest)) history.push({ planDigest: input.executedPlanDigest, outcome: base.recovered ? "recovered" : "not_recovered" });
  const rerunExecutedPlan = nextAttempt(history, input.executedPlanDigest);
  let heldStep: ProposedAction | null = null;
  if (metastable) {
    explanation.push(
      `Metastable failure: the trigger is gone but the overload sustains itself — ${amplified ? `${input.retry.retryAttempts.toLocaleString("en-US")} retry attempts, ${input.retry.attemptsPerFailedRequest?.toFixed(1)} attempts per failed request, load ×${input.retry.loadAmplification.toFixed(2)}` : "no retry amplification measured"}${input.saturation.length ? `; ${input.saturation.join("; ")}` : ""}.`,
    );
    const route = input.retryRoute ?? (input.upstream ? routeNameFor(input.caller ?? "caller", input.upstream, input.routeTemplate) : "upstream-route");
    const level = "circuit_break" as const;
    const action: ProposedAction = {
      id: "held-load-shedding",
      level,
      ladderIndex: LADDER.indexOf(level),
      title: `Shed load: stop retries to ${input.upstream ?? "the upstream"} until its queue drains`,
      description: `Set retries.attempts to 0 on VirtualService/${route} (and shed excess at the edge) so ${input.upstream ?? "the upstream"} can drain; restore the retry policy once the indicator holds at target.`,
      target: { kind: "VirtualService", name: route, field: "spec.http[0].retries.attempts" },
      args: { attempts: 0, restoreAfter: "indicator at target for the hold period" },
      idempotency: "idempotent",
      reversible: true,
      reversibility: "Restore the previous retries.attempts value through a Git revert of this change.",
      blastRadius: { scope: "single_route", objects: [`VirtualService/${route}`], services: [input.upstream ?? "upstream"], description: `Only calls on ${route}; failed calls are no longer retried.` },
      channel: "git_pr",
      allowlisted: false,
      rationale: "Cause removed, symptom persists: retries keep the upstream overloaded. Repeating the revert would be a loop; shedding load breaks the feedback cycle. Held for human approval.",
    };
    heldStep = action;
    explanation.push(`Next step HELD for approval: ${action.title} (ladder: ${action.level}, digest ${actionDigest(action)}). Re-running the executed fix: ${rerunExecutedPlan.decision} — ${rerunExecutedPlan.reason}.`);
  }
  return {
    ...base,
    next: metastable ? "hold_load_shedding" : base.next,
    reason: input.causeRemoval.removed && !base.symptomResolved && !base.reason.startsWith("Cause removed") ? `Cause removed, symptom persists: ${base.reason}` : base.reason,
    metastable,
    explanation,
    heldStep,
    rerunExecutedPlan,
  };
}
