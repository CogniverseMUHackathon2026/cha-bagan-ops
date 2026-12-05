// One analysis per (run, config version): indicator, attribution, blast radius, severity and the inputs the
// planner and safety gate need, cached because a run holds 30k request rows. Metrics, logs and traces are read
// through ctx.telemetry's ports (fixture rows by default; Prometheus, Loki and Tempo with TELEMETRY_ADAPTER=live,
// failing over per signal to the Postgres copy and saying so in `telemetry`); changes are searched across the four
// R10 change sources (Git, GitOps, Kubernetes audit, feature flags), each its own adapter (context.ts
// changeSourcesFor, core searchChangeSources). The computation itself is the core's incident chain (Pipes and
// Filters, core pipeline/incident.ts): measure → attribute → blast_radius → severity, the same stages the plan and
// gate continue in view.ts; live telemetry gaps are carried into the attribution (afterAttribute).
// Each stage is a span (R13), recorded from its StageRecord: stage analyze > measure (incl. the reads), attribute,
// blast, severity.

import {
  analysisPipeline,
  edgeOf,
  gitopsOwnershipOf,
  mechanismOf,
  PipelineStageError,
  searchChangeSources,
  type AnalysisInput,
  type AttributionResult,
  type BlastRadius,
  type ChangeSearchResult,
  type ConfigRevision,
  type CorrelationResult,
  type FailureMechanism,
  type LatencyFinding,
  type PostRemediationFinding,
  type GitOpsOwnership,
  type LogLine,
  type MetricSample,
  type PlatformConfig,
  type PlatformFacts,
  type ScenarioRun,
  type SeverityDecision,
  type StageRecord,
  type TraceSpan,
} from "@ops/core";
import type { AttributeValue, Span } from "@opentelemetry/api";
import { changeSourcesFor, type Ctx } from "../context";
import { computeHealth, healthSummary, type HealthView } from "../health";
import { recordStageSpan, setSpanAttrs, stageClock, withStageSpan } from "../telemetry";
import { readRunTelemetry, withTelemetryGaps, type TelemetrySource } from "../telemetry/read";

export interface RunAnalysis {
  run: ScenarioRun;
  configVersion: number;
  config: PlatformConfig;
  health: HealthView;
  indicator: ReturnType<typeof healthSummary>;
  attribution: AttributionResult;
  blast: BlastRadius;
  severity: SeverityDecision;
  facts: PlatformFacts;
  gitops: GitOpsOwnership | null;
  revisions: ConfigRevision[];
  /** What each change source returned, which were unreachable, and duplicates across sources (R10). */
  changeSearch: Omit<ChangeSearchResult, "revisions">;
  metrics: MetricSample[];
  logs: LogLine[];
  spans: TraceSpan[];
  mechanism: FailureMechanism;
  failingService: string;
  constrainedService: string | undefined;
  /** User-visible error rate before the onset (the healthy baseline), when the window has any. */
  baselineErrorRate: number;
  /** Average user-visible requests per 30 s over the window (for simulated post-action snapshots). */
  requestsPer30s: number;
  /** Which telemetry path served metrics/logs/traces, its gaps and evidence links; degraded + label on failover. */
  telemetry: TelemetrySource;
  /** Part II N: the latency SLI beside availability (gray failure); null when the run declares no latency SLO. */
  latency: LatencyFinding | null;
  /** Part II O: the run's firing alerts grouped into incidents by the dependency graph; null below two alerts. */
  correlation: CorrelationResult | null;
  /** Part II M / R12: a fix already applied in the window, cause removed vs symptom resolved; null when none. */
  postRemediation: PostRemediationFinding | null;
}

interface CacheEntry {
  p: Promise<RunAnalysis>;
  /** Fixture analyses never expire (same inputs, same answer); live ones are re-read so an outage or recovery shows. */
  expiresAtMs: number;
}
const g = globalThis as unknown as { __opsAnalysisV4?: Map<string, CacheEntry> };
const MAX_CACHED = 24;
/** Live mode: a healthy read is reused for 60 s, a degraded (failed-over) one for 10 s so recovery shows quickly. */
const LIVE_TTL_MS = 60_000;
const DEGRADED_TTL_MS = 10_000;

/** The planner's failure mechanism for an attribution (the core's mechanismOf, the plan stage's own mapping). */
export const mechanismFor: (att: AttributionResult) => FailureMechanism = mechanismOf;

