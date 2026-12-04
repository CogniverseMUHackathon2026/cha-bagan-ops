// Fixture -> OTLP replay plan. Turns a scenario's request observations, metric series, log lines
// and trace spans into OTLP/JSON batches for the Collector, tagged with an ops.run key.
//
// Faithful by default: every record keeps its original timestamp and id, so replaying the same run
// twice is idempotent in all three backends. Optional switches inject the three R7 pipeline faults:
//   brokenTraceparent  downstream spans start a new trace id (the traceparent header was mangled)
//   splitTailSampler   half of each multi-span trace is dropped, as if a second collector replica
//                      without trace-id-aware load balancing sampled it independently (simulated)
//   droppedExemplars   the edge counters are sent without exemplars (metric -> trace join lost)
// Live mode shifts the whole scenario onto the wall clock (so alerts can fire and clear).

import type { LogLine, RequestObservation, TraceSpan } from "@ops/core";
import type { ScenarioData } from "../fixtures/loadScenario";
import { ns, otlpAttrs, runSpanId, runTraceId, severityNumber, SPAN_KIND, type AttrValue, type Signal } from "./otlp";

export interface ReplayFaults {
  brokenTraceparent?: boolean;
  splitTailSampler?: boolean;
  droppedExemplars?: boolean;
}

export interface ReplayOptions {
  runKey: string;
  faults?: ReplayFaults;
  /** Added to every timestamp (live mode: now - window start). */
  timeShiftMs?: number;
  /** Live mode: compress the timeline by this factor (5 = a 5-minute window replays in 1 minute). */
  timeScale?: number;
  /** Resolution of the cumulative edge request counters. */
  bucketMs?: number;
}

export interface ReplayBatch {
  signal: Signal;
  /** Original-timeline instant at which this batch "happens" (live mode sends it then). */
  atMs: number;
  /** The same instant on the emitted (possibly shifted/compressed) timeline. */
  sendAtMs: number;
  records: number;
  body: unknown;
  note: string;
}

export interface ReplayManifest {
  runKey: string;
  scenarioId: string;
  window: { startMs: number; endMs: number; shiftedStartMs: number; shiftedEndMs: number };
  faults: ReplayFaults;
  expected: {
    requests: number;
    errorRequests: number;
    requestSeries: number;
    metricSeries: number;
    logs: number;
    spans: number;
    traces: number;
    errorTraceIds: string[];
    nonErrorTraceIds: string[];
    exemplars: number;
  };
  injected: {
    brokenSpans: Array<{ id: string; traceId: string; newStoredTraceId: string }>;
    droppedSpans: Array<{ id: string; traceId: string }>;
    exemplarsDropped: number;
  };
  /** request id -> fixture trace id, from log lines that name both (the x-request-id join). */
  requestTraceLinks: Record<string, string>;
}

const RID = /rq-[0-9a-f]{6,}/i;

