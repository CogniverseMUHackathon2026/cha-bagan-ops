// Reads a run's metrics, logs and traces through ctx.telemetry's ports (MetricsQuery / LogQuery / TraceQuery),
// so TELEMETRY_ADAPTER=live genuinely drives the indicator, attribution and console.
//
// Failover (Section 14C, "independent paths"): in live mode each signal is read from its live backend
// (Prometheus / Loki / Tempo, fed through the OpenTelemetry Collector). When that path cannot answer
// (TelemetryDegradedError, breaker open, query budget spent, the backend holds nothing for the run, or the
// Collector is down during the run's window) the signal is read from the second, independent path: the
// Postgres copy the run was ingested into (the last-known source). The switch is automatic and it is SAID:
// `source.degraded` + `source.label` ("telemetry degraded: reading metrics from the Postgres copy ...") travel
// into the health JSON, the analysis and the console view. If both paths fail, analysis stops with
// TelemetryUnavailableError and the operator sees read-only mode.
//
// Gaps the live adapters record (no_data, collector_outage, orphan_span, trace_incomplete, truncated, ...) are
// returned with the rows, never folded into zeros; withTelemetryGaps() carries them into the attribution's
// unknowns / missing evidence.
//
// Fixture mode (default) reads the same ports on the Postgres store, so results are identical to the direct
// store reads it replaces, and no gap or label is added to the attribution.
//
// No OpenTelemetry imports here: this module is pure data plumbing and safe to load from tests and scripts.

import type { AttributionResult, LogLine, LogQuery, MetricSample, MetricsQuery, ScenarioRun, TraceQuery, TraceSpan } from "@ops/core";
import type { TelemetryGap } from "@ops/adapters";
import type { TelemetrySelection } from "./select";

export type TelemetrySignalName = "metrics" | "logs" | "traces";
const ALL_SIGNALS: TelemetrySignalName[] = ["metrics", "logs", "traces"];

const BACKEND: Record<TelemetrySignalName, string> = { metrics: "Prometheus", logs: "Loki", traces: "Tempo" };
const FALLBACK_NAME = "the Postgres copy (last-known source)";

/** Gap kinds that mean the live path could not answer at all: the backup path is used. */
const PATH_FAILED = new Set(["backend_unavailable", "circuit_open", "query_budget_exhausted"]);

export interface SignalSource {
  signal: TelemetrySignalName;
  /** Where the rows came from: the configured fixture store, the live backend, or the failover path. */
  servedBy: "fixture" | "live" | "fallback";
  /** "postgres", "prometheus", "loki" or "tempo". */
  backend: string;
  rows: number;
  degraded: boolean;
  /** Why the live path was not used (failover only). */
  reason?: string;
  /** What the rows can and cannot say (e.g. Tempo holds tail-sampled traces only). */
  note?: string;
}

export interface TelemetryGapView {
  kind: string;
  signal: string;
  backend: string;
  detail: string;
  query?: string;
  evidenceUrl?: string;
  key?: string;
}

export interface TelemetryEvidenceLink {
  signal: string;
  backend: string;
  query: string;
  evidenceUrl: string;
  ok: boolean;
  resultCount?: number;
}

/** Carried into the health JSON, the run analysis and the console view. */
export interface TelemetrySource {
  /** The configured adapter (TELEMETRY_ADAPTER). */
  adapter: "fixture" | "live";
  degraded: boolean;
  /** One line for a banner: "fixture telemetry ...", "live telemetry ...", or "telemetry degraded: reading X from Y ...". */
  label: string;
  /** Per-signal path actually used. */
  signals: SignalSource[];
  /** Live only: the Collector's state when the run was read. */
  pipeline?: { collector: string; degraded: boolean; label: string; downSinceMs?: number };
  /** Gaps recorded while reading this run (live only): unknown, never zero. */
  gaps: TelemetryGapView[];
  /** The live queries behind the rows (Grafana Explore links that open the real query). */
  evidenceLinks: TelemetryEvidenceLink[];
  /** Per-request rows have no live port (the replay keeps only the edge_requests_total counter): always the Postgres copy. */
  requests: { servedBy: "postgres"; note: string };
  readAtMs: number;
}

