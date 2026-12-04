// The run telemetry reader (apps/web/src/server/telemetry/read.ts): analysis, health and the console read
// metrics, logs and traces through ctx.telemetry's ports. Fixture mode must be a pure pass-through; live mode
// must fail over per signal to the Postgres copy and SAY so (Section 14C), carry live gaps into the
// attribution's unknowns / missing evidence, and stop (read-only) when both paths fail.

import { describe, expect, it } from "vitest";
import type { AttributionResult, LogLine, MetricSample, TraceSpan } from "@ops/core";
import { GapRecorder, TelemetryDegradedError, type LiveTelemetry, type TelemetryGap } from "@ops/adapters";
import { readRunTelemetry, TelemetryUnavailableError, withTelemetryGaps } from "../../apps/web/src/server/telemetry/read";
import type { TelemetrySelection } from "../../apps/web/src/server/telemetry/select";

const RUN = { id: "RUN-A-1", windowStartMs: 1_000_000, windowEndMs: 1_600_000 };
const M: MetricSample[] = [{ id: "MET-1", name: "envoy_cluster_upstream_cx_overflow", labels: { service: "payments-api" }, windowStartMs: 1_000_000, windowEndMs: 1_600_000, value: 812 }];
const L: LogLine[] = [{ id: "LOG-1", tsMs: 1_200_000, service: "payments-api", level: "error", message: "upstream overflow", traceId: "t1" }];
const S: TraceSpan[] = [{ id: "SPN-1", traceId: "t1", spanId: "s1", parentSpanId: null, service: "payments-api", spanKind: "CLIENT", statusCode: 503, attributes: {} }];

function store(m = M, l = L, s = S, fail = false) {
  const guard = <T>(v: T) => (fail ? Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })) : Promise.resolve(v));
  return {
    querySeries: async () => guard(m),
    queryLogs: async () => guard(l),
    getTrace: async () => guard(s),
    querySpans: async () => guard(s),
  };
}

function fixtureSel(): TelemetrySelection {
  const st = store();
  return { name: "fixture", metrics: st, logs: st, traces: st, status: async () => ({ adapter: "fixture", degraded: false, label: "" }) };
}

/** A live selection whose ports are scripted; gaps go to a real GapRecorder like the adapters'. */
function liveSel(opts: {
  metrics?: () => Promise<MetricSample[]>;
  logs?: () => Promise<LogLine[]>;
  spans?: () => Promise<TraceSpan[]>;
  gaps?: Array<Omit<TelemetryGap, "atMs" | "runId">>;
  collector?: { degraded: boolean; downSinceMs?: number };
  backupFails?: boolean;
}): TelemetrySelection {
  const gaps = new GapRecorder();
  const record = () => {
    for (const g of opts.gaps ?? []) gaps.record({ ...g, runId: RUN.id });
  };
  const adapter = { recentQueries: () => [] };
  const live = {
    gaps,
    pipeline: {
      status: async () => ({
        collector: opts.collector?.degraded ? "down" : "up",
        checkedAtMs: Date.now(),
        downSinceMs: opts.collector?.downSinceMs,
        detail: "",
        degraded: !!opts.collector?.degraded,
        label: opts.collector?.degraded ? "DEGRADED: OpenTelemetry Collector down" : "telemetry pipeline healthy",
      }),
    },
    metrics: adapter,
    logs: adapter,
    traces: adapter,
  } as unknown as LiveTelemetry;
  const ports = {
    querySeries: async () => {
      record();
      return (opts.metrics ?? (async () => M))();
    },
    queryLogs: async () => (opts.logs ?? (async () => L))(),
    getTrace: async () => S,
    querySpans: async () => (opts.spans ?? (async () => S))(),
  };
  return { name: "live", metrics: ports, logs: ports, traces: ports, live, fallback: store(M, L, S, opts.backupFails), status: async () => ({ adapter: "live", degraded: false, label: "" }) };
}

const degradedError = () =>
  new TelemetryDegradedError({ kind: "circuit_open", signal: "metrics", backend: "prometheus", runId: RUN.id, detail: "breaker open", atMs: Date.now() });