export function buildReplay(sc: ScenarioData, opts: ReplayOptions): { batches: ReplayBatch[]; manifest: ReplayManifest } {
  const shift = opts.timeShiftMs ?? 0;
  const bucketMs = opts.bucketMs ?? 10_000;
  const faults = opts.faults ?? {};
  const run = opts.runKey;
  const scale = opts.timeScale && opts.timeScale > 0 ? opts.timeScale : 1;
  const T = (ms: number) => Math.round(sc.windowStartMs + (ms - sc.windowStartMs) / scale + shift);
  const batches: ReplayBatch[] = [];

  // ---------- x-request-id <-> trace id links (from logs) ----------
  const ridToTrace: Record<string, string> = {};
  for (const l of sc.logs) {
    const rid = l.message.match(RID)?.[0];
    if (rid && l.traceId) ridToTrace[rid] = l.traceId;
  }

  // ---------- spans: times, faults ----------
  const traceIds = [...new Set(sc.spans.map((s) => s.traceId))];
  const isErrorSpan = (s: TraceSpan) => (s.statusCode ?? 0) >= 429 || Number(s.attributes["http.response.status_code"] ?? s.attributes["http.status_code"] ?? 0) >= 429;
  const errorTraceIds = traceIds.filter((t) => sc.spans.some((s) => s.traceId === t && isErrorSpan(s)));
  const traceBase = new Map<string, number>();
  traceIds.forEach((t, i) => {
    const logTs = sc.logs.filter((l) => l.traceId === t).map((l) => l.tsMs);
    traceBase.set(t, logTs.length ? Math.min(...logTs) - 50 : sc.windowStartMs + (i + 1) * 1000);
  });

  const brokenSpans: ReplayManifest["injected"]["brokenSpans"] = [];
  const droppedSpans: ReplayManifest["injected"]["droppedSpans"] = [];
  const spanOut: Array<{ s: TraceSpan; storedTrace: string; keepOrigTrace: boolean; startMs: number; endMs: number }> = [];
  for (const t of traceIds) {
    const spans = sc.spans.filter((s) => s.traceId === t);
    const byId = new Map(spans.map((s) => [s.spanId, s]));
    const depth = (s: TraceSpan): number => {
      let d = 0;
      let cur: TraceSpan | undefined = s;
      while (cur?.parentSpanId && byId.has(cur.parentSpanId) && d < 20) {
        cur = byId.get(cur.parentSpanId);
        d++;
      }
      return d;
    };
    const ordered = [...spans].sort((a, b) => depth(a) - depth(b));
    const root = ordered[0];
    ordered.forEach((s, idx) => {
      if (faults.splitTailSampler && spans.length > 1 && idx % 2 === 1) {
        droppedSpans.push({ id: s.id, traceId: t });
        return;
      }
      const d = depth(s);
      const base = traceBase.get(t)!;
      const startMs = base + d * 2;
      const endMs = base + 40 - d * 2;
      let storedTrace = runTraceId(run, t);
      let keepOrigTrace = true;
      if (faults.brokenTraceparent && spans.length > 1 && d > 0 && s.service !== root.service) {
        storedTrace = runTraceId(run, `${t}#broken-traceparent`);
        keepOrigTrace = false;
        brokenSpans.push({ id: s.id, traceId: t, newStoredTraceId: storedTrace });
      } else if (faults.brokenTraceparent && spans.length > 1 && d > 0) {
        // Same-service children follow their (re-rooted) parent if it was broken.
        const parentBroken = brokenSpans.some((b) => b.id === byId.get(s.parentSpanId ?? "")?.id);
        if (parentBroken) {
          storedTrace = runTraceId(run, `${t}#broken-traceparent`);
          keepOrigTrace = false;
          brokenSpans.push({ id: s.id, traceId: t, newStoredTraceId: storedTrace });
        }
      }
      spanOut.push({ s, storedTrace, keepOrigTrace, startMs, endMs });
    });
  }

  // ---------- requests -> cumulative edge counters (+ exemplars) ----------
  const seriesKey = (r: RequestObservation) =>
    JSON.stringify({
      service: r.service,
      route: r.route,
      outcome: r.outcome,
      status_code: r.statusCode === undefined || r.statusCode === null ? "none" : String(r.statusCode),
      response_flags: r.responseFlags ?? "-",
      rollout: r.isCanary ? "canary" : "stable",
      mesh_rejected: String(r.meshRejected),
      attempt: String(r.attemptNumber),
    });
  const nBuckets = Math.max(1, Math.ceil((sc.windowEndMs - sc.windowStartMs) / bucketMs));
  const counts = new Map<string, number[]>(); // per series, per bucket (non-cumulative)
  const exemplarsBySeriesBucket = new Map<string, Array<{ r: RequestObservation; traceId: string }>>();
  let errorRequests = 0;
  for (const r of sc.requests) {
    const k = seriesKey(r);
    const b = Math.min(nBuckets - 1, Math.max(0, Math.floor((r.tsMs - sc.windowStartMs) / bucketMs)));
    if (!counts.has(k)) counts.set(k, new Array(nBuckets).fill(0));
    counts.get(k)![b]++;
    if (r.outcome === "error") errorRequests++;
    const linked = r.requestId ? ridToTrace[r.requestId] : undefined;
    if (linked && r.outcome === "error") {
      const ek = `${k}|${b}`;
      if (!exemplarsBySeriesBucket.has(ek)) exemplarsBySeriesBucket.set(ek, []);
      exemplarsBySeriesBucket.get(ek)!.push({ r, traceId: linked });
    }
  }
  let exemplarCount = 0;
  let exemplarsDropped = 0;
  const firstBucket = new Map<string, number>();
  for (const [k, arr] of counts) firstBucket.set(k, arr.findIndex((c) => c > 0));
  const cumulative = new Map<string, number>();
  for (let b = 0; b < nBuckets; b++) {
    const pointMs = Math.min(sc.windowEndMs, sc.windowStartMs + (b + 1) * bucketMs);
    const dataPoints: unknown[] = [];
    for (const [k, arr] of counts) {
      if (b < firstBucket.get(k)!) continue;
      const total = (cumulative.get(k) ?? 0) + arr[b];
      cumulative.set(k, total);
      const ex = exemplarsBySeriesBucket.get(`${k}|${b}`) ?? [];
      if (faults.droppedExemplars) exemplarsDropped += ex.length;
      const exemplars = faults.droppedExemplars
        ? []
        : ex.map(({ r, traceId }) => {
            exemplarCount++;
            const rootSpan = sc.spans.find((s) => s.traceId === traceId && !s.parentSpanId);
            return {
              timeUnixNano: ns(T(r.tsMs)),
              asDouble: 1,
              traceId: runTraceId(run, traceId),
              ...(rootSpan ? { spanId: runSpanId(run, rootSpan.spanId) } : {}),
              filteredAttributes: otlpAttrs({ request_id: r.requestId }),
            };
          });
      dataPoints.push({
        asDouble: total,
        startTimeUnixNano: ns(T(sc.windowStartMs)),
        timeUnixNano: ns(T(pointMs)),
        attributes: otlpAttrs({ ...(JSON.parse(k) as Record<string, string>), ops_run: run, ops_kind: "requests" }),
        ...(exemplars.length ? { exemplars } : {}),
      });
    }
    if (dataPoints.length === 0) continue;
    batches.push({
      signal: "metrics",
      atMs: pointMs,
      sendAtMs: 0,
      records: dataPoints.length,
      note: `edge_requests_total bucket ${b + 1}/${nBuckets}`,
      body: {
        resourceMetrics: [
          {
            resource: { attributes: otlpAttrs({ "service.name": "gateway-edge", "telemetry.source": "fixture-replay" }) },
            scopeMetrics: [
              {
                scope: { name: "cha-bagan.replay" },
                metrics: [{ name: "edge_requests_total", description: "Edge request observations (replayed fixture)", sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints } }],
              },
            ],
          },
        ],
      },
    });
  }

  // ---------- metric series -> gauges (value over [window_start, window_end]) ----------
  const byReporter = new Map<string, unknown[]>();
  for (const m of sc.metrics) {
    const labels: Record<string, AttrValue> = {};
    for (const [k, v] of Object.entries(m.labels)) labels[k === "job" ? "ops_orig_job" : k === "instance" ? "ops_orig_instance" : k] = v;
    const reporter = String(m.labels.reporter ?? "mesh-telemetry");
    const metric = {
      name: m.name,
      gauge: {
        dataPoints: [
          {
            asDouble: m.value,
            startTimeUnixNano: ns(T(m.windowStartMs)),
            timeUnixNano: ns(T(m.windowEndMs)),
            attributes: otlpAttrs({ ...labels, ops_run: run, ops_kind: "series", ops_metric_id: m.id, ops_window_start_ms: String(T(m.windowStartMs)) }),
          },
        ],
      },
    };
    if (!byReporter.has(reporter)) byReporter.set(reporter, []);
    byReporter.get(reporter)!.push(metric);
  }
  for (const [reporter, metrics] of byReporter) {
    batches.push({
      signal: "metrics",
      atMs: sc.windowEndMs,
      sendAtMs: 0,
      records: metrics.length,
      note: `metric_series from ${reporter}`,
      body: {
        resourceMetrics: [
          {
            resource: { attributes: otlpAttrs({ "service.name": reporter, "telemetry.source": "fixture-replay" }) },
            scopeMetrics: [{ scope: { name: "cha-bagan.replay" }, metrics }],
          },
        ],
      },
    });
  }

  // ---------- logs ----------
  for (const l of [...sc.logs].sort((a, b) => a.tsMs - b.tsMs)) batches.push(logBatch(l, run, T));

  // ---------- spans (one batch per trace, per service resource) ----------
  for (const t of traceIds) {
    const group = spanOut.filter((x) => x.s.traceId === t);
    if (group.length === 0) continue;
    const services = [...new Set(group.map((x) => x.s.service))];
    batches.push({
      signal: "traces",
      atMs: traceBase.get(t)!,
      sendAtMs: 0,
      records: group.length,
      note: `trace ${t}`,
      body: {
        resourceSpans: services.map((svc) => ({
          resource: { attributes: otlpAttrs({ "service.name": svc, "ops.run": run, "telemetry.source": "fixture-replay" }) },
          scopeSpans: [{ scope: { name: "cha-bagan.replay" }, spans: group.filter((x) => x.s.service === svc).map((x) => spanJson(x, run, T)) }],
        })),
      },
    });
  }

  for (const b of batches) b.sendAtMs = T(b.atMs);
  batches.sort((a, b) => a.atMs - b.atMs);
  return {
    batches,
    manifest: {
      runKey: run,
      scenarioId: sc.id,
      window: { startMs: sc.windowStartMs, endMs: sc.windowEndMs, shiftedStartMs: T(sc.windowStartMs), shiftedEndMs: T(sc.windowEndMs) },
      faults,
      expected: {
        requests: sc.requests.length,
        errorRequests,
        requestSeries: counts.size,
        metricSeries: sc.metrics.length,
        logs: sc.logs.length,
        spans: sc.spans.length,
        traces: traceIds.length,
        errorTraceIds,
        nonErrorTraceIds: traceIds.filter((t) => !errorTraceIds.includes(t)),
        exemplars: exemplarCount,
      },
      injected: { brokenSpans, droppedSpans, exemplarsDropped },
      requestTraceLinks: ridToTrace,
    },
  };
}

