// Live MetricsQuery: PromQL against Prometheus (the metrics backend behind the Collector).
// Anti-corruption: replay bookkeeping labels (ops_*), job/instance added by remote write, and the
// escaped fixture labels (ops_orig_job/ops_orig_instance) are translated back at this boundary.

import type { MetricSample, MetricsQuery } from "@ops/core";
import { backendHttp, grafanaExplore, LiveAdapterBase, q, type LiveTelemetryConfig, type RunWindow } from "./common";
import type { GapRecorder } from "./gaps";
import type { PipelineHealth } from "./pipeline";

interface PromVector {
  status: string;
  error?: string;
  data?: {
    resultType: "matrix" | "vector" | "scalar" | "string";
    result: Array<{ metric: Record<string, string>; values?: Array<[number, string]>; value?: [number, string] }>;
  };
}

export interface PromExemplar {
  seriesLabels: Record<string, string>;
  traceId?: string;
  spanId?: string;
  requestId?: string;
  value: number;
  tsMs: number;
}

/** Labels that belong to the transport / replay, never to the domain record. */
const TRANSPORT_LABELS = new Set(["__name__", "job", "instance", "ops_run", "ops_kind", "ops_metric_id", "ops_window_start_ms"]);
const ESCAPED: Record<string, string> = { ops_orig_job: "job", ops_orig_instance: "instance" };
const ESCAPE: Record<string, string> = { job: "ops_orig_job", instance: "ops_orig_instance" };

export class PrometheusMetricsQuery extends LiveAdapterBase implements MetricsQuery {
  constructor(cfg: LiveTelemetryConfig, gaps: GapRecorder, private readonly pipeline?: PipelineHealth) {
    super("prometheus", "metrics", cfg, gaps, backendHttp("prometheus", cfg.limits));
  }

  // ---------------------------------------------------------------- port

