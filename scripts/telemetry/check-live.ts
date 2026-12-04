// Verifies that replayed telemetry arrived in Prometheus, Loki and Tempo and reads back through the
// LIVE adapters (PromQL / LogQL / TraceQL) with counts that match the fixture. Prints PASS/FAIL lines.
//
//   tsx scripts/telemetry/check-live.ts                         # run "A" (replay it first)
//   tsx scripts/telemetry/check-live.ts --run A --scenario A --resend      # also prove re-sending does not double-count
//   tsx scripts/telemetry/check-live.ts --faults-run A-faults   # the three R7 faults must be NOTICED (as gaps)
//   tsx scripts/telemetry/check-live.ts --outage                # collector stopped: degraded + gaps, never zeros
//   tsx scripts/telemetry/check-live.ts --breaker               # a dead backend opens the breaker, fails fast
//
// Exit code 1 if any FAIL.

import { resolve } from "node:path";
import { loadScenarioFile } from "../../packages/adapters/src/fixtures/loadScenario";
import { createLiveTelemetry, staticRun, TelemetryDegradedError, liveConfigFromEnv, type LiveTelemetry, type GapKind } from "../../packages/adapters/src/live";
import { OtlpHttpJsonExporter } from "../../packages/adapters/src/telemetry/otlp";
import { buildReplay } from "../../packages/adapters/src/telemetry/replay";
import { parseFaults, scenarioPath } from "./replay";

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const opt = (n: string, d?: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : d;
};

