// Live TraceQuery: TraceQL search + trace-by-id against Tempo (the traces backend behind the Collector).
// Bounded: a span search expands at most `maxTraces` traces, each fetched through the bulkhead.
// Broken parent links (broken traceparent, split tail sampling) are reported as orphan_span gaps.

import type { TraceQuery, TraceSpan } from "@ops/core";
import { fromOtlpAttrs, idToHex, runTraceId, type AttrValue } from "../telemetry/otlp";
import { backendHttp, grafanaExplore, LiveAdapterBase, q, type LiveTelemetryConfig, type RunWindow } from "./common";
import type { GapRecorder } from "./gaps";
import type { PipelineHealth } from "./pipeline";

type OtlpAttrList = Array<{ key: string; value?: Record<string, unknown> }>;
interface TempoSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name?: string;
  kind?: string | number;
  startTimeUnixNano?: string;
  endTimeUnixNano?: string;
  attributes?: OtlpAttrList;
  status?: { code?: string | number };
}
interface TempoTrace {
  batches?: Array<{ resource?: { attributes?: OtlpAttrList }; scopeSpans?: Array<{ spans?: TempoSpan[] }> }>;
  trace?: { resourceSpans?: TempoTrace["batches"] };
}

/** A span as returned to the core, plus the raw ids/times kept for evidence and joins. */
export interface LiveSpan extends TraceSpan {
  storedTraceId: string;
  storedSpanId: string;
  startMs?: number;
  endMs?: number;
  name?: string;
}

const KIND: Record<string, TraceSpan["spanKind"]> = {
  SPAN_KIND_SERVER: "SERVER",
  SPAN_KIND_CLIENT: "CLIENT",
  SPAN_KIND_INTERNAL: "INTERNAL",
  "2": "SERVER",
  "3": "CLIENT",
  "1": "INTERNAL",
};

export class TempoTraceQuery extends LiveAdapterBase implements TraceQuery {
  constructor(cfg: LiveTelemetryConfig, gaps: GapRecorder, private readonly pipeline?: PipelineHealth) {
    super("tempo", "traces", cfg, gaps, backendHttp("tempo", cfg.limits));
  }

  // ---------------------------------------------------------------- port

  async getTrace(runId: string, traceId: string): Promise<TraceSpan[]> {
    const run = await this.cfg.resolveRun(runId);
    const spans = await this.fetchTrace(runId, run, runTraceId(run.key, traceId));
    if (spans.length === 0) {
      this.gap({
        kind: "no_data",
        runId,
        key: traceId,
        query: `trace ${traceId}`,
        evidenceUrl: `${this.cfg.tempoUrl}/api/traces/${runTraceId(run.key, traceId)}`,
        detail: `Tempo has no spans for trace ${traceId} in run ${run.key} (not ingested, sampled out, or collector outage); unknown, not zero`,
      });
      await this.labelDegraded(runId, `trace ${traceId}`);
    }
    return spans.map(strip);
  }

  async querySpans(runId: string, filter: { service?: string; statusCode?: number } = {}): Promise<TraceSpan[]> {
    const run = await this.cfg.resolveRun(runId);
    const conds = [`resource.ops.run = ${q(run.key)}`];
    if (filter.service) conds.push(`resource.service.name = ${q(filter.service)}`);
    if (filter.statusCode !== undefined) conds.push(`span.http.response.status_code = ${Math.trunc(filter.statusCode)}`);
    const traceql = `{ ${conds.join(" && ")} }`;
    const traceIds = await this.search(runId, run, traceql);
    if (traceIds === null) return [];
    const all: LiveSpan[] = [];
    // Bounded fan-out: the bulkhead inside ResilientHttp caps concurrency.
    const results = await Promise.all(traceIds.map((id) => this.fetchTrace(runId, run, id).catch(() => [] as LiveSpan[])));
    for (const spans of results) all.push(...spans);
    const out = all.filter(
      (s) => (!filter.service || s.service === filter.service) && (filter.statusCode === undefined || s.statusCode === filter.statusCode),
    );
    if (out.length === 0) {
      this.gap({
        kind: "no_data",
        runId,
        query: traceql,
        evidenceUrl: grafanaExplore(this.cfg.grafanaUrl, "tempo", traceql, run.startMs, run.endMs),
        detail: `Tempo returned no spans for run ${run.key} with this filter; unknown, not zero`,
      });
    }
    await this.labelDegraded(runId, traceql);
    return out.sort((a, b) => (a.traceId + a.id < b.traceId + b.id ? -1 : 1)).map(strip);
  }

