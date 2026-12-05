// The incident analysis chain (Pipes and Filters, Section 19 / architecture.md section 4, stages 2 → 5):
//   measure → attribute → blast_radius → severity → plan → gate
// composed from the existing pure functions, unchanged: evaluateSlo / sliFromMetrics, attribute,
// measureBlastRadius, assignSeverity, proposePlan, runSafetyChain. Each stage is named, timed with the injected
// Clock and recorded (StageRecord → one span per stage, R13). The plan stage ends the chain with a recorded reason
// when there is nothing to remediate (no failure, or the attribution was declined: a human reviews instead).

import type { PlatformConfig } from "../config";
import { edgeOf, sloPolicyFor } from "../config";
import { attribute } from "../attribution/attribute";
import type { AttributedCause, AttributionResult } from "../attribution/attribute";
import { factsFromRawContext } from "../attribution/facts";
import type { PlatformFacts } from "../attribution/facts";
import { assignSeverity, type SeverityDecision } from "../impact/severity";
import { measureBlastRadius, type BlastRadius } from "../impact/blastRadius";
import type { AttributionRef } from "../lifecycle/machine";
import type { Clock } from "../ports";
import { proposePlan, type FailureMechanism } from "../remediation/planner";
import { actionDigest, type ProposedAction, type RemediationPlan } from "../remediation/types";
import { runSafetyChain } from "../safety/chain";
import { DEFAULT_GUARDS } from "../safety/guards";
import { safetyPolicyFrom, type ApprovalGrant, type AutonomyLevel, type GateDecision, type GitOpsOwnership, type Guard, type SafetyContext } from "../safety/types";
import { evaluateSlo, type SloEvaluation } from "../slo/evaluate";
import { resolveRules } from "../slo/exclusions";
import { classify } from "../slo/sli";
import { sliFromMetrics, type MetricPathResult } from "../slo/metrics";
import type { ConfigRevision, LogLine, MetricSample, RequestObservation, TraceSpan } from "../types";
import { Pipeline, proceed, stop, type PipelineRun, type Stage, type StageHooks } from "./stage";
import type { CorrelationResult } from "../correlate/correlate";
import { assessPostRemediation, assessRunLatency, correlateRunAlerts, type LatencyFinding, type PostRemediationFinding } from "./advanced";

// ---------- input and per-stage outputs ----------

/** What the analysis half of the chain (measure → severity) reads: one run's rows, its changes, context and config. */
export interface AnalysisInput {
  windowStartMs: number;
  windowEndMs: number;
  evaluationMs: number;
  requests: RequestObservation[];
  metrics: MetricSample[];
  logs: LogLine[];
  spans: TraceSpan[];
  revisions: ConfigRevision[];
  /** Raw run context (pods, gitops, change records, change sources ...), read through factsFromRawContext. */
  context: Record<string, unknown>;
  config: PlatformConfig;
}

/** The whole chain's input: the analysis input plus what the plan and gate stages need. */
export interface IncidentPipelineInput extends AnalysisInput {
  incidentId: string;
  planId: string;
  gate: {
    autonomy: AutonomyLevel;
    killSwitch: boolean;
    /** Defaults to evaluationMs. */
    nowMs?: number;
    approvalFor?: (action: ProposedAction) => ApprovalGrant | null;
    approvalRequestedAtMs?: (action: ProposedAction) => number | undefined;
  };
  /** The value the cluster holds now for the cause's field (planner precondition); omitted = not observed. */
  liveValue?: string | null;
  /** Action id factory; default ACT-001, ACT-002 ... (the console view's ids). */
  newActionId?: () => string;
}

export interface EdgeMeasurement extends SloEvaluation {
  metricPath: MetricPathResult;
  pathsAgree: boolean | null;
}

