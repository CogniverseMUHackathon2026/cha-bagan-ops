// Evidence joins across the three signals (R9): by trace_id, by x-request-id, and by exemplars.
// Every join that does not resolve is returned (and recorded) as a gap; orphan CLIENT spans (a
// CLIENT call with no SERVER span on the callee) are surfaced as evidence in their own right.

import type { LogLine, TraceSpan } from "@ops/core";
import type { GapRecorder, TelemetryGap } from "./gaps";
import type { LokiLogQuery } from "./loki";
import type { PrometheusMetricsQuery, PromExemplar } from "./prometheus";
import type { LiveSpan, TempoTraceQuery } from "./tempo";

export interface JoinResult {
  key: string;
  via: "trace_id" | "x_request_id" | "exemplar";
  logs: LogLine[];
  spans: TraceSpan[];
  orphanClientSpans: TraceSpan[];
  gaps: TelemetryGap[];
}

export class LiveEvidence {
  constructor(
    private readonly metrics: PrometheusMetricsQuery,
    private readonly logs: LokiLogQuery,
    private readonly traces: TempoTraceQuery,
    private readonly gaps: GapRecorder,
    private readonly maxFanOut = 5,
  ) {}

  /** logs <-> spans on the same trace id. */
  async byTraceId(runId: string, traceId: string): Promise<JoinResult> {
    const since = Date.now();
    const [logs, spans] = await Promise.all([this.logs.queryLogs(runId, { traceId }), this.traces.getTraceDetailed(runId, traceId)]);
    this.checkJoin(runId, traceId, "trace_id", logs, spans);
    return { key: traceId, via: "trace_id", logs, spans, orphanClientSpans: orphanClients(spans), gaps: this.gaps.list({ runId, sinceMs: since }) };
  }

  /** x-request-id -> logs -> their trace ids -> spans. */
  async byRequestId(runId: string, requestId: string): Promise<JoinResult> {
    const since = Date.now();
    const logs = await this.logs.logsForRequestId(runId, requestId);
    const traceIds = [...new Set(logs.map((l) => l.traceId).filter((x): x is string => !!x))].slice(0, this.maxFanOut);
    if (logs.length === 0) {
      this.gaps.record({ kind: "join_failed", signal: "logs", backend: "loki", runId, key: requestId, detail: `x-request-id ${requestId}: no log line carries it, so it cannot be joined to a trace` });
    } else if (traceIds.length === 0) {
      this.gaps.record({ kind: "join_failed", signal: "logs", backend: "loki", runId, key: requestId, detail: `x-request-id ${requestId}: ${logs.length} log line(s) but none carries a trace id` });
    }
    const spans: LiveSpan[] = [];
    for (const t of traceIds) {
      const s = await this.traces.getTraceDetailed(runId, t);
      this.checkJoin(runId, t, "x_request_id", logs.filter((l) => l.traceId === t), s);
      spans.push(...s);
    }
    return { key: requestId, via: "x_request_id", logs, spans, orphanClientSpans: orphanClients(spans), gaps: this.gaps.list({ runId, sinceMs: since }) };
  }

  /** Metric -> trace via exemplars on the edge error counter; falls back to nothing (reported as a gap). */
  async byExemplars(runId: string): Promise<JoinResult & { exemplars: PromExemplar[] }> {
    const since = Date.now();
    const exemplars = await this.metrics.exemplars(runId);
    const logs: LogLine[] = [];
    const spans: LiveSpan[] = [];
    for (const ex of exemplars.slice(0, this.maxFanOut)) {
      if (!ex.traceId) {
        this.gaps.record({ kind: "join_failed", signal: "metrics", backend: "prometheus", runId, detail: "exemplar without trace_id" });
        continue;
      }
      const s = await this.traces.getStoredTrace(runId, ex.traceId);
      if (s.length === 0) {
        this.gaps.record({
          kind: "join_failed",
          signal: "traces",
          backend: "tempo",
          runId,
          key: ex.traceId,
          detail: `exemplar trace ${ex.traceId}${ex.requestId ? ` (request ${ex.requestId})` : ""} is not in Tempo: sampled out, broken traceparent, or lost in an outage`,
        });
      }
      spans.push(...s);
      logs.push(...(await this.logs.logsForStoredTraceId(runId, ex.traceId)));
    }
    return { key: "edge_requests_total", via: "exemplar", exemplars, logs, spans, orphanClientSpans: orphanClients(spans), gaps: this.gaps.list({ runId, sinceMs: since }) };
  }

  private checkJoin(runId: string, key: string, via: string, logs: LogLine[], spans: TraceSpan[]) {
    if (logs.length > 0 && spans.length === 0) {
      this.gaps.record({
        kind: "join_failed",
        signal: "traces",
        backend: "tempo",
        runId,
        key,
        detail: `${via} ${key}: ${logs.length} log line(s) reference this trace but Tempo has no spans for it`,
      });
      return;
    }
    const spanServices = new Set(spans.map((s) => s.service));
    const missing = [...new Set(logs.map((l) => l.service))].filter((s) => !spanServices.has(s));
    if (spans.length > 0 && missing.length > 0) {
      this.gaps.record({
        kind: "trace_incomplete",
        signal: "traces",
        backend: "tempo",
        runId,
        key,
        detail: `trace ${key}: logs from ${missing.join(", ")} reference it but the trace has no span from ${missing.length > 1 ? "those services" : "that service"} (broken traceparent or split sampling)`,
      });
    }
  }
}

/** CLIENT spans with no child span: the callee never produced a SERVER span (e.g. a local overflow). */
export function orphanClients(spans: TraceSpan[]): TraceSpan[] {
  const parents = new Set(spans.map((s) => s.parentSpanId).filter(Boolean));
  return spans.filter((s) => s.spanKind === "CLIENT" && !parents.has(s.spanId));
}