  async querySeries(runId: string, filter: { name?: string; labels?: Record<string, string> } = {}): Promise<MetricSample[]> {
    const run = await this.cfg.resolveRun(runId);
    const matchers = [`ops_run=${q(run.key)}`, `ops_kind="series"`];
    if (filter.name) matchers.push(`__name__=${q(filter.name)}`);
    for (const [k, v] of Object.entries(filter.labels ?? {})) matchers.push(`${ESCAPE[k] ?? sanitizeLabel(k)}=${q(v)}`);
    const rangeS = Math.ceil((run.endMs - run.startMs) / 1000) + 300;
    const promql = `{${matchers.join(", ")}}[${rangeS}s]`;
    const atMs = run.endMs + 60_000;

    const body = await this.instantRaw(runId, promql, atMs, run);
    if (!body) return [];
    const series = body.data?.result ?? [];
    const out: MetricSample[] = [];
    for (const s of series) {
      const labels = cleanLabels(s.metric);
      const name = s.metric.__name__ ?? "";
      const start = Number(s.metric.ops_window_start_ms);
      for (const [t, v] of s.values ?? []) {
        out.push({
          id: s.metric.ops_metric_id ?? `${name}${JSON.stringify(labels)}@${t}`,
          name,
          labels,
          windowStartMs: Number.isFinite(start) ? start : run.startMs,
          windowEndMs: Math.round(t * 1000),
          value: Number(v),
        });
      }
    }
    if (series.length > this.cfg.limits.maxSeries) {
      this.gap({ kind: "truncated", runId, query: promql, detail: `${series.length} series exceed the ${this.cfg.limits.maxSeries}-series bound; result truncated` });
      out.length = this.cfg.limits.maxSeries;
    }
    await this.labelEmpty(runId, run, promql, out.length);
    return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  // ---------------------------------------------------------------- evidence by query (beyond the port)

  /** Runs any PromQL at an instant (bounded by the same breaker/budget). Throws/degrades like the port. */
  async instant(runId: string, promql: string, atMs: number): Promise<PromVector["data"]> {
    const run = await this.cfg.resolveRun(runId);
    return (await this.instantRaw(runId, promql, atMs, run))?.data;
  }

  /** Edge request totals for a run (replayed request observations), summed by the given labels. */
  async edgeRequestTotals(runId: string, by: string[] = []): Promise<Array<{ labels: Record<string, string>; value: number }>> {
    const run = await this.cfg.resolveRun(runId);
    const rangeS = Math.ceil((run.endMs - run.startMs) / 1000) + 300;
    const promql = `sum by (${by.map(sanitizeLabel).join(", ")}) (max_over_time(edge_requests_total{ops_run=${q(run.key)}}[${rangeS}s]))`;
    const body = await this.instantRaw(runId, promql, run.endMs + 60_000, run);
    const rows = (body?.data?.result ?? []).map((r) => ({ labels: r.metric, value: Number(r.value?.[1] ?? 0) }));
    await this.labelEmpty(runId, run, promql, rows.length);
    return rows;
  }

  /** Exemplars on a run's edge error counter: the metric -> trace join key. */
  async exemplars(runId: string, selector?: string): Promise<PromExemplar[]> {
    const run = await this.cfg.resolveRun(runId);
    const promql = selector ?? `edge_requests_total{ops_run=${q(run.key)}, outcome="error"}`;
    const startS = (run.startMs - 60_000) / 1000;
    const endS = (run.endMs + 60_000) / 1000;
    const apiUrl = `${this.cfg.prometheusUrl}/api/v1/query_exemplars?query=${encodeURIComponent(promql)}&start=${startS}&end=${endS}`;
    const evidenceUrl = grafanaExplore(this.cfg.grafanaUrl, "prometheus", promql, run.startMs, run.endMs);
    const t0 = Date.now();
    let body: { data?: Array<{ seriesLabels: Record<string, string>; exemplars: Array<{ labels: Record<string, string>; value: string; timestamp: number }> }> };
    try {
      body = (await (await this.http.request(apiUrl)).json()) as typeof body;
    } catch (e) {
      this.remember({ backend: this.backend, signal: this.signal, runId, query: `exemplars(${promql})`, apiUrl, evidenceUrl, atMs: t0, ms: Date.now() - t0, ok: false });
      return this.failed(runId, promql, e, evidenceUrl);
    }
    const out: PromExemplar[] = [];
    for (const s of body.data ?? [])
      for (const e of s.exemplars ?? [])
        out.push({
          seriesLabels: cleanLabels(s.seriesLabels),
          traceId: e.labels.trace_id,
          spanId: e.labels.span_id,
          requestId: e.labels.request_id,
          value: Number(e.value),
          tsMs: Math.round(e.timestamp * 1000),
        });
    this.remember({ backend: this.backend, signal: this.signal, runId, query: `exemplars(${promql})`, apiUrl, evidenceUrl, atMs: t0, ms: Date.now() - t0, ok: true, resultCount: out.length });
    if (out.length === 0) {
      this.gap({
        kind: "exemplar_missing",
        runId,
        query: promql,
        evidenceUrl,
        window: { startMs: run.startMs, endMs: run.endMs },
        detail: "no exemplars on the edge error counter for this run: the metric -> trace join is unavailable (exemplars dropped in the pipeline?); fall back to x-request-id via logs",
      });
    }
    return out;
  }

  // ---------------------------------------------------------------- internals

  private async instantRaw(runId: string, promql: string, atMs: number, run: RunWindow): Promise<PromVector | undefined> {
    const apiUrl = `${this.cfg.prometheusUrl}/api/v1/query?query=${encodeURIComponent(promql)}&time=${atMs / 1000}`;
    const evidenceUrl = grafanaExplore(this.cfg.grafanaUrl, "prometheus", promql.replace(/\[\d+s\]$/, ""), run.startMs - 60_000, run.endMs + 60_000);
    const t0 = Date.now();
    try {
      const body = (await (await this.http.request(apiUrl)).json()) as PromVector;
      if (body.status !== "success") throw new Error(body.error ?? "query failed");
      this.remember({ backend: this.backend, signal: this.signal, runId, query: promql, apiUrl, evidenceUrl, atMs: t0, ms: Date.now() - t0, ok: true, resultCount: body.data?.result.length });
      return body;
    } catch (e) {
      this.remember({ backend: this.backend, signal: this.signal, runId, query: promql, apiUrl, evidenceUrl, atMs: t0, ms: Date.now() - t0, ok: false });
      this.failed(runId, promql, e, evidenceUrl, { startMs: run.startMs, endMs: run.endMs });
      return undefined;
    }
  }

  /** An empty answer is never reported as zero: it becomes a gap, attributed to an outage if there was one. */
  private async labelEmpty(runId: string, run: RunWindow, query: string, count: number) {
    const status = await this.pipeline?.status().catch(() => undefined);
    if (status?.degraded) {
      this.gap({ kind: "collector_outage", runId, query, detail: status.label, window: { startMs: status.downSinceMs ?? Date.now(), endMs: Date.now() } });
    }
    if (count > 0) return;
    this.gap({
      kind: "no_data",
      runId,
      query,
      window: { startMs: run.startMs, endMs: run.endMs },
      evidenceUrl: grafanaExplore(this.cfg.grafanaUrl, "prometheus", query.replace(/\[\d+s\]$/, ""), run.startMs, run.endMs),
      detail: `Prometheus holds no samples for run ${run.key} with this filter${status?.degraded ? " while the collector is down" : ""}; unknown, not zero`,
    });
  }
}

function cleanLabels(metric: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(metric)) {
    if (TRANSPORT_LABELS.has(k)) continue;
    out[ESCAPED[k] ?? k] = v;
  }
  return out;
}

export function sanitizeLabel(k: string): string {
  const s = k.replace(/[^a-zA-Z0-9_]/g, "_");
  return /^[0-9]/.test(s) ? `_${s}` : s;
}
