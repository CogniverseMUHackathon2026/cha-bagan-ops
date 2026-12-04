// Telemetry port selection by configuration only (Section 19 "swap live"):
//   TELEMETRY_ADAPTER=fixture (default)  MetricsQuery/LogQuery/TraceQuery served from the Postgres
//                                        copy of the fixtures (PgObservationStore)
//   TELEMETRY_ADAPTER=live               PromQL / LogQL / TraceQL against Prometheus, Loki and Tempo,
//                                        fed by scripts/telemetry/replay.ts through the OTel Collector
// Live mode maps a platform run id to the replay's ops_run key (default: the run's scenario id, so
// `replay.ts --scenario A` serves every run of scenario A) and to the run's time window.
//   TELEMETRY_RUN_KEY=scenario|run   use run.scenarioId (default) or the run id itself as ops_run
//   PROMETHEUS_URL, LOKI_URL, TEMPO_URL, OTEL_COLLECTOR_HEALTH_URL, GRAFANA_URL  backend locations

import type { LogQuery, MetricsQuery, ScenarioStore, TraceQuery } from "@ops/core";
import { createLiveTelemetry, type LiveTelemetry, type RunWindow } from "@ops/adapters";

export type TelemetryAdapterName = "fixture" | "live";

export interface TelemetrySelection {
  name: TelemetryAdapterName;
  metrics: MetricsQuery;
  logs: LogQuery;
  traces: TraceQuery;
  /** Present in live mode: gaps, evidence joins, pipeline health, recent queries (evidence links). */
  live?: LiveTelemetry;
  /** Live mode: the independent backup path (the Postgres copy of the run), used when a live backend cannot answer (14C). */
  fallback?: MetricsQuery & LogQuery & TraceQuery;
  status(): Promise<{ adapter: TelemetryAdapterName; degraded: boolean; label: string }>;
}

export function selectTelemetry(deps: {
  fixture: MetricsQuery & LogQuery & TraceQuery;
  scenarios: Pick<ScenarioStore, "getRun">;
  env?: Record<string, string | undefined>;
}): TelemetrySelection {
  const env = deps.env ?? process.env;
  const name: TelemetryAdapterName = (env.TELEMETRY_ADAPTER ?? "fixture").toLowerCase() === "live" ? "live" : "fixture";

  if (name === "fixture") {
    return {
      name,
      metrics: deps.fixture,
      logs: deps.fixture,
      traces: deps.fixture,
      status: async () => ({ adapter: "fixture", degraded: false, label: "fixture telemetry (Postgres copy of the scenario)" }),
    };
  }

  const keyMode = env.TELEMETRY_RUN_KEY === "run" ? "run" : "scenario";
  const resolveRun = async (runId: string): Promise<RunWindow> => {
    const run = await deps.scenarios.getRun(runId);
    if (!run) throw new Error(`unknown run ${runId}`);
    return { key: keyMode === "run" ? run.id : run.scenarioId, startMs: run.windowStartMs, endMs: run.windowEndMs };
  };
  const live = createLiveTelemetry(resolveRun, env);
  return {
    name,
    metrics: live.metrics,
    logs: live.logs,
    traces: live.traces,
    live,
    fallback: deps.fixture,
    status: async () => {
      const s = await live.status();
      return { adapter: "live", degraded: s.degraded, label: s.label };
    },
  };
}