let failures = 0;
let passes = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}
const info = (name: string, detail: string) => console.log(`INFO  ${name}  — ${detail}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function ready(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}

/** Polls until `fn` returns true or the deadline passes (ingestion is asynchronous). */
async function eventually(fn: () => Promise<boolean>, waitS: number): Promise<boolean> {
  const deadline = Date.now() + waitS * 1000;
  for (;;) {
    try {
      if (await fn()) return true;
    } catch {
      /* keep polling */
    }
    if (Date.now() > deadline) return false;
    await sleep(2000);
  }
}

function telemetryFor(scenarioId: string, run: string): { lt: LiveTelemetry; sc: ReturnType<typeof loadScenarioFile> } {
  const sc = loadScenarioFile(scenarioPath(scenarioId));
  const lt = createLiveTelemetry(staticRun({ key: run, startMs: sc.windowStartMs, endMs: sc.windowEndMs }));
  return { lt, sc };
}

async function checkHappyPath(scenarioId: string, run: string, waitS: number) {
  console.log(`\n== Live adapters vs fixture: scenario ${scenarioId}, run ${run} ==`);
  const { lt, sc } = telemetryFor(scenarioId, run);
  const { manifest } = buildReplay(sc, { runKey: run });
  const exp = manifest.expected;

  // Metrics: metric_series via PromQL
  let series = await lt.metrics.querySeries(run).catch(() => []);
  await eventually(async () => (series = await lt.metrics.querySeries(run)).length >= exp.metricSeries, waitS);
  const byId = new Map(sc.metrics.map((m) => [m.id, m]));
  const valuesMatch = series.every((s) => byId.get(s.id)?.value === s.value && byId.get(s.id)?.name === s.name);
  check("Prometheus metric_series count (PromQL)", series.length === exp.metricSeries, `${series.length} / ${exp.metricSeries} expected`);
  check("Prometheus metric_series values and names match fixture", series.length > 0 && valuesMatch);
  const labelsMatch = series.every((s) => JSON.stringify(sortObj(s.labels)) === JSON.stringify(sortObj(byId.get(s.id)?.labels ?? {})));
  check("Prometheus labels translated back (no transport labels leak)", series.length > 0 && labelsMatch);
  const filtered = await lt.metrics.querySeries(run, { name: sc.metrics[0].name, labels: { service: String(sc.metrics[0].labels.service ?? "") } }).catch(() => []);
  check("Prometheus name+label filter", filtered.length === sc.metrics.filter((m) => m.name === sc.metrics[0].name && m.labels.service === sc.metrics[0].labels.service).length, `${filtered.length} series`);

  // Requests: edge counters
  const totals = await lt.metrics.edgeRequestTotals(run, ["outcome"]).catch(() => []);
  const total = totals.reduce((a, r) => a + r.value, 0);
  const errors = totals.find((r) => r.labels.outcome === "error")?.value ?? 0;
  check("Prometheus edge_requests_total sums to the fixture's request count", total === exp.requests, `${total} / ${exp.requests}`);
  check("Prometheus edge error count matches fixture", errors === exp.errorRequests, `${errors} / ${exp.errorRequests}`);

  // Exemplars
  const ex = await lt.metrics.exemplars(run).catch(() => []);
  check("Prometheus exemplars on edge errors (metric -> trace join key)", ex.length === exp.exemplars, `${ex.length} / ${exp.exemplars}`);

  // Logs
  let logs = await lt.logs.queryLogs(run).catch(() => []);
  await eventually(async () => (logs = await lt.logs.queryLogs(run)).length >= exp.logs, waitS);
  check("Loki log line count (LogQL)", logs.length === exp.logs, `${logs.length} / ${exp.logs}`);
  const logIds = new Set(sc.logs.map((l) => l.id));
  check("Loki log ids, trace ids and levels match fixture", logs.length > 0 && logs.every((l) => logIds.has(l.id) && sc.logs.find((x) => x.id === l.id)?.traceId === l.traceId && sc.logs.find((x) => x.id === l.id)?.level === l.level));
  if (sc.logs[0]?.traceId) {
    const byTrace = await lt.logs.queryLogs(run, { traceId: sc.logs[0].traceId }).catch(() => []);
    check("Loki filter by trace_id", byTrace.length === sc.logs.filter((l) => l.traceId === sc.logs[0].traceId).length, `${byTrace.length} lines`);
  }

  // Traces: every error trace kept by tail sampling, complete
  for (const t of exp.errorTraceIds) {
    let spans = await lt.traces.getTrace(run, t).catch(() => []);
    const want = sc.spans.filter((s) => s.traceId === t).length;
    await eventually(async () => (spans = await lt.traces.getTrace(run, t)).length >= want, waitS);
    check(`Tempo error trace ${t.slice(0, 12)}… complete (tail_sampling keeps errors)`, spans.length === want, `${spans.length} / ${want} spans`);
    const ids = new Set(sc.spans.filter((s) => s.traceId === t).map((s) => s.id));
    check(`Tempo span ids/parents translated back to fixture ids`, spans.every((s) => ids.has(s.id) && sc.spans.find((x) => x.id === s.id)?.parentSpanId === (s.parentSpanId ?? null)));
  }
  for (const t of exp.nonErrorTraceIds) {
    const spans = await lt.traces.getTrace(run, t).catch(() => []);
    info(`Tempo non-error trace ${t.slice(0, 12)}…`, spans.length ? "kept (10% probabilistic sample)" : "sampled out by tail_sampling (expected for ~90% of healthy traces)");
  }
  const s503 = sc.spans.filter((s) => s.statusCode === 503 && exp.errorTraceIds.includes(s.traceId)).length;
  if (s503) {
    const found = await lt.traces.querySpans(run, { statusCode: 503 }).catch(() => []);
    check("Tempo TraceQL search {span.http.response.status_code = 503}", found.length === s503, `${found.length} / ${s503} spans`);
  }

  // Joins
  if (exp.errorTraceIds[0]) {
    const j = await lt.evidence.byTraceId(run, exp.errorTraceIds[0]);
    const bad = j.gaps.filter((g) => g.kind === "join_failed" || g.kind === "trace_incomplete" || g.kind === "orphan_span");
    check("Join logs <-> spans by trace_id with no gaps", j.logs.length > 0 && j.spans.length > 0 && bad.length === 0, `${j.logs.length} logs, ${j.spans.length} spans, ${bad.length} gaps`);
    const fixtureOrphans = sc.spans.filter((s) => s.traceId === exp.errorTraceIds[0] && s.spanKind === "CLIENT" && !sc.spans.some((c) => c.parentSpanId === s.spanId));
    check("Orphan CLIENT spans surfaced as evidence", j.orphanClientSpans.length === fixtureOrphans.length, j.orphanClientSpans.map((s) => `${s.id} ${s.service}->${s.attributes["peer.service"] ?? "?"}`).join(", "));
  }
  const rid = Object.keys(manifest.requestTraceLinks)[0];
  if (rid) {
    const j = await lt.evidence.byRequestId(run, rid);
    check(`Join by x-request-id ${rid}`, j.logs.length > 0 && j.spans.length > 0, `${j.logs.length} logs -> ${j.spans.length} spans`);
  }
  if (exp.exemplars) {
    const j = await lt.evidence.byExemplars(run);
    check("Join metric -> trace by exemplar", j.spans.length > 0, `${j.exemplars.length} exemplar(s) -> ${j.spans.length} spans, ${j.logs.length} logs`);
  }

  const st = await lt.status();
  check("Pipeline status healthy (collector up, breakers closed)", !st.degraded, st.label);
  const q = lt.metrics.recentQueries(run, 1)[0];
  if (q) info("Evidence link (opens the real query)", q.evidenceUrl);

  if (flag("resend")) {
    console.log(`\n== Re-send run ${run} (idempotency / no double counting) ==`);
    const exporter = new OtlpHttpJsonExporter();
    const { batches } = buildReplay(sc, { runKey: run });
    for (const b of batches) await exporter.export(b.signal, b.body, b.records);
    await sleep(12_000);
    const again = await lt.metrics.edgeRequestTotals(run, []).catch(() => []);
    const t2 = again.reduce((a, r) => a + r.value, 0);
    check("After re-send, edge request total is unchanged (not doubled)", t2 === exp.requests, `${t2} / ${exp.requests}`);
    const l2 = await lt.logs.queryLogs(run).catch(() => []);
    check("After re-send, Loki line count is unchanged", l2.length === exp.logs, `${l2.length} / ${exp.logs}`);
    const s2 = await lt.metrics.querySeries(run).catch(() => []);
    check("After re-send, metric_series count is unchanged", s2.length === exp.metricSeries, `${s2.length} / ${exp.metricSeries}`);
    if (exp.errorTraceIds[0]) {
      const sp = await lt.traces.getTrace(run, exp.errorTraceIds[0]).catch(() => []);
      check("After re-send, error trace span count is unchanged", sp.length === sc.spans.filter((s) => s.traceId === exp.errorTraceIds[0]).length, `${sp.length} spans`);
    }
  }
}

async function checkFaults(scenarioId: string, run: string, faultSpec: string, waitS: number) {
  console.log(`\n== Injected pipeline faults noticed: scenario ${scenarioId}, run ${run} (${faultSpec}) ==`);
  const { lt, sc } = telemetryFor(scenarioId, run);
  const { manifest } = buildReplay(sc, { runKey: run, faults: parseFaults(faultSpec) });
  const traceId = manifest.expected.errorTraceIds[0];
  await eventually(async () => (await lt.logs.queryLogs(run)).length > 0, waitS);
  await eventually(async () => (await lt.traces.getTrace(run, traceId)).length > 0, waitS);
  lt.gaps.clear();
  const has = (k: GapKind) => lt.gaps.list({ runId: run }).filter((g) => g.kind === k);

  if (manifest.faults.droppedExemplars) {
    const ex = await lt.metrics.exemplars(run).catch(() => []);
    check("Dropped exemplars noticed (exemplar_missing gap, not silence)", ex.length === 0 && has("exemplar_missing").length > 0, has("exemplar_missing")[0]?.detail);
    const j = await lt.evidence.byRequestId(run, Object.keys(manifest.requestTraceLinks)[0] ?? "rq-none");
    info("Fallback join by x-request-id", `${j.logs.length} logs -> ${j.spans.length} spans`);
  }
  if (manifest.faults.brokenTraceparent || manifest.faults.splitTailSampler) {
    const j = await lt.evidence.byTraceId(run, traceId);
    const orphan = j.gaps.filter((g) => g.kind === "orphan_span");
    const incomplete = j.gaps.filter((g) => g.kind === "trace_incomplete" || g.kind === "join_failed");
    const want = sc.spans.filter((s) => s.traceId === traceId).length;
    info("Trace as seen in Tempo", `${j.spans.length} of ${want} fixture spans under trace ${traceId.slice(0, 12)}…`);
    if (manifest.faults.brokenTraceparent) {
      const broken = manifest.injected.brokenSpans[0];
      const reRooted = broken ? await lt.traces.getStoredTrace(run, broken.newStoredTraceId) : [];
      const reGaps = lt.gaps.list({ runId: run }).filter((g) => g.kind === "orphan_span");
      check(
        "Broken traceparent noticed (logs reference spans missing from the trace; re-rooted spans are orphans)",
        incomplete.length > 0 && reRooted.length > 0 && reGaps.length > 0,
        `${incomplete.map((g) => g.detail).join(" | ")}`,
      );
    }
    if (manifest.faults.splitTailSampler) {
      check(
        "Split tail sampler noticed (span parents missing from the trace)",
        j.spans.length < want && (orphan.length > 0 || has("orphan_span").length > 0 || incomplete.length > 0),
        `${manifest.injected.droppedSpans.length} span(s) lost; gaps: ${[...orphan, ...incomplete].map((g) => g.kind).join(", ")}`,
      );
    }
  }
  console.log("      gaps reported:");
  for (const g of lt.gaps.list({ runId: run })) console.log(`        - ${g.kind} [${g.backend}] ${g.detail.slice(0, 160)}`);
}

async function checkOutage(scenarioId: string, run: string) {
  console.log(`\n== Collector outage: labelled degraded mode, gaps not zeros (run ${run}) ==`);
  const { lt } = telemetryFor(scenarioId, run);
  const st = await lt.status();
  check("Collector detected DOWN", st.pipeline.collector === "down", st.pipeline.detail);
  check("Status is labelled DEGRADED", st.degraded && /DEGRADED/.test(st.label), st.label);
  const series = await lt.metrics.querySeries(run).catch((e) => e);
  const logs = await lt.logs.queryLogs(run).catch((e) => e);
  const spans = await lt.traces.querySpans(run).catch((e) => e);
  const gapKinds = new Set(lt.gaps.list({ runId: run }).map((g) => g.kind));
  info("Query results during outage", `series=${Array.isArray(series) ? series.length : "error"} logs=${Array.isArray(logs) ? logs.length : "error"} spans=${Array.isArray(spans) ? spans.length : "error"}`);
  check("Each signal reports collector_outage (results labelled partial)", gapKinds.has("collector_outage"), [...gapKinds].join(", "));
  const empties = [series, logs, spans].filter((x) => Array.isArray(x) && x.length === 0).length;
  check("Empty answers are reported as no_data gaps, never as zero", empties === 0 || gapKinds.has("no_data"), `${empties} empty result(s); gaps: ${[...gapKinds].join(", ")}`);
  for (const g of lt.gaps.list({ runId: run })) console.log(`        - ${g.kind} [${g.backend}] ${g.detail.slice(0, 170)}`);
}

async function checkOutageHistory(scenarioId: string, run: string) {
  const { lt } = telemetryFor(scenarioId, run);
  const outages = await lt.pipeline.outages(Date.now() - 30 * 60_000, Date.now());
  check("Prometheus recorded the collector outage window (up{job=\"otel-collector\"})", !!outages && outages.length > 0, (outages ?? []).map((o) => `${new Date(o.startMs).toISOString()}..${new Date(o.endMs).toISOString()} (${Math.round((o.endMs - o.startMs) / 1000)} s, ${o.evidence})`).join("; "));
}

async function checkBreaker() {
  console.log("\n== Circuit breaker on a dead backend ==");
  const cfg = liveConfigFromEnv({ ...process.env, PROMETHEUS_URL: "http://127.0.0.1:9" }, staticRun({ key: "A", startMs: 0, endMs: 300_000 }));
  const lt = createLiveTelemetry(cfg);
  const errors: string[] = [];
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    try {
      await lt.metrics.querySeries("A");
      errors.push("returned data?!");
    } catch (e) {
      errors.push(`${e instanceof TelemetryDegradedError ? e.gap.kind : "other"} in ${Date.now() - t0} ms`);
    }
  }
  check("Dead backend raises TelemetryDegradedError (never a silent [])", errors.every((e) => /backend_unavailable|circuit_open/.test(e)), errors.join(", "));
  check("Breaker opens and later calls fail fast", errors.slice(-1)[0]?.startsWith("circuit_open") === true, lt.metrics.status().breaker.state);
}

async function main() {
  const scenarioId = opt("scenario", "A")!;
  const run = opt("run", scenarioId)!;
  const waitS = Number(opt("wait", "30"));

  console.log("== Backends ==");
  const collector = await ready("http://localhost:13133/");
  const outageMode = flag("outage");
  if (!outageMode) check("OTel Collector health_check :13133", collector);
  check("Prometheus ready :9090", await ready("http://localhost:9090/-/ready"));
  check("Loki ready :3110", await ready("http://localhost:3110/ready"));
  check("Tempo ready :3200", await ready("http://localhost:3200/ready"));

  if (outageMode) {
    await checkOutage(scenarioId, opt("outage-run", `${run}-outage`)!);
  } else {
    if (!flag("skip-happy")) await checkHappyPath(scenarioId, run, waitS);
    const fr = opt("faults-run");
    if (fr) await checkFaults(scenarioId, fr, opt("faults", "all")!, waitS);
    if (flag("outage-history")) await checkOutageHistory(scenarioId, run);
  }
  if (flag("breaker")) await checkBreaker();

  console.log(`\n${failures === 0 ? "ALL PASS" : "FAILURES"}: ${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

function sortObj(o: Record<string, string>) {
  return Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

void resolve;