export interface MeasureOutput {
  facts: PlatformFacts;
  /** The edge-path indicator (config.slo.defaults), as the Health Board computes it. */
  edge: EdgeMeasurement;
  /** Per edge-path service, with that service's own policy. */
  services: { id: string; evaluation: SloEvaluation }[];
  /** Latency SLI beside availability (gray failure, Part II N); null when the run declares no latency SLO. */
  latency?: LatencyFinding | null;
}

export interface AttributeOutput {
  attribution: AttributionResult;
  /** R12 on a fix already applied inside the window (Part II M): cause removed vs symptom resolved; null when none. */
  postRemediation?: PostRemediationFinding | null;
}

export interface BlastOutput {
  /** The run's firing alerts grouped into incidents by the dependency graph (Part II O); null below two alerts. */
  correlation?: CorrelationResult | null;
  blast: BlastRadius;
  /** User-visible error rate before the onset (healthy baseline). */
  baselineErrorRate: number;
  /** Average user-visible requests per 30 s over the window. */
  requestsPer30s: number;
}

export interface SeverityOutput {
  severity: SeverityDecision;
}

export interface PlanOutput {
  mechanism: FailureMechanism;
  failingService: string;
  constrainedService: string | undefined;
  gitops: GitOpsOwnership | null;
  /** The revision behind the cause, when the cause is a revision. */
  causeRevision: ConfigRevision | null;
  plan: RemediationPlan | null;
}

export interface GateOutput {
  gates: { actionId: string; decision: GateDecision }[];
}

export type IncidentPipelineState = IncidentPipelineInput & MeasureOutput & AttributeOutput & BlastOutput & SeverityOutput & PlanOutput & GateOutput;

/** Strategy: which revision an action would touch (the safety chain's human-recency / emergency guards read it). */
export type TargetRevisionStrategy = (action: ProposedAction, s: { revisions: ConfigRevision[]; causeRevision: ConfigRevision | null }) => ConfigRevision | undefined;

/** Console view (server/view.ts): the reverted revision, else the cause's revision. */
export const causeRevisionTarget: TargetRevisionStrategy = (action, s) =>
  action.revertsRevisionId ? s.revisions.find((r) => r.id === action.revertsRevisionId) : (s.causeRevision ?? undefined);

/** Incident API (server/incidents/service.ts targetRevisionFor): the reverted revision, else the latest change to the same object. */
export const sameObjectTarget: TargetRevisionStrategy = (action, s) => {
  if (action.revertsRevisionId) return s.revisions.find((r) => r.id === action.revertsRevisionId);
  if (!action.target) return undefined;
  return s.revisions
    .filter((r) => r.objectKind === action.target!.kind && r.objectName === action.target!.name)
    .sort((x, y) => y.committedAtMs - x.committedAtMs)[0];
};

export interface IncidentPipelineOptions {
  /** Post-process the attribution (e.g. the API adds live telemetry gaps as unknowns). Default: unchanged. */
  afterAttribute?: (attribution: AttributionResult, input: AnalysisInput) => AttributionResult;
  /** Default causeRevisionTarget (the console view). */
  targetRevision?: TargetRevisionStrategy;
  /** The safety chain's guards. Default DEFAULT_GUARDS; the app passes guardsWithRegressionPrediction(), its real gate. */
  guards?: Guard[];
}

// ---------- helpers shared with the web app (identical to server/view.ts and server/incidents/analysis.ts) ----------

export function mechanismOf(att: AttributionResult): FailureMechanism {
  const m = att.mechanism;
  if (!m) return "unknown";
  if (m.segment === "canary") return "canary";
  if (m.segment === "pod") return "pod_crash";
  switch (m.mode) {
    case "pool_overflow":
      return "pool_overflow";
    case "host_ejection":
      return "host_ejection";
    case "deadline_exceeded":
      return "deadline";
    case "upstream_error":
      return "upstream_error";
    case "rate_limited":
      return "rate_limited";
    default:
      return "unknown";
  }
}

