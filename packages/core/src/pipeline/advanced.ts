// Part II findings the incident chain carries (Section 21 / R8, R9, R12), composed from the existing pure core
// functions so the API, the console and scripts/check-advanced.ts read the same answer:
//   - latency SLI / gray failure (N): assessGrayFailure, when the run declares a latency SLO;
//   - alert-storm correlation (O): correlateAlerts over the run's ALERTS series and the dependency graph;
//   - post-remediation verification (M): when a revision inside the window restores an earlier revision's value
//     (a fix already applied), assessCauseRemoved + verifyAfterRemediation record "cause removed" and "symptom
//     resolved" separately and, for a self-sustaining overload, a HELD load-shedding step instead of a loop.
// Nothing here is per scenario: each finding is derived from the run's own rows, revisions and context.

import type { PlatformConfig } from "../config";
import { edgeOf, sloPolicyFor } from "../config";
import { attribute, type AttributionResult } from "../attribution/attribute";
import type { PlatformFacts } from "../attribution/facts";
import type { FailureMode } from "../attribution/modes";
import { assessGrayFailure, type GrayFailureAssessment } from "../impact/latency";
import { measureBlastRadius } from "../impact/blastRadius";
import { alertsFromMetrics, attachRootCause, correlateAlerts, serviceGraphFrom, type CorrelationResult } from "../correlate/correlate";
import { assessCauseRemoved, verifyAfterRemediation, type CauseRemoval, type PostRemediationVerdict } from "../remediation/verification";
import { digestOf } from "../remediation/types";
import { indicatorSnapshots } from "../slo/advanced/snapshots";
import type { ConfigRevision, LogLine, MetricSample, RequestObservation, TraceSpan } from "../types";

/** What these assessments read: the analysis input's rows, revisions and config. */
export interface AdvancedInput {
  windowStartMs: number;
  windowEndMs: number;
  evaluationMs: number;
  requests: RequestObservation[];
  metrics: MetricSample[];
  logs: LogLine[];
  spans: TraceSpan[];
  revisions: ConfigRevision[];
  config: PlatformConfig;
}

// ---------- N: latency SLI / gray failure ----------

/** The latency SLI next to availability, compact enough to persist on the incident. */
export interface LatencyFinding {
  thresholdMs: number;
  objective: number;
  classification: GrayFailureAssessment["classification"];
  latencyFires: boolean;
  availabilityFires: boolean;
  /** Share of user-visible requests slower than the threshold. */
  slowRate: number;
  decision: "page" | "ticket" | "none";
  firingTier: number | null;
  burn: { long: number; longMinutes: number; short: number; shortMinutes: number; threshold: number } | null;
  availabilityErrorRate: number;
  routes: GrayFailureAssessment["routes"];
  affectedRoutes: string[];
  unaffectedRoutes: string[];
  slowPods: GrayFailureAssessment["slowPods"];
  explanation: string[];
}

export function latencyFindingOf(g: GrayFailureAssessment, objective: number): LatencyFinding {
  const f = g.latency.firing;
  return {
    thresholdMs: g.thresholdMs,
    objective,
    classification: g.classification,
    latencyFires: g.latencyFires,
    availabilityFires: g.availabilityFires,
    slowRate: g.latency.measured.errorRate,
    decision: g.latency.decision,
    firingTier: f?.tier ?? null,
    burn: f ? { long: f.long.burn, longMinutes: f.long.minutes, short: f.short.burn, shortMinutes: f.short.minutes, threshold: f.threshold } : null,
    availabilityErrorRate: g.availability.measured.errorRate,
    routes: g.routes,
    affectedRoutes: g.affectedRoutes,
    unaffectedRoutes: g.unaffectedRoutes,
    slowPods: g.slowPods,
    explanation: g.explanation,
  };
}

