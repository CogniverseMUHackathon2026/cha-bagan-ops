// Builds the Health Board view of one stored run: recomputed with the *current* config, so a config change is
// visible without re-ingesting telemetry. Metrics are read through ctx.telemetry (fixture rows by default,
// Prometheus with TELEMETRY_ADAPTER=live, failing over to the Postgres copy and saying so in `telemetry`).

import {
  countOutcomes,
  evaluateSlo,
  sliFromMetrics,
  sloPolicyFor,
  type Counts,
  type MetricSample,
  type MetricPathResult,
  type RequestObservation,
  type ScenarioRun,
  type SloEvaluation,
} from "@ops/core";
import type { Ctx } from "./context";
import { readRunTelemetry, type TelemetrySource } from "./telemetry/read";

export interface ServiceHealth {
  id: string;
  name: string;
  owner: string;
  evaluation: SloEvaluation;
}

export interface InternalServiceHealth {
  id: string;
  name: string;
  owner: string;
  counts: Counts;
  note: string;
}

export interface HealthView {
  run: ScenarioRun;
  configVersion: number;
  edge: SloEvaluation & { metricPath: MetricPathResult; pathsAgree: boolean | null };
  services: ServiceHealth[];
  internal: InternalServiceHealth[];
  unknownServices: string[];
  /** Which telemetry path served the metrics, and whether it is degraded ("telemetry degraded: reading X from Y"). */
  telemetry: TelemetrySource;
}

/** Rows already read by the caller (the run analysis reads every signal once and passes them in). */
export interface HealthInputs {
  requests: RequestObservation[];
  metrics: MetricSample[];
  telemetry: TelemetrySource;
}

export async function computeHealth(ctx: Ctx, run: ScenarioRun, pre?: HealthInputs): Promise<HealthView> {
  const [requests, read, { version, config }] = await Promise.all([
    pre ? pre.requests : ctx.observations.requests(run.id),
    pre ? { metrics: pre.metrics, source: pre.telemetry } : readRunTelemetry(ctx, run, ["metrics"]),
    ctx.config.current(),
  ]);
  const metrics = read.metrics;
  const directory = new Map(config.services.map((s) => [s.id, s]));
  const base = config.slo.defaults;

  const edgeEval = evaluateSlo({
    rows: requests,
    services: config.services,
    policy: base,
    ladder: config.burnLadder,
    nowMs: run.evaluationMs,
    dataStartMs: run.windowStartMs,
  });
  const metricPath = sliFromMetrics(metrics, base.exclusions);
  const pathsAgree = metricPath.available
    ? Math.abs(metricPath.counts.errorRate - edgeEval.measured.errorRate) < 1e-9
    : null;

  const seen = [...new Set(requests.map((r) => r.service))].sort();
  const services: ServiceHealth[] = [];
  const internal: InternalServiceHealth[] = [];
  const unknownServices: string[] = [];
  for (const id of seen) {
    const info = directory.get(id);
    if (!info) {
      unknownServices.push(id); // never silently mapped to a known service (Section 8)
      continue;
    }
    if (info.edgePath) {
      services.push({
        id,
        name: info.name,
        owner: info.owner,
        evaluation: evaluateSlo({
          rows: requests,
          services: config.services,
          policy: sloPolicyFor(config, id),
          ladder: config.burnLadder,
          nowMs: run.evaluationMs,
          dataStartMs: run.windowStartMs,
          service: id,
        }),
      });
    } else {
      internal.push({
        id,
        name: info.name,
        owner: info.owner,
        counts: countOutcomes(requests.filter((r) => r.service === id)),
        note: "Off the edge request path: reported on internal metrics, not charged to the user-visible budget.",
      });
    }
  }

  return { run, configVersion: version, edge: { ...edgeEval, metricPath, pathsAgree }, services, internal, unknownServices, telemetry: read.source };
}

/** Compact summary stored in the indicator_computed history event. */
export function healthSummary(h: HealthView) {
  const e = h.edge;
  return {
    configVersion: h.configVersion,
    objective: e.policy.objective,
    historyAssumption: e.policy.historyAssumption,
    rawErrorRate: e.raw.errorRate,
    userVisibleErrorRate: e.measured.errorRate,
    removedByRule: Object.fromEntries(e.exclusions.map((x) => [x.ruleId, x.removed])),
    decision: e.decision,
    firingTier: e.firing?.tier ?? null,
    singleWindowBurn: e.singleWindow.burn,
    budgetConsumedFraction: e.budget.consumedFraction,
    metricPathAgrees: e.pathsAgree,
  };
}