export function gitopsOwnershipOf(facts: PlatformFacts): GitOpsOwnership | null {
  return facts.gitops
    ? {
        controller: facts.gitops.controller,
        repository: facts.gitops.repository,
        selfHeal: facts.gitops.selfHeal,
        managedPaths: facts.gitops.managedPaths,
        reconcileIntervalSeconds: facts.gitops.reconcileIntervalSeconds,
        syncWindow: facts.gitops.syncWindow ? { open: false, reason: facts.gitops.syncWindow } : null,
      }
    : null;
}

/**
 * GitOps ownership as the gate reads it: the base ownership plus the controller facts only the R11 silent-regression
 * guard reads (controller family, last reconcile, when a closed sync window opens). The default guards ignore them.
 * Same as the incident API's gate (server/incidents/service.ts gitopsForGate).
 */
export function gateGitOpsOf(gitops: GitOpsOwnership | null, facts: PlatformFacts): SafetyContext["gitops"] {
  if (!gitops) return null;
  const f = facts.gitops;
  const syncWindow = gitops.syncWindow ? { ...gitops.syncWindow, opensAtMs: f?.syncWindowOpensAtMs } : gitops.syncWindow;
  return { ...gitops, syncWindow, kind: f?.kind, lastReconcileAtMs: f?.lastReconcileAtMs } as SafetyContext["gitops"];
}

/** The lifecycle's AttributionRef for an attributed cause (what `attribute` commands carry). */
export function attributionRefOf(cause: AttributedCause): AttributionRef {
  return {
    objectKind: cause.objectKind,
    objectName: cause.objectName,
    field: cause.field,
    previousValue: cause.previousValue,
    currentValue: cause.currentValue,
    changeEvent: cause.changeEvent.kind === "revision" ? cause.changeEvent.commitSha : cause.changeEvent.description,
    revisionId: cause.changeEvent.kind === "revision" ? cause.changeEvent.revisionId : undefined,
  };
}

// ---------- the stages ----------

type In = IncidentPipelineInput;
// measure → severity read only the analysis input, so the run analysis (server/incidents/analysis.ts) runs them
// without an incident, plan id or gate settings; plan and gate need the whole input.
type An = AnalysisInput;

export const measureStage: Stage<An, MeasureOutput> = {
  name: "measure",
  description: "Honest SLI on the edge path: exclusions, burn ladder, budget; metric path cross-check; per-service indicators",
  run(s) {
    const facts = factsFromRawContext(s.context);
    const base = s.config.slo.defaults;
    const edgeEval = evaluateSlo({ rows: s.requests, services: s.config.services, policy: base, ladder: s.config.burnLadder, nowMs: s.evaluationMs, dataStartMs: s.windowStartMs });
    const metricPath = sliFromMetrics(s.metrics, base.exclusions);
    const pathsAgree = metricPath.available ? Math.abs(metricPath.counts.errorRate - edgeEval.measured.errorRate) < 1e-9 : null;
    const directory = new Map(s.config.services.map((x) => [x.id, x]));
    const seen = [...new Set(s.requests.map((r) => r.service))].sort();
    const services = seen
      .filter((id) => directory.get(id)?.edgePath)
      .map((id) => ({
        id,
        evaluation: evaluateSlo({
          rows: s.requests,
          services: s.config.services,
          policy: sloPolicyFor(s.config, id),
          ladder: s.config.burnLadder,
          nowMs: s.evaluationMs,
          dataStartMs: s.windowStartMs,
          service: id,
        }),
      }));
    const edge = { ...edgeEval, metricPath, pathsAgree };
    const latency = assessRunLatency(s, facts)?.finding ?? null;
    return proceed(
      { facts, edge, services, latency },
      `${edge.measured.bad}/${edge.measured.total} user-visible errors (${(edge.measured.errorRate * 100).toFixed(3)}%), decision ${edge.decision}`,
      { "ops.slo.decision": edge.decision, "ops.slo.error_rate": edge.measured.errorRate, "ops.slo.firing_tier": edge.firing?.tier ?? 0, "ops.rows.requests": s.requests.length },
    );
  },
};