/** The latency SLI on the run's rows, with the run's own latency SLO (null when the run declares none). */
export function assessRunLatency(input: AdvancedInput, facts: PlatformFacts): { assessment: GrayFailureAssessment; finding: LatencyFinding } | null {
  if (!facts.latencySlo) return null;
  const { thresholdMs, objective } = facts.latencySlo;
  const assessment = assessGrayFailure({
    requests: input.requests,
    metrics: input.metrics,
    logs: input.logs,
    spans: input.spans,
    services: input.config.services,
    policy: sloPolicyFor(input.config),
    ladder: input.config.burnLadder,
    nowMs: input.evaluationMs,
    dataStartMs: input.windowStartMs,
    thresholdMs,
    objective,
  });
  return { assessment, finding: latencyFindingOf(assessment, objective) };
}

// ---------- O: alert-storm correlation ----------

/** The run's firing alerts grouped by the dependency graph (null when fewer than two alerts fired). */
export function correlateRunAlerts(input: AdvancedInput, facts: PlatformFacts, attribution: AttributionResult): CorrelationResult | null {
  const alerts = alertsFromMetrics(input.metrics);
  if (alerts.length < 2) return null;
  const upstream = attribution.mechanism?.upstream ?? attribution.externalUpstream ?? null;
  const graph = serviceGraphFrom(input.config.services, input.config.dependencies, facts.extraServices ?? []);
  const corr = correlateAlerts(alerts, graph, { rootHint: upstream });
  const c = attribution.cause;
  return attachRootCause(corr, upstream, c ? `${c.objectKind}/${c.objectName} ${c.field} ${c.previousValue}→${c.currentValue}` : null);
}

// ---------- M: verification after a fix already applied in the window ----------

/** Counters that count a mechanism's own failures: non-zero after the fix means the mechanism still fires. */
const MECHANISM_COUNTERS: Partial<Record<FailureMode, string[]>> = {
  pool_overflow: ["upstream_rq_pending_overflow", "upstream_cx_overflow"],
  host_ejection: ["outlier_detection_ejections_active"],
  deadline_exceeded: ["upstream_rq_timeout"],
  connection_termination: ["upstream_cx_destroy_remote"],
  rate_limited: ["envoy_http_local_rate_limited"],
};

export interface PostRemediationFinding {
  /** The revision that undid an earlier one inside the window, and the one it undid. */
  remediation: {
    revisionId: string;
    revertsRevisionId: string;
    object: string;
    field: string;
    from: string;
    to: string;
    commitSha: string;
    author: string;
    appliedAtMs: number;
  };
  /** The failure before the fix (pre-fix rows only): its mechanism tells which counters must go quiet. */
  beforeFix: { kind: AttributionResult["kind"]; mode: FailureMode | null; summary: string };
  afterFix: { kind: AttributionResult["kind"]; mode: FailureMode | null; summary: string; userVisibleErrorRate: number; retryAttempts: number; attemptsPerFailedRequest: number | null; loadAmplification: number };
  causeRemoval: CauseRemoval;
  verdict: PostRemediationVerdict;
}

const effectiveAt = (r: ConfigRevision) => r.syncedAtMs ?? r.mergedAtMs ?? r.committedAtMs;

/** The latest revision in the window that restores another revision's value on the same object and field. */
export function remediationInWindow(input: Pick<AdvancedInput, "revisions" | "windowStartMs" | "evaluationMs">): { revert: ConfigRevision; original: ConfigRevision } | null {
  const pairs: { revert: ConfigRevision; original: ConfigRevision }[] = [];
  for (const r of input.revisions) {
    const at = effectiveAt(r);
    if (at < input.windowStartMs || at > input.evaluationMs) continue;
    const original = input.revisions
      .filter((o) => o !== r && o.objectKind === r.objectKind && o.objectName === r.objectName && o.field === r.field && o.currentValue === r.previousValue && o.committedAtMs < r.committedAtMs)
      .sort((x, y) => y.committedAtMs - x.committedAtMs)[0];
    if (original) pairs.push({ revert: r, original });
  }
  return pairs.sort((x, y) => effectiveAt(y.revert) - effectiveAt(x.revert))[0] ?? null;
}

