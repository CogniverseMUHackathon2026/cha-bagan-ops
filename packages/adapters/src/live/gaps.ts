// Gaps: every failed query or failed join is reported as an explicit object, never as an empty list
// that looks like "zero". The ports return arrays; the gaps travel next to them (GapRecorder) and a
// backend that cannot answer raises TelemetryDegradedError instead of returning [].

export type TelemetrySignal = "metrics" | "logs" | "traces" | "pipeline";

export type GapKind =
  | "backend_unavailable" // the backend did not answer (timeout, connection refused, 5xx)
  | "circuit_open" // the breaker is open: we did not even try (bounded load during an outage)
  | "query_budget_exhausted" // bounded query load: the adapter refused to add more load
  | "collector_outage" // the OpenTelemetry Collector was down during (part of) the window
  | "no_data" // the backend answered but holds nothing for this run/filter
  | "truncated" // a result limit was hit; more data exists than was returned
  | "join_failed" // a join key (trace_id, x-request-id, exemplar) did not resolve on the other signal
  | "orphan_span" // a span's parent is not in its trace (broken traceparent or split sampling)
  | "trace_incomplete" // a trace referenced by evidence is missing spans/services
  | "exemplar_missing"; // the metric has no exemplars, so metric -> trace cannot be joined directly

export interface TelemetryGap {
  kind: GapKind;
  signal: TelemetrySignal;
  backend: string;
  runId: string;
  detail: string;
  query?: string;
  /** A link that opens the real query (Prometheus graph, Grafana Explore, Tempo API). */
  evidenceUrl?: string;
  window?: { startMs: number; endMs: number };
  key?: string; // the join key that failed (trace id, request id, ...)
  atMs: number;
}

export class TelemetryDegradedError extends Error {
  readonly degraded = true;
  constructor(readonly gap: TelemetryGap) {
    super(`telemetry degraded (${gap.signal}/${gap.backend}): ${gap.kind}: ${gap.detail}`);
    this.name = "TelemetryDegradedError";
  }
}

/** Bounded in-memory log of gaps, newest last. Shared by the three live adapters. */
export class GapRecorder {
  private items: TelemetryGap[] = [];
  private listeners: Array<(g: TelemetryGap) => void> = [];

  constructor(private readonly max = 500) {}

  record(g: Omit<TelemetryGap, "atMs"> & { atMs?: number }): TelemetryGap {
    const gap: TelemetryGap = { ...g, atMs: g.atMs ?? Date.now() };
    // Collapse exact repeats (same kind/backend/run/key/detail) so polling does not flood the log.
    const dup = this.items.findIndex(
      (x) => x.kind === gap.kind && x.backend === gap.backend && x.runId === gap.runId && x.key === gap.key && x.detail === gap.detail,
    );
    if (dup >= 0) this.items.splice(dup, 1);
    this.items.push(gap);
    if (this.items.length > this.max) this.items.shift();
    for (const l of this.listeners) l(gap);
    return gap;
  }

  list(filter: { runId?: string; signal?: TelemetrySignal; sinceMs?: number } = {}): TelemetryGap[] {
    return this.items.filter(
      (g) =>
        (filter.runId === undefined || g.runId === filter.runId) &&
        (filter.signal === undefined || g.signal === filter.signal) &&
        (filter.sinceMs === undefined || g.atMs >= filter.sinceMs),
    );
  }

  onGap(fn: (g: TelemetryGap) => void) {
    this.listeners.push(fn);
  }

  clear() {
    this.items = [];
  }
}
