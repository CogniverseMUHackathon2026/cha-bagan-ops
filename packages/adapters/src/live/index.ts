// Live telemetry adapters (Section 19: each telemetry port ships a fixture adapter and one live one).
//   MetricsQuery -> PrometheusMetricsQuery (PromQL)
//   LogQuery     -> LokiLogQuery           (LogQL)
//   TraceQuery   -> TempoTraceQuery        (TraceQL)
// All three sit behind breaker + bulkhead + retry budget + timeout + per-minute query budget, share
// one GapRecorder, and consult the Collector's health so a pipeline outage is labelled, never zero.

import { liveConfigFromEnv, type LiveTelemetryConfig, type RunResolver } from "./common";
import { LiveEvidence } from "./evidence";
import { GapRecorder } from "./gaps";
import { LokiLogQuery } from "./loki";
import { PipelineHealth } from "./pipeline";
import { PrometheusMetricsQuery } from "./prometheus";
import { TempoTraceQuery } from "./tempo";

export * from "./common";
export * from "./evidence";
export * from "./gaps";
export * from "./loki";
export * from "./pipeline";
export * from "./prometheus";
export * from "./tempo";

export interface LiveTelemetry {
  metrics: PrometheusMetricsQuery;
  logs: LokiLogQuery;
  traces: TempoTraceQuery;
  pipeline: PipelineHealth;
  evidence: LiveEvidence;
  gaps: GapRecorder;
  config: LiveTelemetryConfig;
  /** One object for a status panel / readiness: breaker states, budgets, collector state. */
  status(): Promise<{
    adapter: "live";
    degraded: boolean;
    label: string;
    pipeline: Awaited<ReturnType<PipelineHealth["status"]>>;
    backends: ReturnType<PrometheusMetricsQuery["status"]>[];
  }>;
}

export function createLiveTelemetry(cfgOrResolver: LiveTelemetryConfig | RunResolver, env: Record<string, string | undefined> = process.env): LiveTelemetry {
  const config = typeof cfgOrResolver === "function" ? liveConfigFromEnv(env, cfgOrResolver) : cfgOrResolver;
  const gaps = new GapRecorder();
  const pipeline = new PipelineHealth(config);
  const metrics = new PrometheusMetricsQuery(config, gaps, pipeline);
  const logs = new LokiLogQuery(config, gaps, pipeline);
  const traces = new TempoTraceQuery(config, gaps, pipeline);
  const evidence = new LiveEvidence(metrics, logs, traces, gaps);
  return {
    metrics,
    logs,
    traces,
    pipeline,
    evidence,
    gaps,
    config,
    async status() {
      const p = await pipeline.status();
      const backends = [metrics.status(), logs.status(), traces.status()];
      const open = backends.filter((b) => b.breaker.state !== "closed").map((b) => `${b.name} breaker ${b.breaker.state}`);
      const degraded = p.degraded || open.length > 0;
      return {
        adapter: "live",
        degraded,
        label: degraded ? [p.degraded ? p.label : "", ...open].filter(Boolean).join("; ") : "live telemetry healthy",
        pipeline: p,
        backends,
      };
    },
  };
}