function logBatch(l: LogLine, run: string, T: (ms: number) => number): ReplayBatch {
  const rid = l.message.match(RID)?.[0];
  return {
    signal: "logs",
    atMs: l.tsMs,
    sendAtMs: 0,
    records: 1,
    note: `log ${l.id}`,
    body: {
      resourceLogs: [
        {
          resource: { attributes: otlpAttrs({ "service.name": l.service, "ops.run": run, "telemetry.source": "fixture-replay" }) },
          scopeLogs: [
            {
              scope: { name: "cha-bagan.replay" },
              logRecords: [
                {
                  timeUnixNano: ns(T(l.tsMs)),
                  observedTimeUnixNano: ns(T(l.tsMs)),
                  severityText: l.level,
                  severityNumber: severityNumber(l.level),
                  body: { stringValue: l.message },
                  ...(l.traceId ? { traceId: runTraceId(run, l.traceId) } : {}),
                  attributes: otlpAttrs({ "log.id": l.id, "ops.orig_trace_id": l.traceId, x_request_id: rid }),
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

function spanJson(
  x: { s: TraceSpan; storedTrace: string; keepOrigTrace: boolean; startMs: number; endMs: number },
  run: string,
  T: (ms: number) => number,
) {
  const { s } = x;
  const attrs: Record<string, AttrValue> = { ...s.attributes };
  // Keep whichever status attribute name the fixture used (old names are normalised by the Collector).
  if (s.statusCode !== undefined && attrs["http.response.status_code"] === undefined && attrs["http.status_code"] === undefined) {
    attrs["http.response.status_code"] = s.statusCode;
  }
  attrs["ops.span.id"] = s.id;
  attrs["ops.orig_span_id"] = s.spanId;
  if (s.parentSpanId) attrs["ops.orig_parent_span_id"] = s.parentSpanId;
  if (x.keepOrigTrace) attrs["ops.orig_trace_id"] = s.traceId;
  const code = s.statusCode ?? 0;
  return {
    traceId: x.storedTrace,
    spanId: runSpanId(run, s.spanId),
    ...(s.parentSpanId ? { parentSpanId: runSpanId(run, s.parentSpanId) } : {}),
    name: String(s.attributes["http.route"] ?? `${s.service} ${s.spanKind.toLowerCase()}`),
    kind: SPAN_KIND[s.spanKind] ?? SPAN_KIND.INTERNAL,
    startTimeUnixNano: ns(T(x.startMs)),
    endTimeUnixNano: ns(T(x.endMs)),
    attributes: otlpAttrs(attrs),
    status: code >= 500 ? { code: 2, message: `HTTP ${code}` } : code > 0 ? { code: 0 } : { code: 0 },
  };
}