export function analyzeRun(ctx: Ctx, run: ScenarioRun): Promise<RunAnalysis> {
  g.__opsAnalysisV4 ??= new Map();
  const cache = g.__opsAnalysisV4;
  const live = ctx.telemetry.name === "live";
  return ctx.config.current().then(({ version }) => {
    // The adapter is part of the key: a fixture analysis is never served for a live read, or the reverse.
    const key = `${run.id}@${version}@${ctx.telemetry.name}`;
    const hit = cache.get(key);
    if (hit && hit.expiresAtMs > Date.now()) return hit.p;
    const entry: CacheEntry = { p: undefined as unknown as Promise<RunAnalysis>, expiresAtMs: Number.POSITIVE_INFINITY };
    entry.p = compute(ctx, run).then(
      (a) => {
        if (live) entry.expiresAtMs = Date.now() + (a.telemetry.degraded ? DEGRADED_TTL_MS : LIVE_TTL_MS);
        return a;
      },
      (e) => {
        if (cache.get(key) === entry) cache.delete(key);
        throw e;
      },
    );
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
    return entry.p;
  });
}

function compute(ctx: Ctx, run: ScenarioRun): Promise<RunAnalysis> {
  return withStageSpan("analyze", { "ops.run.id": run.id, "ops.scenario.id": run.scenarioId, "ops.telemetry.adapter": ctx.telemetry.name }, (root) => computeStages(ctx, run, root));
}

/** The analysis half of the core incident chain (plan → gate continue it in view.ts); live gaps join the attribution. */
function analysisChain(source: TelemetrySource) {
  return analysisPipeline({ afterAttribute: (raw) => withTelemetryGaps(raw, source) });
}
type AnalysisState = ReturnType<ReturnType<typeof analysisChain>["run"]>["state"];

/** Span names the dashboards and infra/README.md already use for these stages. */
const SPAN_NAME: Record<string, string> = { blast_radius: "blast" };

/** Reads everything the chain needs, once: requests, the three signals, every change source, config; then health. */
async function readInputs(ctx: Ctx, run: ScenarioRun) {
  const [requests, read, changes, { version, config }] = await Promise.all([
    ctx.observations.requests(run.id),
    readRunTelemetry(ctx, run),
    changeSourcesFor(ctx, run).then((sources) => searchChangeSources(sources, run.id)),
    ctx.config.current(),
  ]);
  const health = await computeHealth(ctx, run, { requests, metrics: read.metrics, telemetry: read.source });
  return { requests, read, changes, version, config, health };
}
type Inputs = Awaited<ReturnType<typeof readInputs>>;

/** The span attributes of each stage: the stage's own output as the console and dashboards read it. */
function stageAttrs(stage: string, run: ScenarioRun, s: Partial<AnalysisState>, inputs?: Inputs): Record<string, AttributeValue | undefined> {
  const base = { "ops.run.id": run.id };
  switch (stage) {
    case "measure": {
      if (!inputs) return base;
      const { read, requests, health, changes, version } = inputs;
      return {
        ...base,
        "ops.telemetry.adapter": read.source.adapter,
        "ops.telemetry.degraded": read.source.degraded,
        "ops.telemetry.label": read.source.label,
        "ops.telemetry.served_by": read.source.signals.map((x) => `${x.signal}:${x.servedBy}:${x.backend}`),
        "ops.telemetry.gaps": read.source.gaps.map((g) => `${g.signal}:${g.kind}`),
        "ops.rows.requests": requests.length,
        "ops.rows.metrics": read.metrics.length,
        "ops.rows.logs": read.logs.length,
        "ops.rows.spans": read.spans.length,
        "ops.rows.revisions": changes.revisions.length,
        "ops.changes.searched": changes.searched.map((x) => `${x.source}:${x.name}:${x.reachable ? x.returned : "unreachable"}`),
        "ops.changes.unreachable": changes.searched.filter((x) => !x.reachable).length,
        "ops.slo.decision": health.edge.decision,
        "ops.slo.error_rate": health.edge.measured.errorRate,
        "ops.slo.firing_tier": health.edge.firing?.tier ?? undefined,
        "ops.config.version": version,
      };
    }
    case "attribute": {
      const a = s.attribution;
      if (!a) return base;
      return {
        ...base,
        "ops.attribution.kind": a.kind,
        "ops.attribution.status": a.status,
        "ops.attribution.object": a.cause ? `${a.cause.objectKind}/${a.cause.objectName}` : undefined,
        "ops.attribution.field": a.cause?.field,
        "ops.attribution.candidates": a.candidates.length,
        "ops.attribution.ruled_out": a.ruledOut.length,
        "ops.attribution.unknowns": a.unknowns.length,
        "ops.attribution.missing_evidence": a.missingEvidence.length,
      };
    }
    case "blast_radius": {
      const b = s.blast;
      if (!b) return base;
      return { ...base, "ops.blast.user_visible.bad": b.userVisible.bad, "ops.blast.internal.bad": b.internal.bad, "ops.blast.affected_services": b.affectedServices.map((x) => x.service), "ops.blast.routes": b.routes.length };
    }
    case "severity": {
      const v = s.severity;
      if (!v) return base;
      return { ...base, "ops.severity": v.severity, "ops.severity.reason": v.reason, "ops.severity.unattributed": v.unattributed };
    }
    default:
      return base;
  }
}