export function attributeStage(after?: IncidentPipelineOptions["afterAttribute"]): Stage<An & MeasureOutput, AttributeOutput> {
  return {
    name: "attribute",
    description: "Classify failures by response flag × reporter, rank change candidates by mechanism, name the cause or decline",
    run(s) {
      const raw = attribute({
        requests: s.requests,
        metrics: s.metrics,
        logs: s.logs,
        spans: s.spans,
        revisions: s.revisions,
        facts: s.facts,
        services: s.config.services,
        dependencies: s.config.dependencies,
        safety: s.config.safety,
        evaluationMs: s.evaluationMs,
      });
      const attribution = after ? after(raw, s) : raw;
      const postRemediation = assessPostRemediation(s, s.facts);
      const c = attribution.cause;
      return proceed(
        { attribution, postRemediation },
        c ? `${attribution.kind}: ${c.objectKind}/${c.objectName} ${c.field} ${c.previousValue} → ${c.currentValue}` : `${attribution.kind}: ${attribution.summary}`,
        {
          "ops.attribution.kind": attribution.kind,
          "ops.attribution.status": attribution.status,
          "ops.attribution.candidates": attribution.candidates.length,
          "ops.attribution.ruled_out": attribution.ruledOut.length,
          ...(c ? { "ops.attribution.object": `${c.objectKind}/${c.objectName}`, "ops.attribution.field": c.field } : {}),
        },
      );
    },
  };
}

export const blastRadiusStage: Stage<An & MeasureOutput & AttributeOutput, BlastOutput> = {
  name: "blast_radius",
  description: "User-visible vs internal error rates, retry amplification, affected services and subsets",
  run(s) {
    const policy = sloPolicyFor(s.config);
    const blast = measureBlastRadius({ requests: s.requests, metrics: s.metrics, services: s.config.services, dependencies: s.config.dependencies, policy, facts: s.facts, attribution: s.attribution });
    const directory = new Map(s.config.services.map((x) => [x.id, x]));
    const kept = classify(s.requests, resolveRules(policy.exclusions), { services: directory }).kept;
    const onset = s.attribution.onsetMs ?? s.windowStartMs;
    const before = kept.filter((k) => k.tsMs < onset);
    const baselineErrorRate = before.length ? before.filter((k) => k.outcome === "error").length / before.length : 0;
    const spanMs = Math.max(30_000, s.windowEndMs - s.windowStartMs);
    const requestsPer30s = Math.max(1, Math.round((kept.length / spanMs) * 30_000));
    const correlation = correlateRunAlerts(s, s.facts, s.attribution);
    return proceed(
      { blast, baselineErrorRate, requestsPer30s, correlation },
      `user ${(blast.userVisible.errorRate * 100).toFixed(3)}% vs internal ${(blast.internal.errorRate * 100).toFixed(2)}%; ${blast.affectedServices.length} service(s) affected`,
      { "ops.blast.user_visible.bad": blast.userVisible.bad, "ops.blast.internal.bad": blast.internal.bad, "ops.blast.affected_services": blast.affectedServices.length },
    );
  },
};

export const severityStage: Stage<An & MeasureOutput & AttributeOutput & BlastOutput, SeverityOutput> = {
  name: "severity",
  description: "Severity from the user-visible impact and burn, never from the internal attempt rate",
  run(s) {
    const severity = assignSeverity({ slo: s.edge, blast: s.blast, attribution: s.attribution, latency: s.latency ?? null });
    return proceed({ severity }, `${severity.severity}: ${severity.reason}`, { "ops.severity": severity.severity });
  },
};