describe("run telemetry reader", () => {
  it("fixture mode: a pass-through of the fixture ports, no gaps, not degraded", async () => {
    const r = await readRunTelemetry({ telemetry: fixtureSel(), observations: store([], [], []) }, RUN);
    expect(r.metrics).toBe(M);
    expect(r.logs).toBe(L);
    expect(r.spans).toBe(S);
    expect(r.source.adapter).toBe("fixture");
    expect(r.source.degraded).toBe(false);
    expect(r.source.signals.map((s) => s.servedBy)).toEqual(["fixture", "fixture", "fixture"]);
    expect(r.source.gaps).toEqual([]);
  });

  it("fixture mode leaves the attribution untouched", async () => {
    const r = await readRunTelemetry({ telemetry: fixtureSel(), observations: store() }, RUN);
    const a = { unknowns: ["u"], missingEvidence: [] } as unknown as AttributionResult;
    expect(withTelemetryGaps(a, r.source)).toBe(a);
  });

  it("live mode, healthy: rows come from the live ports", async () => {
    const r = await readRunTelemetry({ telemetry: liveSel({}), observations: store([], [], []) }, RUN);
    expect(r.metrics).toEqual(M);
    expect(r.source.signals.every((s) => s.servedBy === "live")).toBe(true);
    expect(r.source.degraded).toBe(false);
    expect(r.source.label).toMatch(/^live telemetry: metrics from Prometheus, logs from Loki, traces from Tempo/);
  });

  it("live backend degraded (breaker open): fails over to the Postgres copy and says so", async () => {
    const r = await readRunTelemetry(
      {
        telemetry: liveSel({
          metrics: async () => {
            throw degradedError();
          },
        }),
        observations: store(),
      },
      RUN,
    );
    expect(r.metrics).toEqual(M); // served by the backup path
    const m = r.source.signals.find((s) => s.signal === "metrics")!;
    expect(m.servedBy).toBe("fallback");
    expect(m.backend).toBe("postgres");
    expect(r.source.degraded).toBe(true);
    expect(r.source.label).toMatch(/^telemetry degraded: reading metrics from the Postgres copy/);
    expect(r.source.signals.find((s) => s.signal === "logs")!.servedBy).toBe("live");
    const a = withTelemetryGaps({ unknowns: [], missingEvidence: [] } as unknown as AttributionResult, r.source);
    expect(a.missingEvidence.join("\n")).toMatch(/live metrics from Prometheus: .*read from the Postgres copy/);
  });

  it("a live answer with no data is unknown, not zero: the backup path serves the signal", async () => {
    const r = await readRunTelemetry({ telemetry: liveSel({ spans: async () => [] }), observations: store() }, RUN);
    expect(r.spans).toEqual(S);
    expect(r.source.signals.find((s) => s.signal === "traces")!.reason).toMatch(/no_data/);
    expect(r.source.degraded).toBe(true);
  });

  it("partial live evidence keeps the live rows and lists the gaps as attribution unknowns", async () => {
    const r = await readRunTelemetry(
      {
        telemetry: liveSel({ gaps: [{ kind: "orphan_span", signal: "metrics", backend: "tempo", detail: "span SPN-9 names a parent not in the trace" }] }),
        observations: store([], [], []),
      },
      RUN,
    );
    expect(r.source.signals.every((s) => s.servedBy === "live")).toBe(true);
    expect(r.source.gaps.map((g) => g.kind)).toContain("orphan_span");
    const a = withTelemetryGaps({ unknowns: ["x"], missingEvidence: [] } as unknown as AttributionResult, r.source);
    expect(a.unknowns).toEqual(["x", expect.stringMatching(/telemetry gap \(metrics\/tempo\) orphan_span/)]);
  });

  it("collector down after the run's window: live rows kept, flagged degraded", async () => {
    const r = await readRunTelemetry({ telemetry: liveSel({ collector: { degraded: true, downSinceMs: RUN.windowEndMs + 3_600_000 } }), observations: store([], [], []) }, RUN);
    expect(r.source.signals.every((s) => s.servedBy === "live")).toBe(true);
    expect(r.source.degraded).toBe(true);
    expect(r.source.label).toMatch(/^telemetry degraded: DEGRADED: OpenTelemetry Collector down/);
  });

  it("collector down inside the run's window: the live copy may be partial, so the backup path serves it", async () => {
    const r = await readRunTelemetry({ telemetry: liveSel({ collector: { degraded: true, downSinceMs: RUN.windowStartMs + 1000 } }), observations: store() }, RUN);
    expect(r.source.signals.every((s) => s.servedBy === "fallback")).toBe(true);
    expect(r.source.label).toMatch(/reading metrics, logs, traces from the Postgres copy/);
  });

  it("both paths down: analysis stops, read-only, the store's error code is kept", async () => {
    const err = await readRunTelemetry(
      {
        telemetry: liveSel({
          metrics: async () => {
            throw degradedError();
          },
          backupFails: true,
        }),
        observations: store(),
      },
      RUN,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(TelemetryUnavailableError);
    expect(err.readOnly).toBe(true);
    expect(err.code).toBe("ECONNREFUSED");
    expect(err.message).toMatch(/both paths .* read-only/);
  });
});