  // ---------------------------------------------------------------- beyond the port

  /** Fetch by the id exactly as stored in Tempo (e.g. from an exemplar), keeping raw ids. */
  async getStoredTrace(runId: string, storedTraceId: string): Promise<LiveSpan[]> {
    const run = await this.cfg.resolveRun(runId);
    return this.fetchTrace(runId, run, storedTraceId);
  }

  /** The full spans (with stored ids and times) of a fixture trace id. */
  async getTraceDetailed(runId: string, traceId: string): Promise<LiveSpan[]> {
    const run = await this.cfg.resolveRun(runId);
    return this.fetchTrace(runId, run, runTraceId(run.key, traceId));
  }

  /** TraceQL search -> trace ids (hex), bounded by maxTraces; null when Tempo could not answer. */
  async search(runId: string, run: RunWindow, traceql: string): Promise<string[] | null> {
    const startS = Math.floor((run.startMs - this.cfg.searchPadMs) / 1000);
    const endS = Math.ceil((run.endMs + this.cfg.searchPadMs) / 1000);
    const limit = this.cfg.limits.maxTraces;
    const apiUrl = `${this.cfg.tempoUrl}/api/search?q=${encodeURIComponent(traceql)}&start=${startS}&end=${endS}&limit=${limit}&spss=100`;
    const evidenceUrl = grafanaExplore(this.cfg.grafanaUrl, "tempo", traceql, startS * 1000, endS * 1000);
    const t0 = Date.now();
    try {
      const body = (await (await this.http.request(apiUrl)).json()) as { traces?: Array<{ traceID: string }> };
      const ids = (body.traces ?? []).map((t) => idToHex(t.traceID.padStart(32, "0"), 16)).filter((x): x is string => !!x);
      this.remember({ backend: this.backend, signal: this.signal, runId, query: traceql, apiUrl, evidenceUrl, atMs: t0, ms: Date.now() - t0, ok: true, resultCount: ids.length });
      if (ids.length >= limit) {
        this.gap({ kind: "truncated", runId, query: traceql, evidenceUrl, detail: `search hit the ${limit}-trace bound; more matching traces exist` });
      }
      return ids;
    } catch (e) {
      this.remember({ backend: this.backend, signal: this.signal, runId, query: traceql, apiUrl, evidenceUrl, atMs: t0, ms: Date.now() - t0, ok: false });
      this.failed(runId, traceql, e, evidenceUrl, { startMs: run.startMs, endMs: run.endMs });
      return null;
    }
  }

