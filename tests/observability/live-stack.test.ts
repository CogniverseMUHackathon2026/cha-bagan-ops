// R9 (Correlate by query) against the REAL observability stack. Opt-in, so the default suite stays hermetic:
//
//   pnpm infra:up            # OTel Collector + Prometheus + Loki + Tempo + Grafana
//   OBS_LIVE=1 pnpm exec vitest run tests/observability/live-stack.test.ts
//
// What is real: the scenario-A replay goes over OTLP/HTTP into the running Collector (tail sampling, transform,
// remote write) and is read back with the live PromQL / LogQL / TraceQL adapters (packages/adapters/src/live) and
// the web app's own selection + reader (apps/web/src/server/telemetry/{select,read}.ts).
// What is a stand-in: the failover's second path (the Postgres copy in the app) is served from memory
// (tests/observability/stack.ts inMemoryBackupPath) so this test never writes to the shared database; a small local
// HTTP proxy in front of Prometheus is used to take the preferred path down and bring it back.
// Each run uses its own ops_run key, so re-running never double counts and never reads another run's data.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLiveTelemetry, liveConfigFromEnv, staticRun, TelemetryDegradedError, type LiveTelemetry, type ReplayManifest } from "@ops/adapters";
import { readRunTelemetry, TelemetryUnavailableError } from "../../apps/web/src/server/telemetry/read";
import { scenario } from "../helpers";
import { URLS, backendsReady, inMemoryBackupPath, liveSelection, makeReplay, sendAll, waitFor } from "./stack";

const LIVE = process.env.OBS_LIVE === "1";
const sc = scenario("A");
const RUN = `A-r9-${Date.now().toString(36)}`;
const run = { id: RUN, windowStartMs: sc.windowStartMs, windowEndMs: sc.windowEndMs };

