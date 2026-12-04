// Builds the Health Board view of one stored run: recomputed from stored observations
// with the *current* config, so a config change is visible without re-ingesting telemetry.

import {
  countOutcomes,
  evaluateSlo,
  sliFromMetrics,
  sloPolicyFor,
  type Counts,
  type MetricPathResult,
  type ScenarioRun,
  type SloEvaluation,
} from "@ops/core";
import type { Ctx } from "./context";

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
}

export async function computeHealth(ctx: Ctx, run: ScenarioRun): Promise<HealthView> {
  const [requests, metrics, { version, config }] = await Promise.all([
    ctx.observations.requests(run.id),
    ctx.observations.metrics(run.id),
    ctx.config.current(),
  ]);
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

  return { run, configVersion: version, edge: { ...edgeEval, metricPath, pathsAgree }, services, internal, unknownServices };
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
