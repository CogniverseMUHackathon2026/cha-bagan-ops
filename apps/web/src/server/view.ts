// One view model per stored run, for the console UI. Everything here is computed from the run's telemetry +
// the current config through the pure core: nothing is hard-coded per scenario. Indicator, attribution, blast
// radius and severity come from the shared run analysis (incidents/analysis.ts), which reads metrics, logs and
// traces through ctx.telemetry (live backends with TELEMETRY_ADAPTER=live, with failover); `telemetry` says
// which path served them and whether it is degraded. Plan and gate continue the core incident chain from that
// analysis (Pipes and Filters: plan → gate, core pipeline/incident.ts); each stage is a span too (R13).

import {
  actionPipeline,
  causeRevisionTarget,
  classify,
  guardsWithRegressionPrediction,
  PipelineStageError,
  resolveRules,
  sloPolicyFor,
  edgeOf,
  type AnalyzedIncident,
  type AttributionResult,
  type AutonomyLevel,
  type BlastRadius,
  type ConfigRevision,
  type GateDecision,
  type LogLine,
  type MetricSample,
  type RemediationPlan,
  type ScenarioRun,
  type SeverityDecision,
  type StageRecord,
  type TraceSpan,
} from "@ops/core";
import type { Ctx } from "./context";
import type { HealthView } from "./health";
import { analyzeRun } from "./incidents/analysis";
import { playScenario, readFixtureIndex } from "./scenarios";
import { gateDecisionAttrs, recordStageSpan, stageClock } from "./telemetry";
import type { TelemetrySource } from "./telemetry/read";

export interface SeriesPoint {
  t: number;
  rawTotal: number;
  rawBad: number;
  userTotal: number;
  userBad: number;
}

export interface ScenarioTab {
  id: string;
  title: string;
  runId: string | null;
}

export interface RunView {
  scenarios: ScenarioTab[];
  run: ScenarioRun;
  health: HealthView;
  bucketMs: number;
  series: SeriesPoint[];
  attribution: AttributionResult;
  blast: BlastRadius;
  severity: SeverityDecision;
  plan: RemediationPlan | null;
  /** The entry service behind the edge gateway (platform config), the fallback symptom service. */
  entryService: string;
  gates: { actionId: string; decision: GateDecision }[];
  /** The autonomy level the gates were evaluated at (the server's effective setting on the incident page). */
  autonomy: AutonomyLevel;
  /** Whether the gates were evaluated with the kill switch on (the autonomy guard then refuses every action). */
  killSwitch: boolean;
  revisions: ConfigRevision[];
  trace: { traceId: string; spans: TraceSpan[]; orphanIds: string[] } | null;
  evidenceLogs: LogLine[];
  evidenceMetrics: MetricSample[];
  routes: { route: string; total: number; bad: number }[];
  context: Record<string, unknown>;
  /** Which telemetry path served the run (fixture / live / failover) and whether it is degraded, with gaps and evidence links. */
  telemetry: TelemetrySource;
}

const g = globalThis as unknown as { __opsPlaying?: Map<string, Promise<unknown>> };

/** Latest run for a scenario; replays the fixture once when the scenario was never played. */
async function resolveRun(ctx: Ctx, scenarioId: string): Promise<ScenarioRun | null> {
  const runs = await ctx.scenarios.latestPerScenario();
  const hit = runs.find((r) => r.scenarioId === scenarioId);
  if (hit) return hit;
  g.__opsPlaying ??= new Map();
  let p = g.__opsPlaying.get(scenarioId);
  if (!p) {
    p = playScenario(ctx, scenarioId, "console").finally(() => g.__opsPlaying?.delete(scenarioId));
    g.__opsPlaying.set(scenarioId, p);
  }
  const res = (await p) as Awaited<ReturnType<typeof playScenario>>;
  return res.ok ? res.run : null;
}

/**
 * The console's half of the core chain, plan → gate. The gate runs the incident API's guard list (the default chain
 * plus the R11 silent-regression guard) and targets the reverted revision, else the cause's revision.
 */
const planAndGate = actionPipeline({ targetRevision: causeRevisionTarget, guards: guardsWithRegressionPrediction() });

