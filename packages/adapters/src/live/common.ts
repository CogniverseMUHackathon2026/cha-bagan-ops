// Shared plumbing for the live telemetry adapters: configuration, run resolution, the resilient
// HTTP client per backend, evidence links, and the error -> gap translation.

import { HttpCallError, ResilientHttp } from "../resilience";
import { GapRecorder, TelemetryDegradedError, type GapKind, type TelemetryGap, type TelemetrySignal } from "./gaps";

/** What a run id means in the backends: the ops_run label value and the time window to search. */
export interface RunWindow {
  key: string;
  startMs: number;
  endMs: number;
}
export type RunResolver = (runId: string) => Promise<RunWindow>;

export interface LiveLimits {
  /** Max series one metrics query may return before it is reported as truncated. */
  maxSeries: number;
  /** Max log lines per query. */
  maxLogLines: number;
  /** Max traces one span search may expand (each costs one trace-by-id fetch). */
  maxTraces: number;
  /** Max queries per minute per backend (bounded query load). */
  maxQueriesPerMinute: number;
  /** Max concurrent queries per backend (bulkhead). */
  maxConcurrent: number;
  timeoutMs: number;
}

export const DEFAULT_LIMITS: LiveLimits = {
  maxSeries: 2000,
  maxLogLines: 2000,
  maxTraces: 25,
  maxQueriesPerMinute: 240,
  maxConcurrent: 4,
  timeoutMs: 5000,
};

export interface LiveTelemetryConfig {
  prometheusUrl: string;
  lokiUrl: string;
  tempoUrl: string;
  collectorHealthUrl: string;
  grafanaUrl: string;
  resolveRun: RunResolver;
  limits: LiveLimits;
  /** "throw" (default): an unreachable backend raises TelemetryDegradedError, never a silent []. */
  onBackendDown: "throw" | "empty";
  /** Padding around the run window for log/trace searches. */
  searchPadMs: number;
}

export function liveConfigFromEnv(env: Record<string, string | undefined>, resolveRun: RunResolver): LiveTelemetryConfig {
  const num = (k: string, d: number) => (env[k] && Number.isFinite(Number(env[k])) ? Number(env[k]) : d);
  return {
    prometheusUrl: env.PROMETHEUS_URL ?? "http://localhost:9090",
    lokiUrl: env.LOKI_URL ?? "http://localhost:3110",
    tempoUrl: env.TEMPO_URL ?? "http://localhost:3200",
    collectorHealthUrl: env.OTEL_COLLECTOR_HEALTH_URL ?? "http://localhost:13133",
    grafanaUrl: env.GRAFANA_URL ?? "http://localhost:3300",
    resolveRun,
    limits: {
      maxSeries: num("TELEMETRY_MAX_SERIES", DEFAULT_LIMITS.maxSeries),
      maxLogLines: num("TELEMETRY_MAX_LOG_LINES", DEFAULT_LIMITS.maxLogLines),
      maxTraces: num("TELEMETRY_MAX_TRACES", DEFAULT_LIMITS.maxTraces),
      maxQueriesPerMinute: num("TELEMETRY_MAX_QPM", DEFAULT_LIMITS.maxQueriesPerMinute),
      maxConcurrent: num("TELEMETRY_MAX_CONCURRENT", DEFAULT_LIMITS.maxConcurrent),
      timeoutMs: num("TELEMETRY_TIMEOUT_MS", DEFAULT_LIMITS.timeoutMs),
    },
    onBackendDown: env.TELEMETRY_ON_BACKEND_DOWN === "empty" ? "empty" : "throw",
    searchPadMs: 5 * 60_000,
  };
}

/** Run id -> itself as the ops_run key, with a fixed window. Useful for scripts and tests. */
export function staticRun(window: RunWindow): RunResolver {
  return async () => window;
}

export function backendHttp(name: string, limits: LiveLimits): ResilientHttp {
  return new ResilientHttp(name, {
    timeoutMs: limits.timeoutMs,
    retriesPerCall: 1,
    failureThreshold: 3,
    cooldownMs: 15_000,
    maxConcurrent: limits.maxConcurrent,
    maxQueue: 64,
    maxCallsPerMinute: limits.maxQueriesPerMinute,
  });
}

/** Escapes a value for a PromQL/LogQL/TraceQL double-quoted string. */
export const q = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export function grafanaExplore(
  grafanaUrl: string,
  ds: "prometheus" | "loki" | "tempo",
  query: string,
  startMs: number,
  endMs: number,
): string {
  const target =
    ds === "tempo"
      ? { refId: "A", datasource: { type: "tempo", uid: "tempo" }, queryType: "traceql", query, limit: 20 }
      : { refId: "A", datasource: { type: ds, uid: ds }, expr: query };
  const panes = { ev: { datasource: ds, queries: [target], range: { from: String(startMs), to: String(endMs) } } };
  return `${grafanaUrl}/explore?schemaVersion=1&orgId=1&panes=${encodeURIComponent(JSON.stringify(panes))}`;
}

export interface QueryRecord {
  backend: string;
  signal: TelemetrySignal;
  runId: string;
  query: string;
  apiUrl: string;
  evidenceUrl: string;
  atMs: number;
  ms: number;
  ok: boolean;
  resultCount?: number;
}

/** Base for the three adapters: records each query (for evidence links) and maps failures to gaps. */
export abstract class LiveAdapterBase {
  readonly queries: QueryRecord[] = [];

  protected constructor(
    readonly backend: string,
    readonly signal: TelemetrySignal,
    readonly cfg: LiveTelemetryConfig,
    readonly gaps: GapRecorder,
    readonly http: ResilientHttp,
  ) {}

  protected remember(r: QueryRecord) {
    this.queries.push(r);
    if (this.queries.length > 200) this.queries.shift();
  }

  /** The most recent queries this adapter ran, newest first (evidence links that open the real query). */
  recentQueries(runId?: string, limit = 20): QueryRecord[] {
    return this.queries.filter((x) => runId === undefined || x.runId === runId).slice(-limit).reverse();
  }

  protected gap(g: Omit<TelemetryGap, "atMs" | "signal" | "backend"> & { kind: GapKind }): TelemetryGap {
    return this.gaps.record({ ...g, signal: this.signal, backend: this.backend });
  }

  /** Converts a transport failure into a gap and (by default) a TelemetryDegradedError. */
  protected failed(runId: string, query: string, e: unknown, evidenceUrl?: string, window?: { startMs: number; endMs: number }): never | [] {
    const err = e instanceof HttpCallError ? e : undefined;
    const kind: GapKind =
      err?.kind === "circuit_open" ? "circuit_open" : err?.kind === "rate_budget" ? "query_budget_exhausted" : "backend_unavailable";
    const g = this.gap({
      kind,
      runId,
      query,
      evidenceUrl,
      window,
      detail: `${this.backend} could not answer: ${e instanceof Error ? e.message : String(e)}. Result is unknown, not zero.`,
    });
    if (this.cfg.onBackendDown === "throw" || err?.kind === "http") throw new TelemetryDegradedError(g);
    return [];
  }

  status() {
    return { backend: this.backend, signal: this.signal, ...this.http.snapshot() };
  }
}