export const planStage: Stage<In & MeasureOutput & AttributeOutput & BlastOutput & SeverityOutput, PlanOutput> = {
  name: "plan",
  description: "Recovery ladder, least invasive first; never restart the victim. Ends the chain when there is no cause to act on",
  run(s) {
    const att = s.attribution;
    const mechanism = mechanismOf(att);
    const failingService = att.mechanism?.caller ?? s.services.find((x) => x.evaluation.measured.bad > 0)?.id ?? edgeOf(s.config).service;
    const constrainedService = att.mechanism?.upstream ?? att.externalUpstream ?? undefined;
    const gitops = gitopsOwnershipOf(s.facts);
    const cause = att.cause;
    const causeRevision =
      cause?.changeEvent.kind === "revision" ? (s.revisions.find((r) => r.id === (cause.changeEvent as { revisionId: string }).revisionId) ?? null) : null;
    const base = { mechanism, failingService, constrainedService, gitops, causeRevision };
    if (att.kind !== "attributed" && att.kind !== "external") {
      const reason =
        att.kind === "none"
          ? "no failure observed: nothing to remediate"
          : `attribution declined (${att.missingEvidence.join(", ") || att.summary}): no plan without a cause; a human reviews`;
      return stop({ ...base, plan: null }, reason, { "ops.attribution.kind": att.kind });
    }
    let k = 0;
    const plan = proposePlan({
      incidentId: s.incidentId,
      planId: s.planId,
      mechanism,
      failingService: att.mechanism?.caller ?? edgeOf(s.config).service,
      constrainedService,
      attribution: cause ? attributionRefOf(cause) : null,
      revision: causeRevision,
      liveValue: s.liveValue,
      pod: att.mechanism?.pod ?? undefined,
      canaryRollout: cause?.objectKind === "Rollout" ? cause.objectName : undefined,
      newActionId: s.newActionId ?? (() => `ACT-${String(++k).padStart(3, "0")}`),
    });
    return proceed({ ...base, plan }, `${plan.actions.length} action(s): ${plan.actions.map((a) => a.level).join(" → ")}`, {
      "ops.plan.id": plan.id,
      "ops.plan.actions": plan.actions.length,
      "ops.plan.mechanism": mechanism,
    });
  },
};

export function gateStage(target: TargetRevisionStrategy = causeRevisionTarget, guards: Guard[] = DEFAULT_GUARDS): Stage<In & MeasureOutput & AttributeOutput & BlastOutput & SeverityOutput & PlanOutput, GateOutput> {
  return {
    name: "gate",
    description: "Safety chain (Chain of Responsibility) on every proposed action; the model never runs it",
    run(s) {
      const gates: GateOutput["gates"] = [];
      if (!s.plan) return stop({ gates }, "no plan to gate");
      const policy = safetyPolicyFrom(s.config);
      const changeRecords = s.facts.changeRecords.map((c) => ({ id: c.id, type: c.type, status: c.status, openedBy: c.openedBy }));
      const gitops = gateGitOpsOf(s.gitops, s.facts);
      for (const action of s.plan.actions) {
        gates.push({
          actionId: action.id,
          decision: runSafetyChain({
            action,
            argsDigest: actionDigest(action),
            targetRevision: target(action, s) ?? undefined,
            changeRecords,
            gitops,
            autonomy: s.gate.autonomy,
            killSwitch: s.gate.killSwitch,
            ...(s.gate.approvalFor ? { approval: s.gate.approvalFor(action) } : {}),
            ...(s.gate.approvalRequestedAtMs ? { approvalRequestedAtMs: s.gate.approvalRequestedAtMs(action) } : {}),
            nowMs: s.gate.nowMs ?? s.evaluationMs,
            policy,
          }, guards),
        });
      }
      const count = (o: GateDecision["outcome"]) => gates.filter((g) => g.decision.outcome === o).length;
      return proceed({ gates }, `${count("execute")} execute, ${count("requires_approval")} held for approval, ${count("refused")} refused`, {
        "ops.gate.execute": count("execute"),
        "ops.gate.requires_approval": count("requires_approval"),
        "ops.gate.refused": count("refused"),
        "ops.gate.autonomy": s.gate.autonomy,
        "ops.gate.kill_switch": s.gate.killSwitch,
      });
    },
  };
}

