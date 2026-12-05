// Chaos R7: stop the REAL OpenTelemetry Collector for 90 s in the middle of a live telemetry stream.
// Spec L1361-1366 (R7): "a 90 s Collector outage handled in labelled degraded mode without double-counting";
// L1425: "a chaos test that kills worker, Collector and LLM adapter mid-incident with no action lost or duplicated".
//
// Opt-in (needs Docker and the observability stack; it stops and restarts a container), so the default suite stays
// hermetic:
//   pnpm infra:up
//   CHAOS_DOCKER=1 pnpm exec vitest run tests/chaos/collector-outage.test.ts
// Env: CHAOS_OUTAGE_S (default 90), CHAOS_REPLAY_SPEED (default 2), CHAOS_EVIDENCE_FILE (optional JSON timeline).
//
// Real: scenario A is replayed onto the wall clock over OTLP/HTTP into the running Collector; the Collector container
// is stopped with `docker compose -f infra/docker-compose.observability.yml stop otel-collector` and ALWAYS started
// again in a finally; reads go through the live PromQL/LogQL/TraceQL adapters and the web app's reader
// (apps/web/src/server/telemetry/{select,read}.ts); alerts are read from Prometheus.
// Stand-in: the reader's second path (the Postgres copy in the app) is served from memory, see
// tests/observability/stack.ts inMemoryBackupPath; the test never touches the shared database or the dev server.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createLiveTelemetry, staticRun } from "@ops/adapters";
import { readRunTelemetry, type TelemetryRead } from "../../apps/web/src/server/telemetry/read";
import { scenario } from "../helpers";
import { backendsReady, compose, inMemoryBackupPath, iso, liveSelection, makeReplay, ok, promAlerts, sleep, URLS, waitFor } from "../observability/stack";

const ON = process.env.CHAOS_DOCKER === "1";
const OUTAGE_S = Number(process.env.CHAOS_OUTAGE_S ?? 90);
const SPEED = Number(process.env.CHAOS_REPLAY_SPEED ?? 2);
const EVIDENCE = process.env.CHAOS_EVIDENCE_FILE;
/** Tail sampling holds a trace for decision_wait (5 s) in Collector memory; batch flushes every 2 s. */
const QUIET_BEFORE_STOP_MS = 8_000;

const sc = scenario("A");

