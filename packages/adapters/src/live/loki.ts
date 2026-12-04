// Live LogQuery: LogQL against Loki (the logs backend behind the Collector).
// Stream labels: ops_run (indexed from the resource attribute ops.run) and service_name.
// trace_id, severity and the replay's log id / x-request-id arrive as structured metadata.

import type { LogLine, LogQuery } from "@ops/core";
import { runTraceId } from "../telemetry/otlp";
import { backendHttp, grafanaExplore, LiveAdapterBase, q, type LiveTelemetryConfig, type RunWindow } from "./common";
import type { GapRecorder } from "./gaps";
import type { PipelineHealth } from "./pipeline";

interface LokiStreams {
  status: string;
  data?: {
    resultType: string;
    result: Array<{
      stream: Record<string, string>;
      values: Array<[string, string] | [string, string, { structuredMetadata?: Record<string, string>; parsed?: Record<string, string> }]>;
    }>;
  };
}

export class LokiLogQuery extends LiveAdapterBase implements LogQuery {
  constructor(cfg: LiveTelemetryConfig, gaps: GapRecorder, private readonly pipeline?: PipelineHealth) {
    super("loki", "logs", cfg, gaps, backendHttp("loki", cfg.limits));
  }

  async queryLogs(runId: string, filter: { service?: string; traceId?: string; contains?: string } = {}): Promise<LogLine[]> {
    const run = await this.cfg.resolveRun(runId);
    let logql = `{ops_run=${q(run.key)}${filter.service ? `, service_name=${q(filter.service)}` : ""}}`;
    // The trace id is stored in the run's id space (see telemetry/otlp.ts runTraceId).
    if (filter.traceId) logql += ` | trace_id=${q(runTraceId(run.key, filter.traceId))}`;
    if (filter.contains) logql += ` |~ ${q(`(?i)${escapeRegex(filter.contains)}`)}`;
    return this.run(runId, run, logql);
  }

  /** Join by x-request-id (extracted at ingestion into structured metadata x_request_id). */
  async logsForRequestId(runId: string, requestId: string): Promise<LogLine[]> {
    const run = await this.cfg.resolveRun(runId);
    return this.run(runId, run, `{ops_run=${q(run.key)}} | x_request_id=${q(requestId)}`);
  }

  /** Logs carrying a trace id exactly as stored (e.g. taken from an exemplar). */
  async logsForStoredTraceId(runId: string, storedTraceId: string): Promise<LogLine[]> {
    const run = await this.cfg.resolveRun(runId);
    return this.run(runId, run, `{ops_run=${q(run.key)}} | trace_id=${q(storedTraceId)}`);
  }

  private async run(runId: string, run: RunWindow, logql: string): Promise<LogLine[]> {
    const startMs = run.startMs - this.cfg.searchPadMs;
    const endMs = run.endMs + this.cfg.searchPadMs;
    const limit = this.cfg.limits.maxLogLines;
    const apiUrl =
      `${this.cfg.lokiUrl}/loki/api/v1/query_range?query=${encodeURIComponent(logql)}` +
      `&start=${BigInt(startMs) * BigInt(1_000_000)}&end=${BigInt(endMs) * BigInt(1_000_000)}&limit=${limit + 1}&direction=forward`;
    const evidenceUrl = grafanaExplore(this.cfg.grafanaUrl, "loki", logql, startMs, endMs);
    const t0 = Date.now();
    let body: LokiStreams;
    try {
      body = (await (await this.http.request(apiUrl, { headers: { "X-Loki-Response-Encoding-Flags": "categorize-labels" } })).json()) as LokiStreams;
    } catch (e) {
      this.remember({ backend: this.backend, signal: this.signal, runId, query: logql, apiUrl, evidenceUrl, atMs: t0, ms: Date.now() - t0, ok: false });
      return this.failed(runId, logql, e, evidenceUrl, { startMs, endMs });
    }
    const out: LogLine[] = [];
    for (const s of body.data?.result ?? []) {
      for (const v of s.values) {
        const meta = { ...s.stream, ...(v.length > 2 ? (v[2]?.structuredMetadata ?? {}) : {}) };
        const tsMs = Number(BigInt(v[0]) / BigInt(1_000_000));
        const stored = meta.trace_id || undefined;
        out.push({
          id: meta.log_id ?? `${meta.service_name ?? "?"}@${v[0]}`,
          tsMs,
          service: meta.service_name ?? "unknown",
          level: meta.severity_text ?? meta.detected_level ?? meta.level ?? "unknown",
          message: v[1],
          // Back to the fixture id space when the record carries its original id (ACL).
          traceId: meta.ops_orig_trace_id || stored,
        });
      }
    }
    this.remember({ backend: this.backend, signal: this.signal, runId, query: logql, apiUrl, evidenceUrl, atMs: t0, ms: Date.now() - t0, ok: true, resultCount: out.length });
    if (out.length > limit) {
      out.length = limit;
      this.gap({ kind: "truncated", runId, query: logql, evidenceUrl, detail: `more than ${limit} log lines; result truncated at the query-load bound` });
    }
    const status = await this.pipeline?.status().catch(() => undefined);
    if (status?.degraded) this.gap({ kind: "collector_outage", runId, query: logql, detail: status.label, window: { startMs: status.downSinceMs ?? Date.now(), endMs: Date.now() } });
    if (out.length === 0) {
      this.gap({
        kind: "no_data",
        runId,
        query: logql,
        evidenceUrl,
        window: { startMs, endMs },
        detail: `Loki holds no log lines for run ${run.key} with this filter${status?.degraded ? " while the collector is down" : ""}; unknown, not zero`,
      });
    }
    return out.sort((a, b) => a.tsMs - b.tsMs || (a.id < b.id ? -1 : 1));
  }
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