/** The six-stage incident chain. Options swap the attribution post-processor and the target-revision strategy. */
export function incidentPipeline(opts: IncidentPipelineOptions = {}) {
  return Pipeline.start<IncidentPipelineInput>("incident")
    .then(measureStage)
    .then(attributeStage(opts.afterAttribute))
    .then(blastRadiusStage)
    .then(severityStage)
    .then(planStage)
    .then(gateStage(opts.targetRevision ?? causeRevisionTarget, opts.guards));
}

// The same chain in its two halves, for callers that analyse once and act many times: the run analysis
// (server/incidents/analysis.ts) runs measure → severity once per run and config version and caches it; the console
// view (server/view.ts) continues with plan → gate per autonomy / kill-switch setting. Same stages, same order.

/** measure → attribute → blast_radius → severity. */
export function analysisPipeline(opts: Pick<IncidentPipelineOptions, "afterAttribute"> = {}) {
  return Pipeline.start<AnalysisInput>("analyze").then(measureStage).then(attributeStage(opts.afterAttribute)).then(blastRadiusStage).then(severityStage);
}

/** What the analysis half hands to the action half, plus the incident, plan id and gate settings. */
export type AnalyzedIncident = IncidentPipelineInput & MeasureOutput & AttributeOutput & BlastOutput & SeverityOutput;

/** plan → gate, continuing from an analysis. */
export function actionPipeline(opts: Pick<IncidentPipelineOptions, "targetRevision" | "guards"> = {}) {
  return Pipeline.start<AnalyzedIncident>("act").then(planStage).then(gateStage(opts.targetRevision ?? causeRevisionTarget, opts.guards));
}

export interface IncidentAnalysis {
  facts: PlatformFacts;
  edge: EdgeMeasurement;
  services: MeasureOutput["services"];
  attribution: AttributionResult;
  blast: BlastRadius;
  baselineErrorRate: number;
  requestsPer30s: number;
  severity: SeverityDecision;
  mechanism: FailureMechanism;
  failingService: string;
  constrainedService: string | undefined;
  gitops: GitOpsOwnership | null;
  causeRevision: ConfigRevision | null;
  plan: RemediationPlan | null;
  gates: GateOutput["gates"];
  /** Part II findings (N latency SLI, O alert correlation, M post-remediation verification); null when not applicable. */
  latency: LatencyFinding | null;
  correlation: CorrelationResult | null;
  postRemediation: PostRemediationFinding | null;
  run: Omit<PipelineRun<IncidentPipelineState>, "state">;
}

/** Runs the chain and returns its typed result (plan null / gates [] when the plan stage ended the chain). */
export function analyzeIncident(input: IncidentPipelineInput, clock: Clock, hooks: StageHooks = {}, opts: IncidentPipelineOptions = {}): IncidentAnalysis {
  const r = incidentPipeline(opts).run(input, clock, hooks);
  const s = r.state;
  if (!s.edge || !s.attribution || !s.blast || !s.severity || !s.facts || !s.services || !s.mechanism || !s.failingService) {
    // measure → severity never stop; reaching here means a stage was changed to stop early.
    throw new Error(`incident pipeline ended before severity (${r.stoppedAt?.stage ?? "?"}: ${r.stoppedAt?.reason ?? "?"})`);
  }
  const { state: _state, ...run } = r;
  void _state;
  return {
    facts: s.facts,
    edge: s.edge,
    services: s.services,
    attribution: s.attribution,
    blast: s.blast,
    baselineErrorRate: s.baselineErrorRate ?? 0,
    requestsPer30s: s.requestsPer30s ?? 1,
    severity: s.severity,
    mechanism: s.mechanism,
    failingService: s.failingService,
    constrainedService: s.constrainedService,
    gitops: s.gitops ?? null,
    causeRevision: s.causeRevision ?? null,
    plan: s.plan ?? null,
    gates: s.gates ?? [],
    latency: s.latency ?? null,
    correlation: s.correlation ?? null,
    postRemediation: s.postRemediation ?? null,
    run,
  };
}
