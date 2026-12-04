// One view model per stored run, for the console UI. Everything here is computed from the run's telemetry +
// the current config through the pure core: nothing is hard-coded per scenario. Indicator, attribution, blast
// radius and severity come from the shared run analysis (incidents/analysis.ts), which reads metrics, logs and
// traces through ctx.telemetry (live backends with TELEMETRY_ADAPTER=live, with failover); `telemetry` says
// which path served them and whether it is degraded. Plan and gate are spans too (R13).

import {
  actionDigest,
  classify,
  proposePlan,
  resolveRules,
  runSafetyChain,
  safetyPolicyFrom,
  sloPolicyFor,
  type AttributionResult,
  type AutonomyLevel,
  type BlastRadius,
  type ConfigRevision,
  type FailureMechanism,
  type GateDecision,
  type LogLine,
  type MetricSample,
  type RemediationPlan,
  type ScenarioRun,
  type SeverityDecision,
  type TraceSpan,
} from "@ops/core";
import type { Ctx } from "./context";
import type { HealthView } from "./health";
import { analyzeRun } from "./incidents/analysis";
import { playScenario, readFixtureIndex } from "./scenarios";
import { gateDecisionAttrs, setSpanAttrs, withStageSpanSync } from "./telemetry";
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

function mechanismFor(att: AttributionResult): FailureMechanism {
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

export async function buildRunView(
  ctx: Ctx,
  scenarioId: string,
  autonomy: AutonomyLevel = "L2",
  opts: { killSwitch?: boolean } = {},
): Promise<RunView | null> {
  const killSwitch = opts.killSwitch ?? false;
  const index = readFixtureIndex();
  const run = await resolveRun(ctx, scenarioId);
  if (!run) return null;

  const [analysis, requests, runs] = await Promise.all([analyzeRun(ctx, run), ctx.observations.requests(run.id), ctx.scenarios.latestPerScenario()]);
  const { health, metrics, logs, spans, revisions, config, facts, attribution, blast, severity } = analysis;

  const policy = sloPolicyFor(config, "payments-api");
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

  // Plan + safety gate for each proposed action, at the given autonomy level and kill-switch state.
  let plan: RemediationPlan | null = null;
  const gates: RunView["gates"] = [];
  if (attribution.kind === "attributed" || attribution.kind === "external") {
    const cause = attribution.cause;
    const rev =
      cause?.changeEvent.kind === "revision"
        ? (revisions.find((r) => r.id === (cause.changeEvent as { revisionId: string }).revisionId) ?? null)
        : null;
    let k = 0;
    plan = withStageSpanSync("plan", { "ops.run.id": run.id, "ops.scenario.id": run.scenarioId }, (span) => {
      const p = proposePlan({
      incidentId: `INC-${run.scenarioId}`,
      planId: `PLAN-${run.scenarioId}`,
      mechanism: mechanismFor(attribution),
      failingService: attribution.mechanism?.caller ?? "payments-api",
      constrainedService: attribution.mechanism?.upstream ?? attribution.externalUpstream ?? undefined,
      attribution: cause
        ? {
            objectKind: cause.objectKind,
            objectName: cause.objectName,
            field: cause.field,
            previousValue: cause.previousValue,
            currentValue: cause.currentValue,
            changeEvent: cause.changeEvent.kind === "revision" ? cause.changeEvent.commitSha : cause.changeEvent.description,
            revisionId: cause.changeEvent.kind === "revision" ? cause.changeEvent.revisionId : undefined,
          }
        : null,
      revision: rev,
      pod: attribution.mechanism?.pod ?? undefined,
      canaryRollout: cause?.objectKind === "Rollout" ? cause.objectName : undefined,
      newActionId: () => `ACT-${String(++k).padStart(3, "0")}`,
      });
      setSpanAttrs(span, { "ops.plan.id": p.id, "ops.plan.digest": p.digest, "ops.plan.actions": p.actions.map((x) => `${x.id}:${x.level}`), "ops.plan.mechanism": mechanismFor(attribution) });
      return p;
    });
    const safety = safetyPolicyFrom(config);
    const gitops = facts.gitops
      ? {
          controller: facts.gitops.controller,
          repository: facts.gitops.repository,
          selfHeal: facts.gitops.selfHeal,
          managedPaths: facts.gitops.managedPaths,
          reconcileIntervalSeconds: facts.gitops.reconcileIntervalSeconds,
          syncWindow: facts.gitops.syncWindow ? { open: false, reason: facts.gitops.syncWindow } : null,
        }
      : null;
    for (const action of plan.actions) {
      const target = action.revertsRevisionId ? revisions.find((r) => r.id === action.revertsRevisionId) : (rev ?? undefined);
      const decision = withStageSpanSync("gate", { "ops.run.id": run.id, "ops.action.id": action.id, "ops.action.level": action.level, "ops.autonomy": autonomy, "ops.kill_switch": killSwitch }, (span) => {
        const d = runSafetyChain({
          action,
          argsDigest: actionDigest(action),
          targetRevision: target ?? undefined,
          changeRecords: facts.changeRecords.map((c) => ({ id: c.id, type: c.type, status: c.status, openedBy: c.openedBy })),
          gitops,
          autonomy,
          killSwitch,
          nowMs: run.evaluationMs,
          policy: safety,
        });
        setSpanAttrs(span, gateDecisionAttrs(d));
        return d;
      });
      gates.push({ actionId: action.id, decision });
    }
  }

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