describe.skipIf(!ON)("chaos R7: the OpenTelemetry Collector stopped for 90 s mid-stream (CHAOS_DOCKER=1, real stack)", () => {
  const timeline: Array<Record<string, unknown>> = [];
  const note = (event: string, data: Record<string, unknown> = {}) => {
    const e = { at: iso(Date.now()), event, ...data };
    timeline.push(e);
    console.log(`[chaos-r7] ${e.at} ${event} ${Object.keys(data).length ? JSON.stringify(data) : ""}`);
  };
  let collectorStopped = false;

  afterAll(async () => {
    // Never leave the Collector down, whatever happened above.
    if (collectorStopped || !(await ok(`${URLS.collectorHealth}/`))) {
      try {
        compose("start");
      } catch (e) {
        console.error("[chaos-r7] could not restart the collector:", e);
      }
    }
    if (EVIDENCE) {
      mkdirSync(dirname(EVIDENCE), { recursive: true });
      writeFileSync(EVIDENCE, JSON.stringify(timeline, null, 2));
    }
  }, 90_000);

  it(`stop the Collector ${OUTAGE_S} s mid-stream: labelled degraded mode during the outage, nothing lost or double counted after it, gap remembered`, async () => {
    const ready = await backendsReady();
    expect(ready, "observability stack must be up (pnpm infra:up)").toEqual({ collector: true, prometheus: true, loki: true, tempo: true });

    const RUN = `A-chaos-r7-${Date.now().toString(36)}`;
    const { batches, manifest, exporter, spoolDir } = makeReplay(sc, RUN, { live: true, speed: SPEED, startWallMs: Date.now() + 3000 });
    const win = { startMs: manifest.window.shiftedStartMs, endMs: manifest.window.shiftedEndMs };
    const run = { id: RUN, windowStartMs: win.startMs, windowEndMs: win.endMs };
    const backup = inMemoryBackupPath(sc, RUN);
    const sel = liveSelection(sc, run, { backup });
    const ctx = { telemetry: sel, observations: backup };
    note("replay planned", { run: RUN, speed: SPEED, window: [iso(win.startMs), iso(win.endMs)], batches: batches.length, expected: manifest.expected, spoolDir });

    // Pick the stop instant: ~25 % into the window and at least QUIET_BEFORE_STOP_MS after the last trace batch, so no
    // trace is sitting in the tail sampler's in-memory decision buffer when the process dies (a documented limit).
    let stopAt = win.startMs + (win.endMs - win.startMs) / 4;
    for (;;) {
      const busy = batches.some((b) => b.signal === "traces" && b.sendAtMs > stopAt - QUIET_BEFORE_STOP_MS && b.sendAtMs <= stopAt);
      if (!busy) break;
      stopAt += 1000;
    }
    expect(stopAt + OUTAGE_S * 1000).toBeLessThan(win.endMs + 30_000);

    // Sender: every batch at its wall-clock instant; failures are spooled (content-addressed), never dropped.
    let delivered = 0;
    let spooled = 0;
    const sender = (async () => {
      for (const b of batches) {
        const wait = b.sendAtMs - Date.now();
        if (wait > 0) await sleep(wait);
        const r = await exporter.export(b.signal, b.body, b.records);
        if (r.ok) delivered++;
        else spooled++;
      }
    })();

    const during: Array<{ at: string; collector: string; degraded: boolean; label: string; read?: TelemetryRead["source"]; alert?: string }> = [];
    let outageStart = 0;
    let outageEnd = 0;
    try {
      await sleep(Math.max(0, stopAt - Date.now()));
      note("docker compose stop otel-collector");
      collectorStopped = true;
      compose("stop");
      outageStart = Date.now();
      note("collector stopped", { healthUp: await ok(`${URLS.collectorHealth}/`) });

      // Observe the platform's side for the whole outage, every ~10 s.
      while (Date.now() - outageStart < OUTAGE_S * 1000 - 5_000) {
        await sleep(10_000);
        const st = await sel.live!.pipeline.status();
        const read = await readRunTelemetry(ctx, run).catch((e) => ({ error: String(e) }) as never);
        const alert = (await promAlerts().catch(() => [])).find((a) => a.labels.alertname === "TelemetryCollectorDown")?.state ?? "inactive";
        const row = { at: iso(Date.now()), collector: st.collector, degraded: st.degraded, label: st.label, read: read?.source, alert };
        during.push(row);
        note("during outage", { collector: st.collector, degraded: st.degraded, alert, readDegraded: read?.source?.degraded, servedBy: read?.source?.signals.map((s) => `${s.signal}:${s.servedBy}`), readLabel: read?.source?.label?.slice(0, 220), sentOk: delivered, spooled });
      }
    } finally {
      await sleep(Math.max(0, outageStart + OUTAGE_S * 1000 - Date.now()));
      note("docker compose start otel-collector");
      compose("start");
      collectorStopped = false;
      outageEnd = Date.now();
      const back = await waitFor(() => ok(`${URLS.collectorHealth}/`), 60_000, 1000);
      note("collector back", { healthUp: back, outageS: Math.round((outageEnd - outageStart) / 1000) });
    }

    // ---- during the outage: labelled degraded mode, never "zero"
    expect(during.length).toBeGreaterThanOrEqual(5);
    for (const d of during) {
      expect(d.collector).toBe("down");
      expect(d.degraded).toBe(true);
      expect(d.label).toMatch(/^DEGRADED: OpenTelemetry Collector down since .*a gap, not zero/);
      // The run's window is live while the Collector is down: every signal is read from the second path and SAID.
      expect(d.read?.degraded).toBe(true);
      // A signal with nothing ingested before the stop says no_data instead (scenario A's metric_series samples carry the
      // window-end timestamp, so in a live replay they are only sent at the end, i.e. into the outage).
      expect(d.read?.signals.every((s) => s.servedBy === "fallback" && /Collector is down since|no_data/.test(s.reason ?? ""))).toBe(true);
      expect(d.read?.signals.some((s) => /Collector is down since/.test(s.reason ?? ""))).toBe(true);
      expect(d.read?.label).toMatch(/^telemetry degraded: reading metrics, logs, traces from the Postgres copy/);
    }
    expect(during.some((d) => d.alert === "firing"), "Prometheus alert TelemetryCollectorDown fired during the outage").toBe(true);
    expect(spooled, "batches sent during the outage were spooled, not dropped").toBeGreaterThan(0);

    // ---- recovery: the sender finishes, the spool drains exactly once
    await sender;
    for (let i = 0; i < 20 && exporter.spoolCount() > 0; i++) {
      const f = await exporter.flushSpool();
      note("flush spool", { ...f, left: exporter.spoolCount() });
      if (exporter.spoolCount() > 0) await sleep(5_000);
    }
    expect(exporter.spoolCount()).toBe(0);
    note("replay done", { delivered, spooled, total: batches.length });

    // ---- no loss, no double counting (counts read back from the live backends)
    const lt = createLiveTelemetry(staticRun({ key: RUN, startMs: win.startMs, endMs: win.endMs }));
    const exp = manifest.expected;
    const sum = async () => (await lt.metrics.edgeRequestTotals(RUN)).reduce((a, r) => a + r.value, 0);
    await waitFor(async () => (await sum()) === exp.requests, 60_000);
    await waitFor(async () => (await lt.logs.queryLogs(RUN)).length >= exp.logs, 60_000);
    for (const t of exp.errorTraceIds) await waitFor(async () => (await lt.traces.getTrace(RUN, t)).length >= sc.spans.filter((s) => s.traceId === t).length, 60_000);
    const counts = async () => ({
      requests: await sum(),
      errors: (await lt.metrics.edgeRequestTotals(RUN, ["outcome"])).find((r) => r.labels.outcome === "error")?.value ?? 0,
      series: (await lt.metrics.querySeries(RUN)).length,
      logs: (await lt.logs.queryLogs(RUN)).length,
      errorTraceSpans: (await Promise.all(exp.errorTraceIds.map((t) => lt.traces.getTrace(RUN, t)))).reduce((a, s) => a + s.length, 0),
    });
    const want = { requests: exp.requests, errors: exp.errorRequests, series: exp.metricSeries, logs: exp.logs, errorTraceSpans: sc.spans.filter((s) => exp.errorTraceIds.includes(s.traceId)).length };
    const after = await counts();
    note("counts after recovery", { after, want });
    expect(after).toEqual(want);

    // A producer that re-sends everything after the outage (at-least-once) must not double count either.
    for (const b of batches) await exporter.export(b.signal, b.body, b.records);
    await sleep(15_000);
    const resent = await counts();
    note("counts after a full re-send", { resent });
    expect(resent).toEqual(want);

    // ---- the outage is on record (Prometheus scrapes the Collector directly) and its alert cleared
    const outages = (await sel.live!.pipeline.outages(win.startMs, Date.now())) ?? [];
    note("outage intervals from up{job=otel-collector}", { outages: outages.map((o) => ({ from: iso(o.startMs), to: iso(o.endMs), s: Math.round((o.endMs - o.startMs) / 1000), evidence: o.evidence })) });
    const hit = outages.find((o) => o.startMs <= outageEnd && o.endMs >= outageStart);
    expect(hit, "Prometheus recorded the outage").toBeDefined();
    expect((hit!.endMs - hit!.startMs) / 1000).toBeGreaterThan(OUTAGE_S - 20);
    expect((hit!.endMs - hit!.startMs) / 1000).toBeLessThan(OUTAGE_S + 40);
    const cleared = await waitFor(async () => !(await promAlerts()).some((a) => a.labels.alertname === "TelemetryCollectorDown"), 90_000, 5_000);
    note("TelemetryCollectorDown cleared", { cleared });
    expect(cleared).toBe(true);
    const healthy = await waitFor(async () => !(await sel.live!.pipeline.status()).degraded, 20_000, 2_000);
    expect(healthy).toBe(true);

    // ---- after recovery, a read of this run must still say its window had a Collector outage (a gap, not "complete")
    const post = await readRunTelemetry(ctx, run);
    note("read after recovery", { degraded: post.source.degraded, label: post.source.label, servedBy: post.source.signals.map((s) => `${s.signal}:${s.servedBy}`), gaps: post.source.gaps.map((g) => g.kind) });
    expect(post.source.degraded).toBe(true);
    expect(post.source.gaps.some((g) => g.kind === "collector_outage")).toBe(true);
    expect(post.source.label).toMatch(/Collector was down/);
  }, (OUTAGE_S + 330) * 1000);
});