export interface TelemetryRead {
  metrics: MetricSample[];
  logs: LogLine[];
  spans: TraceSpan[];
  source: TelemetrySource;
}

/** Both paths failed: analysis stops and the console is read-only (Section 14C, Figure 7). */
export class TelemetryUnavailableError extends Error {
  readonly readOnly = true;
  readonly code: string;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "TelemetryUnavailableError";
    // Keep the store's error code (e.g. ECONNREFUSED) so the HTTP layer reports it as unavailable, not a bug.
    this.code = (cause as { code?: string } | undefined)?.code ?? "TELEMETRY_UNAVAILABLE";
  }
}

type Ports = MetricsQuery & LogQuery & TraceQuery;

export interface TelemetryReader {
  telemetry: TelemetrySelection;
  /** The independent backup path (the Postgres copy of the run). */
  observations: Ports;
}

const TRACES_NOTE =
  "Tempo holds the Collector's tail-sampled traces (every error, 429-599 or slow trace, 10% of the rest): healthy traces may be absent by design, which is not a gap";
const REQUESTS_NOTE = "per-request rows are read from the Postgres copy (no live port carries them; the live edge_requests_total counter is their replayed aggregate)";

function query(ports: Ports, signal: TelemetrySignalName, runId: string): Promise<MetricSample[] | LogLine[] | TraceSpan[]> {
  if (signal === "metrics") return ports.querySeries(runId);
  if (signal === "logs") return ports.queryLogs(runId);
  return ports.querySpans(runId);
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Reads the requested signals of a run through ctx.telemetry, failing over per signal in live mode. */
export async function readRunTelemetry(
  ctx: TelemetryReader,
  run: Pick<ScenarioRun, "id" | "windowStartMs" | "windowEndMs">,
  signals: TelemetrySignalName[] = ALL_SIGNALS,
): Promise<TelemetryRead> {
  const t = ctx.telemetry;
  const readAtMs = Date.now();
  const out: Record<TelemetrySignalName, unknown[]> = { metrics: [], logs: [], traces: [] };

  if (t.name !== "live" || !t.live) {
    const ports: Ports = { querySeries: (r, f) => t.metrics.querySeries(r, f), queryLogs: (r, f) => t.logs.queryLogs(r, f), getTrace: (r, id) => t.traces.getTrace(r, id), querySpans: (r, f) => t.traces.querySpans(r, f) };
    const rows = await Promise.all(signals.map((s) => query(ports, s, run.id)));
    signals.forEach((s, i) => (out[s] = rows[i]));
    return {
      metrics: out.metrics as MetricSample[],
      logs: out.logs as LogLine[],
      spans: out.traces as TraceSpan[],
      source: {
        adapter: "fixture",
        degraded: false,
        label: "fixture telemetry (Postgres copy of the scenario)",
        signals: signals.map((s, i) => ({ signal: s, servedBy: "fixture", backend: "postgres", rows: rows[i].length, degraded: false })),
        gaps: [],
        evidenceLinks: [],
        requests: { servedBy: "postgres", note: REQUESTS_NOTE },
        readAtMs,
      },
    };
  }

  const live = t.live;
  const pipeline = await live.pipeline.status().catch(() => undefined);
  // A Collector outage that began before the run's window ended means the live copy of this run may be partial.
  const outageHitsWindow = !!pipeline?.degraded && (pipeline.downSinceMs ?? readAtMs) <= run.windowEndMs + 60_000;
  // An outage that is already over can still have fallen inside the window (the Collector is back, the hole is not
  // filled). Prometheus scrapes the Collector directly, so up{job="otel-collector"} is the record. Unknown history
  // (null) or an unreachable Prometheus changes nothing; an outage on record is treated like a current one.
  let pastOutage: string | undefined;
  if (!outageHitsWindow && typeof live.pipeline.outages === "function") {
    const intervals = await live.pipeline.outages(run.windowStartMs, run.windowEndMs + 60_000).catch(() => null);
    const hit = intervals?.find((o) => o.startMs <= run.windowEndMs + 60_000 && o.endMs >= run.windowStartMs);
    if (hit) {
      const s = Math.round((hit.endMs - hit.startMs) / 1000);
      pastOutage = `the OpenTelemetry Collector was down ${new Date(hit.startMs).toISOString()} .. ${new Date(hit.endMs).toISOString()} (${s} s, ${hit.evidence}), inside this run's window: the live copy may be partial`;
      live.gaps.record({ kind: "collector_outage", signal: "pipeline", backend: "otel-collector", runId: run.id, detail: `${pastOutage} (a gap, not zero)`, window: { startMs: hit.startMs, endMs: hit.endMs } });
    }
  }

  const livePorts: Ports = { querySeries: (r, f) => t.metrics.querySeries(r, f), queryLogs: (r, f) => t.logs.queryLogs(r, f), getTrace: (r, id) => t.traces.getTrace(r, id), querySpans: (r, f) => t.traces.querySpans(r, f) };
  const backup: Ports = t.fallback ?? ctx.observations;

  const results = await Promise.all(
    signals.map(async (signal): Promise<{ rows: unknown[]; src: SignalSource }> => {
      const t0 = Date.now();
      let rows: unknown[] = [];
      let error: unknown;
      try {
        rows = await query(livePorts, signal, run.id);
      } catch (e) {
        error = e;
      }
      const gaps = live.gaps.list({ runId: run.id, signal, sinceMs: t0 });
      const hard = gaps.find((g) => PATH_FAILED.has(g.kind));
      let reason: string | undefined;
      const errGap = (error as { gap?: TelemetryGap } | undefined)?.gap;
      if (errGap) reason = `${BACKEND[signal]} could not answer (${errGap.kind})`;
      else if (error) reason = `${BACKEND[signal]} could not answer: ${msg(error)}`;
      else if (hard) reason = `${BACKEND[signal]} could not answer (${hard.kind})`;
      else if (rows.length === 0) reason = `${BACKEND[signal]} holds no ${signal} for this run (no_data: not replayed, or lost in the pipeline)`;
      else if (outageHitsWindow) reason = `the OpenTelemetry Collector is down since ${new Date(pipeline!.downSinceMs ?? readAtMs).toISOString()}, inside this run's window: the live copy may be partial`;
      else if (pastOutage) reason = pastOutage;

      const liveBackend = BACKEND[signal].toLowerCase();
      if (!reason) return { rows, src: { signal, servedBy: "live", backend: liveBackend, rows: rows.length, degraded: false, note: signal === "traces" ? TRACES_NOTE : undefined } };
      try {
        const fb = await query(backup, signal, run.id);
        return { rows: fb, src: { signal, servedBy: "fallback", backend: "postgres", rows: fb.length, degraded: true, reason } };
      } catch (e) {
        throw new TelemetryUnavailableError(
          `telemetry unavailable on both paths for ${signal} of run ${run.id} (live: ${reason}; backup: ${msg(e)}): analysis stopped, the console is read-only`,
          e,
        );
      }
    }),
  );
  results.forEach((r, i) => (out[signals[i]] = r.rows));
  const srcs = results.map((r) => r.src);

  const gaps = live.gaps
    .list({ runId: run.id, sinceMs: readAtMs })
    .filter((g) => g.signal === "pipeline" || signals.includes(g.signal as TelemetrySignalName))
    .map(gapView);
  const evidenceLinks: TelemetryEvidenceLink[] = [live.metrics, live.logs, live.traces]
    .flatMap((a) => a.recentQueries(run.id, 10))
    .filter((q) => q.atMs >= readAtMs)
    .map((q) => ({ signal: q.signal, backend: q.backend, query: q.query, evidenceUrl: q.evidenceUrl, ok: q.ok, resultCount: q.resultCount }));

  const failed = srcs.filter((s) => s.servedBy === "fallback");
  const served = srcs.filter((s) => s.servedBy === "live").map((s) => `${s.signal} from ${BACKEND[s.signal]}`);
  const degraded = failed.length > 0 || !!pipeline?.degraded;
  let label: string;
  if (failed.length) {
    label =
      `telemetry degraded: reading ${failed.map((s) => s.signal).join(", ")} from ${FALLBACK_NAME}` +
      ` (${failed.map((s) => s.reason).join("; ")})` +
      (served.length ? `; ${served.join(", ")}` : "");
  } else if (pipeline?.degraded) {
    label = `telemetry degraded: ${pipeline.label}; reading ${served.join(", ")} (this run's window precedes the outage, so its data is complete)`;
  } else {
    label = `live telemetry: ${served.join(", ")}`;
  }

  return {
    metrics: out.metrics as MetricSample[],
    logs: out.logs as LogLine[],
    spans: out.traces as TraceSpan[],
    source: {
      adapter: "live",
      degraded,
      label,
      signals: srcs,
      pipeline: pipeline ? { collector: pipeline.collector, degraded: pipeline.degraded, label: pipeline.label, downSinceMs: pipeline.downSinceMs } : undefined,
      gaps,
      evidenceLinks,
      requests: { servedBy: "postgres", note: REQUESTS_NOTE },
      readAtMs,
    },
  };
}

function gapView(g: TelemetryGap): TelemetryGapView {
  return { kind: g.kind, signal: g.signal, backend: g.backend, detail: g.detail, query: g.query, evidenceUrl: g.evidenceUrl, key: g.key };
}

/** Merges two sources (e.g. health read only metrics, analysis read all three): the wider read wins per signal. */
export function mergeSources(a: TelemetrySource, b: TelemetrySource): TelemetrySource {
  const bySignal = new Map(a.signals.map((s) => [s.signal, s]));
  for (const s of b.signals) bySignal.set(s.signal, s);
  return { ...b, signals: [...bySignal.values()], degraded: a.degraded || b.degraded };
}

/**
 * Carries the read's gaps and failovers into the attribution's unknowns and missing evidence (live mode only),
 * so a gap is reported as unknown, never as zero. Fixture mode returns the attribution unchanged.
 */
export function withTelemetryGaps(attribution: AttributionResult, source: TelemetrySource): AttributionResult {
  if (source.adapter !== "live") return attribution;
  const unknowns: string[] = [];
  const missing: string[] = [];
  for (const s of source.signals) {
    if (s.servedBy === "fallback") missing.push(`live ${s.signal} from ${BACKEND[s.signal]}: ${s.reason}; read from ${FALLBACK_NAME} instead`);
  }
  const fellBack = new Set(source.signals.filter((s) => s.servedBy === "fallback").map((s) => s.signal as string));
  const seen = new Set<string>();
  for (const g of source.gaps) {
    // Path failures and empties on a signal that failed over are already explained by the failover line.
    if (fellBack.has(g.signal) && (PATH_FAILED.has(g.kind) || g.kind === "no_data")) continue;
    // A Collector outage is one fact about the pipeline, whichever backend reported it.
    const line = g.kind === "collector_outage" ? `telemetry gap (pipeline) collector_outage: ${g.detail}` : `telemetry gap (${g.signal}/${g.backend}) ${g.kind}: ${g.detail}`;
    if (seen.has(line)) continue;
    seen.add(line);
    if (g.kind === "no_data" || PATH_FAILED.has(g.kind) || g.kind === "collector_outage") missing.push(line);
    else unknowns.push(line);
  }
  if (!unknowns.length && !missing.length) return attribution;
  return { ...attribution, unknowns: [...attribution.unknowns, ...unknowns], missingEvidence: [...attribution.missingEvidence, ...missing] };
}