  private async fetchTrace(runId: string, run: RunWindow, storedTraceId: string): Promise<LiveSpan[]> {
    const startS = Math.floor((run.startMs - this.cfg.searchPadMs) / 1000);
    const endS = Math.ceil((run.endMs + this.cfg.searchPadMs) / 1000);
    const apiUrl = `${this.cfg.tempoUrl}/api/traces/${storedTraceId}?start=${startS}&end=${endS}`;
    const query = `trace:${storedTraceId}`;
    const evidenceUrl = grafanaExplore(this.cfg.grafanaUrl, "tempo", storedTraceId, startS * 1000, endS * 1000);
    const t0 = Date.now();
    let body: TempoTrace;
    try {
      const res = await this.http.request(apiUrl, { headers: { Accept: "application/json" } });
      body = (await res.json()) as TempoTrace;
    } catch (e) {
      if ((e as { status?: number }).status === 404) {
        this.remember({ backend: this.backend, signal: this.signal, runId, query, apiUrl, evidenceUrl, atMs: t0, ms: Date.now() - t0, ok: true, resultCount: 0 });
        return [];
      }
      this.remember({ backend: this.backend, signal: this.signal, runId, query, apiUrl, evidenceUrl, atMs: t0, ms: Date.now() - t0, ok: false });
      this.failed(runId, query, e, evidenceUrl);
      return [];
    }
    const spans: LiveSpan[] = [];
    for (const b of body.batches ?? body.trace?.resourceSpans ?? []) {
      const res = fromOtlpAttrs(b.resource?.attributes);
      if (res["ops.run"] !== undefined && res["ops.run"] !== run.key) continue; // another run's copy
      for (const ss of b.scopeSpans ?? []) for (const s of ss.spans ?? []) spans.push(toSpan(s, res));
    }
    this.remember({ backend: this.backend, signal: this.signal, runId, query, apiUrl, evidenceUrl, atMs: t0, ms: Date.now() - t0, ok: true, resultCount: spans.length });
    // Parent links that do not resolve inside the trace: broken traceparent or split sampling.
    const present = new Set(spans.map((s) => s.spanId));
    for (const s of spans) {
      if (s.parentSpanId && !present.has(s.parentSpanId)) {
        this.gap({
          kind: "orphan_span",
          runId,
          key: s.traceId,
          query,
          evidenceUrl,
          detail: `span ${s.id} (${s.service} ${s.spanKind}) names parent ${s.parentSpanId}, which is not in trace ${s.storedTraceId}: broken traceparent or a split tail-sampling decision`,
        });
      }
    }
    return spans;
  }

  private async labelDegraded(runId: string, query: string) {
    const status = await this.pipeline?.status().catch(() => undefined);
    if (status?.degraded) this.gap({ kind: "collector_outage", runId, query, detail: status.label, window: { startMs: status.downSinceMs ?? Date.now(), endMs: Date.now() } });
  }
}

function toSpan(s: TempoSpan, res: Record<string, AttrValue>): LiveSpan {
  const attrs = fromOtlpAttrs(s.attributes);
  const storedTraceId = idToHex(s.traceId, 16) ?? s.traceId;
  const storedSpanId = idToHex(s.spanId, 8) ?? s.spanId;
  const parentHex = idToHex(s.parentSpanId, 8);
  const status = attrs["http.response.status_code"] ?? attrs["http.status_code"];
  const domainAttrs: Record<string, AttrValue> = {};
  for (const [k, v] of Object.entries(attrs)) if (!k.startsWith("ops.")) domainAttrs[k] = v;
  return {
    id: String(attrs["ops.span.id"] ?? storedSpanId),
    traceId: String(attrs["ops.orig_trace_id"] ?? storedTraceId),
    spanId: String(attrs["ops.orig_span_id"] ?? storedSpanId),
    parentSpanId: attrs["ops.orig_parent_span_id"] !== undefined ? String(attrs["ops.orig_parent_span_id"]) : (parentHex ?? null),
    service: String(res["service.name"] ?? "unknown"),
    spanKind: KIND[String(s.kind ?? "")] ?? "INTERNAL",
    statusCode: status === undefined ? undefined : Number(status),
    attributes: domainAttrs,
    storedTraceId,
    storedSpanId,
    startMs: s.startTimeUnixNano ? Number(BigInt(s.startTimeUnixNano) / BigInt(1_000_000)) : undefined,
    endMs: s.endTimeUnixNano ? Number(BigInt(s.endTimeUnixNano) / BigInt(1_000_000)) : undefined,
    name: s.name,
  };
}

function strip(s: LiveSpan): TraceSpan {
  return { id: s.id, traceId: s.traceId, spanId: s.spanId, parentSpanId: s.parentSpanId, service: s.service, spanKind: s.spanKind, statusCode: s.statusCode, attributes: s.attributes };
}