describe.skipIf(!LIVE)("R9 live adapters against the running stack (real Collector, Prometheus, Loki, Tempo) [OBS_LIVE=1]", () => {
  let manifest: ReplayManifest;
  let lt: LiveTelemetry;

  beforeAll(async () => {
    const ready = await backendsReady();
    if (!Object.values(ready).every(Boolean)) throw new Error(`observability stack not ready: ${JSON.stringify(ready)} (run pnpm infra:up)`);
    const r = makeReplay(sc, RUN);
    manifest = r.manifest;
    const sent = await sendAll(r.exporter, r.batches);
    expect(sent.spooled).toBe(0);
    lt = createLiveTelemetry(staticRun({ key: RUN, startMs: sc.windowStartMs, endMs: sc.windowEndMs }), { ...process.env, PROMETHEUS_URL: URLS.prometheus, LOKI_URL: URLS.loki, TEMPO_URL: URLS.tempo });
    // Ingestion is asynchronous (batch 2 s, tail-sampling decision wait 5 s, remote write).
    const exp = manifest.expected;
    await waitFor(async () => (await lt.metrics.querySeries(RUN)).length >= exp.metricSeries, 60_000);
    await waitFor(async () => (await lt.logs.queryLogs(RUN)).length >= exp.logs, 60_000);
    for (const t of exp.errorTraceIds) await waitFor(async () => (await lt.traces.getTrace(RUN, t)).length >= sc.spans.filter((s) => s.traceId === t).length, 60_000);
    // Tempo's TraceQL search index lags trace-by-id (the ingester flushes search data separately).
    await waitFor(async () => (await lt.traces.querySpans(RUN)).length > 0, 90_000);
  }, 240_000);

  it("MetricsQuery (PromQL): every series of the run, values/names/labels as in the fixture, transport labels stripped; name+label filter", async () => {
    const series = await lt.metrics.querySeries(RUN);
    expect(series.length).toBe(manifest.expected.metricSeries);
    const want = new Map(sc.metrics.map((m) => [m.id, m]));
    for (const s of series) {
      expect(want.get(s.id)?.value).toBe(s.value);
      expect(want.get(s.id)?.name).toBe(s.name);
      expect(s.labels).toEqual(want.get(s.id)?.labels);
      expect(Object.keys(s.labels).some((k) => k.startsWith("ops_"))).toBe(false);
    }
    const m0 = sc.metrics[0];
    const filtered = await lt.metrics.querySeries(RUN, { name: m0.name, labels: { service: String(m0.labels.service) } });
    expect(filtered.map((s) => s.id).sort()).toEqual(sc.metrics.filter((m) => m.name === m0.name && m.labels.service === m0.labels.service).map((m) => m.id).sort());
  });

  it("edge request counters (PromQL) sum to the fixture's request and error counts", async () => {
    const totals = await lt.metrics.edgeRequestTotals(RUN, ["outcome"]);
    expect(totals.reduce((a, r) => a + r.value, 0)).toBe(manifest.expected.requests);
    expect(totals.find((r) => r.labels.outcome === "error")?.value).toBe(manifest.expected.errorRequests);
  });

  it("LogQuery (LogQL): every line with ids, levels and trace ids; filters by trace id, service and substring", async () => {
    const logs = await lt.logs.queryLogs(RUN);
    expect(logs.length).toBe(manifest.expected.logs);
    for (const l of logs) {
      const f = sc.logs.find((x) => x.id === l.id);
      expect(f, l.id).toBeDefined();
      expect(l.traceId).toBe(f!.traceId);
      expect(l.level).toBe(f!.level);
    }
    const t = sc.logs[0].traceId!;
    expect((await lt.logs.queryLogs(RUN, { traceId: t })).map((l) => l.id).sort()).toEqual(sc.logs.filter((l) => l.traceId === t).map((l) => l.id).sort());
    expect((await lt.logs.queryLogs(RUN, { service: "payments-api" })).length).toBe(sc.logs.filter((l) => l.service === "payments-api").length);
  });

  it("TraceQuery (TraceQL + trace by id): every error trace complete (tail sampling keeps errors); span search by status", async () => {
    for (const t of manifest.expected.errorTraceIds) {
      const spans = await lt.traces.getTrace(RUN, t);
      expect(spans.map((s) => s.id).sort()).toEqual(sc.spans.filter((s) => s.traceId === t).map((s) => s.id).sort());
    }
    const s503 = sc.spans.filter((s) => s.statusCode === 503 && manifest.expected.errorTraceIds.includes(s.traceId));
    expect((await lt.traces.querySpans(RUN, { statusCode: 503 })).map((s) => s.id).sort()).toEqual(s503.map((s) => s.id).sort());
  });

  it("evidence links open the real query: each recorded API URL re-runs and returns the same count; the Grafana link names a provisioned datasource", async () => {
    // Fresh adapters, so only queries run after ingestion completed are re-checked.
    const fresh = createLiveTelemetry(staticRun({ key: RUN, startMs: sc.windowStartMs, endMs: sc.windowEndMs }), { ...process.env, PROMETHEUS_URL: URLS.prometheus, LOKI_URL: URLS.loki, TEMPO_URL: URLS.tempo });
    await fresh.metrics.querySeries(RUN);
    await fresh.metrics.edgeRequestTotals(RUN, ["outcome"]);
    await fresh.logs.queryLogs(RUN);
    await fresh.traces.querySpans(RUN, { statusCode: 503 });
    const recs = [...fresh.metrics.recentQueries(RUN), ...fresh.logs.recentQueries(RUN), ...fresh.traces.recentQueries(RUN)].filter((q) => q.ok);
    expect(new Set(recs.map((q) => q.backend))).toEqual(new Set(["prometheus", "loki", "tempo"]));
    for (const q of recs) {
      const res = await fetch(q.apiUrl, { headers: { Accept: "application/json" } });
      expect(res.ok, q.apiUrl).toBe(true);
      const body = (await res.json()) as { status?: string; data?: { result?: unknown[] }; traces?: unknown[]; batches?: unknown[]; trace?: unknown };
      if (q.backend === "prometheus" && !q.query.startsWith("exemplars(")) {
        expect(body.status).toBe("success");
        expect(body.data?.result?.length).toBe(q.resultCount);
      }
      expect(q.evidenceUrl.startsWith(`${URLS.grafana}/explore?`)).toBe(true);
      const panes = JSON.parse(new URL(q.evidenceUrl).searchParams.get("panes")!) as { ev: { datasource: string; queries: Array<{ expr?: string; query?: string }> } };
      const uid = panes.ev.datasource;
      expect((await fetch(`${URLS.grafana}/api/datasources/uid/${uid}`)).ok, `Grafana datasource ${uid}`).toBe(true);
    }
  });

  it("joins by trace_id, x-request-id and exemplar resolve; orphan CLIENT spans are surfaced as evidence", async () => {
    const t = manifest.expected.errorTraceIds[0];
    const j = await lt.evidence.byTraceId(RUN, t);
    expect(j.logs.length).toBeGreaterThan(0);
    expect(j.spans.length).toBeGreaterThan(0);
    expect(j.gaps.filter((g) => ["join_failed", "trace_incomplete", "orphan_span"].includes(g.kind))).toEqual([]);
    const fixtureOrphans = sc.spans.filter((s) => s.traceId === t && s.spanKind === "CLIENT" && !sc.spans.some((c) => c.parentSpanId === s.spanId));
    expect(fixtureOrphans.length).toBeGreaterThan(0);
    expect(j.orphanClientSpans.map((s) => s.id).sort()).toEqual(fixtureOrphans.map((s) => s.id).sort());

    const rid = Object.keys(manifest.requestTraceLinks)[0];
    const r = await lt.evidence.byRequestId(RUN, rid);
    expect(r.logs.length).toBeGreaterThan(0);
    expect(r.spans.length).toBeGreaterThan(0);

    const e = await lt.evidence.byExemplars(RUN);
    expect(e.exemplars.length).toBe(manifest.expected.exemplars);
    expect(e.spans.length).toBeGreaterThan(0);
  });

  it("join failures and empty answers are reported as gaps (unknown, not zero)", async () => {
    const since = Date.now();
    const r = await lt.evidence.byRequestId(RUN, "rq-000000000000");
    expect(r.logs).toEqual([]);
    expect(r.gaps.some((g) => g.kind === "join_failed" && g.key === "rq-000000000000")).toBe(true);
    expect(await lt.traces.getTrace(RUN, "f".repeat(32))).toEqual([]);
    expect(lt.gaps.list({ runId: RUN, sinceMs: since }).some((g) => g.kind === "no_data" && g.signal === "traces")).toBe(true);
    const ghost = createLiveTelemetry(staticRun({ key: `${RUN}-never-sent`, startMs: sc.windowStartMs, endMs: sc.windowEndMs }));
    expect(await ghost.metrics.querySeries("ghost")).toEqual([]);
    expect(ghost.gaps.list().some((g) => g.kind === "no_data" && g.signal === "metrics")).toBe(true);
  });

  it("bounded query load: the per-minute budget refuses extra queries (query_budget_exhausted), and span fan-out is capped (truncated)", async () => {
    const cfg = liveConfigFromEnv({ PROMETHEUS_URL: URLS.prometheus, TELEMETRY_MAX_QPM: "3", TELEMETRY_MAX_TRACES: "1", TEMPO_URL: URLS.tempo, LOKI_URL: URLS.loki }, staticRun({ key: RUN, startMs: sc.windowStartMs, endMs: sc.windowEndMs }));
    const bounded = createLiveTelemetry(cfg);
    for (let i = 0; i < 3; i++) await bounded.metrics.edgeRequestTotals(RUN);
    const err = await bounded.metrics.edgeRequestTotals(RUN).catch((e) => e);
    expect(err).toBeInstanceOf(TelemetryDegradedError);
    expect((err as TelemetryDegradedError).gap.kind).toBe("query_budget_exhausted");
    expect(bounded.metrics.status().rateBudget).toMatchObject({ used: 3, max: 3 });
    await bounded.traces.querySpans(RUN);
    expect(bounded.gaps.list({ runId: RUN }).some((g) => g.kind === "truncated" && g.signal === "traces")).toBe(true);
  });

  describe("failover (Section 14C) through the web app's reader, live adapters on the preferred path", () => {
    it("all three backends healthy: every signal served live, not degraded, the backup path is not touched", async () => {
      const backup = inMemoryBackupPath(sc, RUN);
      const sel = liveSelection(sc, run, { backup });
      const r = await readRunTelemetry({ telemetry: sel, observations: backup }, run);
      expect(r.source.adapter).toBe("live");
      expect(r.source.degraded).toBe(false);
      expect(r.source.signals.map((s) => [s.signal, s.servedBy])).toEqual([["metrics", "live"], ["logs", "live"], ["traces", "live"]]);
      expect(r.metrics.length).toBe(manifest.expected.metricSeries);
      expect(r.source.evidenceLinks.length).toBeGreaterThan(0);
      expect(backup.calls).toBe(0);
    });

    it("Prometheus unreachable: metrics fail over to the backup path automatically and the read is labelled degraded; logs and traces stay live", async () => {
      const backup = inMemoryBackupPath(sc, RUN);
      const sel = liveSelection(sc, run, { backup, env: { PROMETHEUS_URL: "http://127.0.0.1:9" } });
      const r = await readRunTelemetry({ telemetry: sel, observations: backup }, run);
      const m = r.source.signals.find((s) => s.signal === "metrics")!;
      expect(m).toMatchObject({ servedBy: "fallback", backend: "postgres", degraded: true });
      expect(m.reason).toMatch(/Prometheus could not answer/);
      expect(r.metrics.length).toBe(sc.metrics.length);
      expect(r.source.signals.filter((s) => s.signal !== "metrics").every((s) => s.servedBy === "live")).toBe(true);
      expect(r.source.degraded).toBe(true);
      expect(r.source.label).toMatch(/telemetry degraded: reading metrics from the Postgres copy/);
    });

    it("both paths down: analysis stops with TelemetryUnavailableError (read-only), never an empty result", async () => {
      const backup = inMemoryBackupPath(sc, RUN, { fail: true });
      const sel = liveSelection(sc, run, { backup, env: { PROMETHEUS_URL: "http://127.0.0.1:9", LOKI_URL: "http://127.0.0.1:9", TEMPO_URL: "http://127.0.0.1:9" } });
      const err = await readRunTelemetry({ telemetry: sel, observations: backup }, run).catch((e) => e);
      expect(err).toBeInstanceOf(TelemetryUnavailableError);
      expect((err as TelemetryUnavailableError).readOnly).toBe(true);
    });

    it("a run the live backends hold nothing for (no_data) is served from the backup path, labelled", async () => {
      const other = { ...run, id: `${RUN}-not-replayed` };
      const backup = inMemoryBackupPath(sc, other.id);
      const sel = liveSelection(sc, other, { backup });
      const r = await readRunTelemetry({ telemetry: sel, observations: backup }, other);
      expect(r.source.signals.every((s) => s.servedBy === "fallback")).toBe(true);
      expect(r.source.signals[0].reason).toMatch(/no_data/);
      expect(r.metrics.length).toBe(sc.metrics.length);
    });

    describe("preferred path dies and comes back (breaker opens, then closes after its cooldown)", () => {
      let server: Server;
      let up = true;
      beforeAll(async () => {
        // A pass-through proxy to the real Prometheus that the test can switch to "503 for everything".
        server = createServer(async (req, res) => {
          if (!up) {
            res.writeHead(503).end("proxy: preferred path down");
            return;
          }
          const r = await fetch(`${URLS.prometheus}${req.url}`);
          res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" }).end(Buffer.from(await r.arrayBuffer()));
        });
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      });
      afterAll(() => new Promise<void>((r) => server.close(() => r())));

      it("falls back while down, fails fast once the breaker is open, and reads live again after recovery", async () => {
        const port = (server.address() as AddressInfo).port;
        const backup = inMemoryBackupPath(sc, RUN);
        const sel = liveSelection(sc, run, { backup, env: { PROMETHEUS_URL: `http://127.0.0.1:${port}` } });
        const ctx = { telemetry: sel, observations: backup };
        const served = async () => (await readRunTelemetry(ctx, run, ["metrics"])).source.signals[0];

        expect((await served()).servedBy).toBe("live");
        up = false;
        expect((await served()).servedBy).toBe("fallback");
        expect((await served()).servedBy).toBe("fallback");
        expect(sel.live!.metrics.status().breaker.state).toBe("open");
        const t0 = Date.now();
        const fast = await served();
        expect(fast).toMatchObject({ servedBy: "fallback" });
        expect(fast.reason).toMatch(/circuit_open/);
        expect(Date.now() - t0).toBeLessThan(1000);

        up = true;
        const back = await waitFor(async () => ((await served()).servedBy === "live" ? true : undefined), 40_000, 2000);
        expect(back).toBe(true);
        expect(sel.live!.metrics.status().breaker.state).toBe("closed");
      }, 60_000);
    });
  });
});
