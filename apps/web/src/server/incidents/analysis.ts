// One analysis per (run, config version): indicator, attribution, blast radius, severity and the inputs the
// planner and safety gate need. Same approach as server/view.ts, but for a specific run, and cached because
// a run holds 30k request rows. Everything is computed by the pure core from stored observations.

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
import type { Ctx } from "../context";
import { computeHealth, healthSummary, type HealthView } from "../health";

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
}

const g = globalThis as unknown as { __opsAnalysis?: Map<string, Promise<RunAnalysis>> };
const MAX_CACHED = 24;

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
  g.__opsAnalysis ??= new Map();
  const cache = g.__opsAnalysis;
  return ctx.config.current().then(({ version }) => {
    const key = `${run.id}@${version}`;
    let p = cache.get(key);
    if (!p) {
      p = compute(ctx, run).catch((e) => {
        cache.delete(key);
        throw e;
      });
      cache.set(key, p);
      while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
    }
    return p;
  });
}

async function compute(ctx: Ctx, run: ScenarioRun): Promise<RunAnalysis> {
  const [health, requests, metrics, logs, spans, revisions, { version, config }] = await Promise.all([
    computeHealth(ctx, run),
    ctx.observations.requests(run.id),
    ctx.observations.metrics(run.id),
    ctx.observations.queryLogs(run.id),
    ctx.observations.querySpans(run.id),
    ctx.observations.listChanges(run.id),
    ctx.config.current(),
  ]);
  const facts = factsFromRawContext(run.context);
  const policy = sloPolicyFor(config, "payments-api");
  const attribution = attribute({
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
  const blast = measureBlastRadius({ requests, metrics, services: config.services, dependencies: config.dependencies, policy, facts, attribution });
  const severity = assignSeverity({ slo: health.edge, blast, attribution });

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
  };
}
