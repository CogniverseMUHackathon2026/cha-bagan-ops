// One analysis per (run, config version): indicator, attribution, blast radius, severity and the inputs the
// planner and safety gate need, cached because a run holds 30k request rows. Everything is computed by the pure
// core. Metrics, logs and traces are read through ctx.telemetry's ports (fixture rows by default; Prometheus,
// Loki and Tempo with TELEMETRY_ADAPTER=live, failing over per signal to the Postgres copy and saying so in
// `telemetry`); live gaps are carried into the attribution's unknowns / missing evidence.
// Each stage is a span (R13): stage analyze > measure, attribute, blast, severity.

import {
  assignSeverity,
  attribute,
  classify,
  factsFromRawContext,
  measureBlastRadius,
  resolveRules,
  sloPolicyFor,
  type AttributionResult,
  type BlastRadius,
  type ConfigRevision,
  type FailureMechanism,
  type GitOpsOwnership,
  type LogLine,
  type MetricSample,
  type PlatformConfig,
  type PlatformFacts,
  type ScenarioRun,
  type SeverityDecision,
  type TraceSpan,
} from "@ops/core";
import type { Span } from "@opentelemetry/api";
import type { Ctx } from "../context";
import { computeHealth, healthSummary, type HealthView } from "../health";
import { setSpanAttrs, withStageSpan, withStageSpanSync } from "../telemetry";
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
}

interface CacheEntry {
  p: Promise<RunAnalysis>;
  /** Fixture analyses never expire (same inputs, same answer); live ones are re-read so an outage or recovery shows. */
  expiresAtMs: number;
}
const g = globalThis as unknown as { __opsAnalysisV2?: Map<string, CacheEntry> };
const MAX_CACHED = 24;
/** Live mode: a healthy read is reused for 60 s, a degraded (failed-over) one for 10 s so recovery shows quickly. */
const LIVE_TTL_MS = 60_000;
const DEGRADED_TTL_MS = 10_000;

export function mechanismFor(att: AttributionResult): FailureMechanism {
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

export function analyzeRun(ctx: Ctx, run: ScenarioRun): Promise<RunAnalysis> {
  g.__opsAnalysisV2 ??= new Map();
  const cache = g.__opsAnalysisV2;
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

async function computeStages(ctx: Ctx, run: ScenarioRun, root: Span): Promise<RunAnalysis> {
  // measure: read every signal once (through ctx.telemetry), then the indicator (SLO, burn, budget).
  const { health, requests, read, revisions, version, config } = await withStageSpan("measure", { "ops.run.id": run.id }, async (span) => {
    const [requests, read, revisions, { version, config }] = await Promise.all([
      ctx.observations.requests(run.id),
      readRunTelemetry(ctx, run),
      ctx.observations.listChanges(run.id),
      ctx.config.current(),
    ]);
    const health = await computeHealth(ctx, run, { requests, metrics: read.metrics, telemetry: read.source });
    setSpanAttrs(span, {
      "ops.telemetry.adapter": read.source.adapter,
      "ops.telemetry.degraded": read.source.degraded,
      "ops.telemetry.label": read.source.label,
      "ops.telemetry.served_by": read.source.signals.map((s) => `${s.signal}:${s.servedBy}:${s.backend}`),
      "ops.telemetry.gaps": read.source.gaps.map((g) => `${g.signal}:${g.kind}`),
      "ops.rows.requests": requests.length,
      "ops.rows.metrics": read.metrics.length,
      "ops.rows.logs": read.logs.length,
      "ops.rows.spans": read.spans.length,
      "ops.slo.decision": health.edge.decision,
      "ops.slo.error_rate": health.edge.measured.errorRate,
      "ops.slo.firing_tier": health.edge.firing?.tier ?? undefined,
      "ops.config.version": version,
    });
    return { health, requests, read, revisions, version, config };
  });
  const { metrics, logs, spans } = read;
  const facts = factsFromRawContext(run.context);
  const policy = sloPolicyFor(config, "payments-api");
  const attribution = await withStageSpan("attribute", { "ops.run.id": run.id }, async (span) => {
    const raw = attribute({
      requests,
      metrics,
      logs,
      spans,
      revisions,
      facts,
      services: config.services,
      dependencies: config.dependencies,
      safety: config.safety,
      evaluationMs: run.evaluationMs,
    });
    const a = withTelemetryGaps(raw, read.source);
    setSpanAttrs(span, {
      "ops.attribution.kind": a.kind,
      "ops.attribution.status": a.status,
      "ops.attribution.object": a.cause ? `${a.cause.objectKind}/${a.cause.objectName}` : undefined,
      "ops.attribution.field": a.cause?.field,
      "ops.attribution.candidates": a.candidates.length,
      "ops.attribution.ruled_out": a.ruledOut.length,
      "ops.attribution.unknowns": a.unknowns.length,
      "ops.attribution.missing_evidence": a.missingEvidence.length,
    });
    return a;
  });
  const blast = withStageSpanSync("blast", { "ops.run.id": run.id }, (span) => {
    const b = measureBlastRadius({ requests, metrics, services: config.services, dependencies: config.dependencies, policy, facts, attribution });
    setSpanAttrs(span, { "ops.blast.user_visible.bad": b.userVisible.bad, "ops.blast.internal.bad": b.internal.bad, "ops.blast.affected_services": b.affectedServices.map((x) => x.service), "ops.blast.routes": b.routes.length });
    return b;
  });
  const severity = withStageSpanSync("severity", { "ops.run.id": run.id }, (span) => {
    const s = assignSeverity({ slo: health.edge, blast, attribution });
    setSpanAttrs(span, { "ops.severity": s.severity, "ops.severity.reason": s.reason, "ops.severity.unattributed": s.unattributed });
    return s;
  });
  setSpanAttrs(root, { "ops.attribution.kind": attribution.kind, "ops.telemetry.degraded": read.source.degraded });

  const directory = new Map(config.services.map((s) => [s.id, s]));
  const kept = classify(requests, resolveRules(policy.exclusions), { services: directory }).kept;
  const onset = attribution.onsetMs ?? run.windowStartMs;
  const before = kept.filter((k) => k.tsMs < onset);
  const baselineErrorRate = before.length ? before.filter((k) => k.outcome === "error").length / before.length : 0;
  const spanMs = Math.max(30_000, run.windowEndMs - run.windowStartMs);
  const requestsPer30s = Math.max(1, Math.round((kept.length / spanMs) * 30_000));

  const gitops: GitOpsOwnership | null = facts.gitops
    ? {
        controller: facts.gitops.controller,
        repository: facts.gitops.repository,
        selfHeal: facts.gitops.selfHeal,
        managedPaths: facts.gitops.managedPaths,
        reconcileIntervalSeconds: facts.gitops.reconcileIntervalSeconds,
        syncWindow: facts.gitops.syncWindow ? { open: false, reason: facts.gitops.syncWindow } : null,
      }
    : null;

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
    gitops,
    revisions,
    metrics,
    logs,
    spans,
    mechanism: mechanismFor(attribution),
    failingService: attribution.mechanism?.caller ?? health.services.find((s) => s.evaluation.measured.bad > 0)?.id ?? "payments-api",
    constrainedService: attribution.mechanism?.upstream ?? attribution.externalUpstream ?? undefined,
    baselineErrorRate,
    requestsPer30s,
    telemetry: read.source,
  };
}