/** One span per StageRecord, under the analyze span; measure's span starts when its reads did. */
function recordSpans(records: StageRecord[], run: ScenarioRun, root: Span, readStartMs: number, s: Partial<AnalysisState>, inputs?: Inputs) {
  for (const r of records) {
    recordStageSpan(r, {
      name: SPAN_NAME[r.stage] ?? r.stage,
      parent: root,
      startMs: r.stage === "measure" ? readStartMs : undefined,
      attrs: stageAttrs(r.stage, run, s, inputs),
    });
  }
}

async function computeStages(ctx: Ctx, run: ScenarioRun, root: Span): Promise<RunAnalysis> {
  // measure, part 1 (I/O): read every signal and every change source once, then the Health Board view.
  const readStartMs = stageClock.now();
  let inputs: Inputs;
  try {
    inputs = await readInputs(ctx, run);
  } catch (e) {
    const endedAtMs = stageClock.now();
    const reason = e instanceof Error ? e.message : String(e);
    const failed: StageRecord = { pipeline: "analyze", stage: "measure", index: 0, status: "error", startedAtMs: readStartMs, endedAtMs, durationMs: endedAtMs - readStartMs, summary: "reading the run's signals failed", reason, attributes: {} };
    recordSpans([failed], run, root, readStartMs, {});
    throw e;
  }
  const { requests, read, changes, version, config, health } = inputs;

  // measure, part 2 → severity: the core chain, pure and synchronous over what was read.
  const input: AnalysisInput = {
    windowStartMs: run.windowStartMs,
    windowEndMs: run.windowEndMs,
    evaluationMs: run.evaluationMs,
    requests,
    metrics: read.metrics,
    logs: read.logs,
    spans: read.spans,
    revisions: changes.revisions,
    context: run.context,
    config,
  };
  let state: AnalysisState;
  try {
    const result = analysisChain(read.source).run(input, stageClock);
    recordSpans(result.stages, run, root, readStartMs, result.state, inputs);
    state = result.state;
  } catch (e) {
    if (e instanceof PipelineStageError) recordSpans(e.records, run, root, readStartMs, {}, inputs);
    throw e;
  }
  const { facts, attribution, blast, severity, baselineErrorRate, requestsPer30s } = state;
  if (!facts || !attribution || !blast || !severity || baselineErrorRate === undefined || requestsPer30s === undefined) {
    throw new Error("analysis chain ended before severity"); // measure → severity never stop
  }
  setSpanAttrs(root, { "ops.attribution.kind": attribution.kind, "ops.telemetry.degraded": read.source.degraded });

  return {
    run,
    configVersion: version,
    config,
    health,
    indicator: healthSummary(health),
    attribution,
    blast,
    severity,
    facts,
    gitops: gitopsOwnershipOf(facts),
    revisions: changes.revisions,
    changeSearch: { searched: changes.searched, duplicates: changes.duplicates },
    metrics: read.metrics,
    logs: read.logs,
    spans: read.spans,
    mechanism: mechanismOf(attribution),
    failingService: attribution.mechanism?.caller ?? health.services.find((s) => s.evaluation.measured.bad > 0)?.id ?? edgeOf(config).service,
    constrainedService: attribution.mechanism?.upstream ?? attribution.externalUpstream ?? undefined,
    baselineErrorRate,
    requestsPer30s,
    telemetry: read.source,
    latency: state.latency ?? null,
    correlation: state.correlation ?? null,
    postRemediation: state.postRemediation ?? null,
  };
}