const attributeRows = (input: AdvancedInput, facts: PlatformFacts, requests: RequestObservation[]) =>
  attribute({
    requests,
    metrics: input.metrics,
    logs: input.logs,
    spans: input.spans,
    revisions: input.revisions,
    facts,
    services: input.config.services,
    dependencies: input.config.dependencies,
    safety: input.config.safety,
    evaluationMs: input.evaluationMs,
  });

/**
 * R12 on a fix that already landed inside the window: cause removed and symptom resolved, judged separately with
 * the R8 indicator and a hold period; a self-sustaining overload gets a held load-shedding step, and re-running the
 * same fix is refused as a loop. Null when no revision in the window undoes another.
 */
export function assessPostRemediation(input: AdvancedInput, facts: PlatformFacts, opts: { holdMs?: number; bucketMs?: number } = {}): PostRemediationFinding | null {
  const pair = remediationInWindow(input);
  if (!pair) return null;
  const { revert, original } = pair;
  const appliedAtMs = effectiveAt(revert);
  const policy = sloPolicyFor(input.config);
  const preRows = input.requests.filter((r) => r.tsMs < appliedAtMs);
  const postRows = input.requests.filter((r) => r.tsMs >= appliedAtMs);
  const before = attributeRows(input, facts, preRows);
  const after = attributeRows(input, facts, postRows);
  const causeRemoval = assessCauseRemoved({
    cause: { objectKind: original.objectKind, objectName: original.objectName, field: original.field, previousValue: original.previousValue, currentValue: original.currentValue },
    revisions: input.revisions,
    metrics: input.metrics,
    appliedAtMs,
    mechanismSignals: (before.mechanism ? MECHANISM_COUNTERS[before.mechanism.mode] : undefined) ?? [],
  });
  const snapshots = indicatorSnapshots({ rows: input.requests, services: input.config.services, policy, fromMs: input.windowStartMs, toMs: input.windowEndMs, bucketMs: opts.bucketMs ?? 30_000 });
  const postBlast = measureBlastRadius({ requests: postRows, metrics: input.metrics, services: input.config.services, dependencies: input.config.dependencies, policy, facts, attribution: null });
  const edge = edgeOf(input.config);
  const verdict = verifyAfterRemediation({
    snapshots,
    objective: policy.objective,
    holdMs: opts.holdMs ?? 60_000,
    nowMs: input.evaluationMs,
    appliedAtMs,
    causeRemoval,
    retry: {
      attemptsPerFailedRequest: postBlast.amplification.attemptsPerFailedRequest,
      retryAttempts: postBlast.amplification.retryAttempts,
      loadAmplification: postBlast.amplification.loadAmplification,
    },
    saturation: after.externalDependency ? [`${after.externalDependency.resource}: ${after.externalDependency.detail}`] : [],
    upstream: after.mechanism?.upstream ?? after.externalUpstream ?? null,
    caller: after.mechanism?.caller ?? edge.service,
    routeTemplate: edge.routeTemplate,
    retryRoute: facts.retryPolicy?.route ?? null,
    executedPlanDigest: digestOf({ revert: revert.id }),
    history: [],
  });
  return {
    remediation: {
      revisionId: revert.id,
      revertsRevisionId: original.id,
      object: `${revert.objectKind}/${revert.objectName}`,
      field: revert.field,
      from: revert.previousValue,
      to: revert.currentValue,
      commitSha: revert.commitSha,
      author: revert.author,
      appliedAtMs,
    },
    beforeFix: { kind: before.kind, mode: before.mechanism?.mode ?? null, summary: before.summary },
    afterFix: {
      kind: after.kind,
      mode: after.mechanism?.mode ?? null,
      summary: after.summary,
      userVisibleErrorRate: postBlast.userVisible.errorRate,
      retryAttempts: postBlast.amplification.retryAttempts,
      attemptsPerFailedRequest: postBlast.amplification.attemptsPerFailedRequest,
      loadAmplification: postBlast.amplification.loadAmplification,
    },
    causeRemoval,
    verdict,
  };
}