export async function buildRunView(
  ctx: Ctx,
  scenarioId: string,
  autonomy: AutonomyLevel = "L2",
  /** `run`: view this stored run (e.g. an incident's own run) instead of the scenario's latest. */
  opts: { killSwitch?: boolean; run?: ScenarioRun } = {},
): Promise<RunView | null> {
  const killSwitch = opts.killSwitch ?? false;
  const index = readFixtureIndex();
  const run = opts.run ?? (await resolveRun(ctx, scenarioId));
  if (!run) return null;

  const [analysis, requests, runs] = await Promise.all([analyzeRun(ctx, run), ctx.observations.requests(run.id), ctx.scenarios.latestPerScenario()]);
  const { health, metrics, logs, spans, revisions, config, facts, attribution, blast, severity } = analysis;

  const policy = sloPolicyFor(config);
  const directory = new Map(config.services.map((s) => [s.id, s]));

  // 10-second buckets: what a dashboard counts (every attempt) vs what users felt.
  const bucketMs = 10_000;
  const n = Math.max(1, Math.ceil((run.windowEndMs - run.windowStartMs) / bucketMs));
  const series: SeriesPoint[] = Array.from({ length: n }, (_, i) => ({
    t: run.windowStartMs + i * bucketMs,
    rawTotal: 0,
    rawBad: 0,
    userTotal: 0,
    userBad: 0,
  }));
  const slot = (ts: number) => Math.min(n - 1, Math.max(0, Math.floor((ts - run.windowStartMs) / bucketMs)));
  const edgeRows = requests.filter((r) => directory.get(r.service)?.edgePath !== false);
  for (const r of edgeRows) {
    const p = series[slot(r.tsMs)];
    p.rawTotal++;
    if (r.outcome === "error") p.rawBad++;
  }
  const kept = classify(requests, resolveRules(policy.exclusions), { services: directory }).kept;
  const routeMap = new Map<string, { route: string; total: number; bad: number }>();
  for (const k of kept) {
    const p = series[slot(k.tsMs)];
    p.userTotal++;
    if (k.outcome === "error") p.userBad++;
    const rt = routeMap.get(k.route) ?? { route: k.route, total: 0, bad: 0 };
    rt.total++;
    if (k.outcome === "error") rt.bad++;
    routeMap.set(k.route, rt);
  }

  // Plan + safety gate for each proposed action, at the given autonomy level and kill-switch state: the chain
  // continues from the analysis state. The plan stage ends it, with a recorded reason, when there is no cause to act
  // on (no failure, or the attribution was declined), and the gate is then recorded as skipped.
  const spanBase = { "ops.run.id": run.id, "ops.scenario.id": run.scenarioId };
  const recordSpans = (records: StageRecord[], plan: RemediationPlan | null, gates: RunView["gates"], mechanism?: string) => {
    for (const r of records) {
      if (r.stage === "plan") {
        recordStageSpan(r, {
          attrs: plan
            ? { ...spanBase, "ops.plan.id": plan.id, "ops.plan.digest": plan.digest, "ops.plan.actions": plan.actions.map((x) => `${x.id}:${x.level}`), "ops.plan.mechanism": mechanism }
            : spanBase,
        });
      } else if (r.stage === "gate" && plan && gates.length) {
        // One gate span per action, as before: each carries that action's decision (outcome, mode, guards ...).
        for (const g of gates) {
          const action = plan.actions.find((a) => a.id === g.actionId);
          recordStageSpan(r, { attrs: { ...spanBase, "ops.action.id": g.actionId, "ops.action.level": action?.level, "ops.autonomy": autonomy, "ops.kill_switch": killSwitch, ...gateDecisionAttrs(g.decision) } });
        }
      } else {
        recordStageSpan(r, { attrs: { ...spanBase, "ops.autonomy": autonomy, "ops.kill_switch": killSwitch } });
      }
    }
  };
  const input: AnalyzedIncident = {
    incidentId: `INC-${run.scenarioId}`,
    planId: `PLAN-${run.scenarioId}`,
    windowStartMs: run.windowStartMs,
    windowEndMs: run.windowEndMs,
    evaluationMs: run.evaluationMs,
    requests,
    metrics,
    logs,
    spans,
    revisions,
    context: run.context,
    config,
    gate: { autonomy, killSwitch },
    facts,
    edge: health.edge,
    services: health.services,
    attribution,
    blast,
    baselineErrorRate: analysis.baselineErrorRate,
    requestsPer30s: analysis.requestsPer30s,
    severity,
  };
  let chain: ReturnType<typeof planAndGate.run>;
  try {
    chain = planAndGate.run(input, stageClock);
  } catch (e) {
    if (e instanceof PipelineStageError) recordSpans(e.records, null, []);
    throw e;
  }
  const plan: RemediationPlan | null = chain.state.plan ?? null;
  const gates: RunView["gates"] = chain.state.gates ?? [];
  recordSpans(chain.stages, plan, gates, chain.state.mechanism);

  // A trace that shows the failure: prefer one holding an orphan CLIENT span.
  const orphanIds = attribution.evidence.orphanClientSpans;
  const pick =
    spans.find((s) => orphanIds.includes(s.id)) ??
    spans.find((s) => (s.statusCode ?? 0) >= 500) ??
    spans[0];
  const trace = pick
    ? { traceId: pick.traceId, spans: spans.filter((s) => s.traceId === pick.traceId), orphanIds }
    : null;

  const logIds = new Set(attribution.evidence.logs.map((e) => e.id));
  const metIds = new Set(attribution.evidence.metrics.map((e) => e.id));

  const latest = new Map<string, string>();
  for (const r of runs) if (!latest.has(r.scenarioId)) latest.set(r.scenarioId, r.id);

  return {
    entryService: edgeOf(config).service,
    scenarios: index.scenarios.map((s) => ({ id: s.id, title: s.title, runId: latest.get(s.id) ?? null })),
    run,
    health,
    bucketMs,
    series,
    attribution,
    blast,
    severity,
    plan,
    gates,
    autonomy,
    killSwitch,
    revisions,
    trace,
    evidenceLogs: logs.filter((l) => logIds.has(l.id)),
    evidenceMetrics: metrics.filter((m) => metIds.has(m.id)),
    routes: [...routeMap.values()].sort((a, b) => b.bad - a.bad),
    context: run.context,
    telemetry: analysis.telemetry,
  };
}
