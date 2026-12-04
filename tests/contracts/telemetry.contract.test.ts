// Contract tests for the telemetry ports (MetricsQuery, LogQuery, TraceQuery, ChangeEvent) and the
// ObservationStore. One shared suite runs against:
//   1. a fixture reference built from the scenario file in this test (the oracle: what the fixture says), and
//   2. the Postgres adapter (PgObservationStore) after the same scenario is replayed into it.
// Both must give the same answers. The ChangeEvent port is also run over the four R10 source adapters; the live
// adapters (Prometheus, Loki, Tempo) run when LIVE_TELEMETRY_RUN names a replayed run.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChangeEvent, ConfigRevision, LogQuery, MetricsQuery, ObservationStore, Page, TraceQuery } from "@ops/core";
import { PgObservationStore, PgScenarioStore, buildReplay, createLiveTelemetry, fixtureChangeEvent, staticRun, type ScenarioData } from "@ops/adapters";
import { scenario } from "../helpers";
import { PG_SKIP_REASON, openTestDb, pgAvailable, resetScenarioTables, type TestDb } from "./pg";

type Telemetry = MetricsQuery & LogQuery & TraceQuery & ChangeEvent & ObservationStore;

/** Scenario A with the request rows trimmed (the ports under test do not depend on volume). */
function data(): ScenarioData {
  const A = scenario("A");
  return { ...A, requests: A.requests.slice(0, 2500) };
}

/** The oracle: a straightforward reading of the fixture, port by port. */
function fixtureReference(d: ScenarioData, runId: string): Telemetry {
  const mine = (id: string) => id === runId;
  return {
    async querySeries(id, f = {}) {
      if (!mine(id)) return [];
      return d.metrics.filter((m) => (!f.name || m.name === f.name) && Object.entries(f.labels ?? {}).every(([k, v]) => m.labels[k] === v));
    },
    async queryLogs(id, f = {}) {
      if (!mine(id)) return [];
      return d.logs.filter((l) => (!f.service || l.service === f.service) && (!f.traceId || l.traceId === f.traceId) && (!f.contains || l.message.toLowerCase().includes(f.contains.toLowerCase())));
    },
    async getTrace(id, traceId) {
      return mine(id) ? d.spans.filter((s) => s.traceId === traceId) : [];
    },
    async querySpans(id, f = {}) {
      if (!mine(id)) return [];
      return d.spans.filter((s) => (!f.service || s.service === f.service) && (f.statusCode === undefined || s.statusCode === f.statusCode));
    },
    async listChanges(id, f = {}) {
      if (!mine(id)) return [];
      return d.revisions.filter(
        (r) =>
          (!f.objectKind || r.objectKind === f.objectKind) &&
          (!f.objectName || r.objectName === f.objectName) &&
          (f.sinceMs === undefined || r.committedAtMs >= f.sinceMs) &&
          (f.untilMs === undefined || r.committedAtMs <= f.untilMs),
      );
    },
    async requests(id) {
      return mine(id) ? d.requests : [];
    },
    async metrics(id) {
      return mine(id) ? d.metrics : [];
    },
    async page(id, kind, limit, offset): Promise<Page<unknown>> {
      const all: { id: string }[] = !mine(id) ? [] : { requests: d.requests, metrics: d.metrics, logs: d.logs, spans: d.spans, revisions: d.revisions }[kind];
      return { total: all.length, limit, offset, items: all.slice(offset, offset + limit) };
    },
  };
}

const byId = <T extends { id: string }>(xs: T[]) => [...xs].sort((a, b) => a.id.localeCompare(b.id));
const ids = (xs: { id: string }[]) => xs.map((x) => x.id).sort();
/** Normalises optional fields so "absent" and "undefined" compare equal across adapters. */
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));

function telemetryContract(label: string, setup: () => Promise<{ ports: Telemetry; runId: string; d: ScenarioData }>) {
  describe(`telemetry contract: ${label}`, () => {
    let ports: Telemetry;
    let runId: string;
    let d: ScenarioData;
    beforeAll(async () => {
      ({ ports, runId, d } = await setup());
    });

    it("MetricsQuery: all series, lossless (name, labels, window, value)", async () => {
      expect(plain(byId(await ports.querySeries(runId)))).toEqual(plain(byId(d.metrics)));
    });
    it("MetricsQuery: filter by name and by label subset", async () => {
      const byName = await ports.querySeries(runId, { name: "upstream_cx_overflow" });
      expect(ids(byName)).toEqual(ids(d.metrics.filter((m) => m.name === "upstream_cx_overflow")));
      const edge = await ports.querySeries(runId, { labels: { reporter: "gateway-edge" } });
      expect(ids(edge)).toEqual(ids(d.metrics.filter((m) => m.labels.reporter === "gateway-edge")));
      expect(edge.length).toBeGreaterThan(0);
    });
    it("LogQuery: all lines, and filters by service, trace id and substring", async () => {
      expect(plain(byId(await ports.queryLogs(runId)))).toEqual(plain(byId(d.logs)));
      const t = d.logs[0].traceId!;
      expect(ids(await ports.queryLogs(runId, { traceId: t }))).toEqual(ids(d.logs.filter((l) => l.traceId === t)));
      expect(ids(await ports.queryLogs(runId, { service: "payments-api" }))).toEqual(ids(d.logs.filter((l) => l.service === "payments-api")));
      expect(ids(await ports.queryLogs(runId, { contains: "overflow" }))).toEqual(ids(d.logs.filter((l) => l.message.includes("overflow"))));
    });
    it("TraceQuery: a whole trace by id; spans by service and status", async () => {
      const t = d.spans[0].traceId;
      expect(plain(byId(await ports.getTrace(runId, t)))).toEqual(plain(byId(d.spans.filter((s) => s.traceId === t))));
      expect(ids(await ports.querySpans(runId, { statusCode: 503 }))).toEqual(ids(d.spans.filter((s) => s.statusCode === 503)));
      expect(ids(await ports.querySpans(runId, { service: "payments-api" }))).toEqual(ids(d.spans.filter((s) => s.service === "payments-api")));
    });
    it("ChangeEvent: revisions with author, merge/sync times and message, filterable by object and time", async () => {
      const all = await ports.listChanges(runId);
      expect(plain(byId(all))).toEqual(plain(byId(d.revisions)));
      const r: ConfigRevision = d.revisions[0];
      expect(ids(await ports.listChanges(runId, { objectKind: r.objectKind, objectName: r.objectName }))).toEqual(ids(d.revisions.filter((x) => x.objectName === r.objectName && x.objectKind === r.objectKind)));
      expect(await ports.listChanges(runId, { sinceMs: r.committedAtMs + 1 })).toEqual([]);
      expect(ids(await ports.listChanges(runId, { untilMs: r.committedAtMs }))).toEqual(ids(d.revisions.filter((x) => x.committedAtMs <= r.committedAtMs)));
    });
    it("ObservationStore: requests and metrics for the run; paging covers everything exactly once", async () => {
      const reqs = await ports.requests(runId);
      expect(reqs.length).toBe(d.requests.length);
      expect(plain(byId(reqs).slice(0, 50))).toEqual(plain(byId(d.requests).slice(0, 50)));
      expect(ids(await ports.metrics(runId))).toEqual(ids(d.metrics));
      const seen: string[] = [];
      for (let off = 0; ; off += 1000) {
        const p = await ports.page(runId, "requests", 1000, off);
        expect(p.total).toBe(d.requests.length);
        if (p.items.length === 0) break;
        seen.push(...(p.items as { id: string }[]).map((x) => x.id));
      }
      expect(seen.length).toBe(d.requests.length);
      expect(new Set(seen).size).toBe(seen.length);
      const logs = await ports.page(runId, "logs", 2, 0);
      expect(logs).toMatchObject({ total: d.logs.length, limit: 2, offset: 0 });
    });
    it("an unknown run id returns nothing (never another run's data, Section 8)", async () => {
      const ghost = "RUN-DOES-NOT-EXIST";
      expect(await ports.querySeries(ghost)).toEqual([]);
      expect(await ports.queryLogs(ghost)).toEqual([]);
      expect(await ports.getTrace(ghost, d.spans[0].traceId)).toEqual([]);
      expect(await ports.listChanges(ghost)).toEqual([]);
      expect(await ports.requests(ghost)).toEqual([]);
      expect((await ports.page(ghost, "metrics", 10, 0)).total).toBe(0);
    });
    it("an unknown trace id returns an empty trace, not a near match", async () => {
      expect(await ports.getTrace(runId, "0".repeat(32))).toEqual([]);
    });
  });
}

telemetryContract("fixture reference (scenario A, in-test oracle)", async () => {
  const d = data();
  return { ports: fixtureReference(d, "RUN-FIXTURE"), runId: "RUN-FIXTURE", d };
});

const PG = await pgAvailable();
let db: TestDb | undefined;
if (PG) {
  telemetryContract("Postgres (PgObservationStore, scenario A replayed)", async () => {
    db = await openTestDb();
    await resetScenarioTables(db.sql);
    const d = data();
    const run = await new PgScenarioStore(db.sql).createRun({
      scenarioId: d.id, title: d.title, description: d.description, seed: 42, windowStartMs: d.windowStartMs, windowEndMs: d.windowEndMs,
      evaluationMs: d.evaluationMs, context: d.context, requests: d.requests, metrics: d.metrics, logs: d.logs, spans: d.spans, revisions: d.revisions,
    });
    return { ports: new PgObservationStore(db.sql), runId: run.id, d };
  });
  afterAll(async () => {
    await db?.close();
  });
} else {
  describe("telemetry contract: Postgres", () => {
    it.skip(`skipped: ${PG_SKIP_REASON}`, () => {});
  });
}

// ChangeEvent through the four R10 source adapters (Git, GitOps, Kubernetes audit, feature flags), fixture-backed:
// the same ChangeEvent assertions as the shared suite. Per-adapter contracts: tests/contracts/changes.contract.test.ts.
describe("telemetry contract: ChangeEvent over the four source adapters (fixture-backed, scenario A)", () => {
  const d = data();
  const port: ChangeEvent = fixtureChangeEvent(d, "RUN-FIXTURE");
  it("revisions with author, merge/sync times and message, filterable by object and time", async () => {
    expect(plain(byId(await port.listChanges("RUN-FIXTURE")))).toEqual(plain(byId(d.revisions)));
    const r: ConfigRevision = d.revisions[0];
    expect(ids(await port.listChanges("RUN-FIXTURE", { objectKind: r.objectKind, objectName: r.objectName }))).toEqual(ids(d.revisions.filter((x) => x.objectName === r.objectName && x.objectKind === r.objectKind)));
    expect(await port.listChanges("RUN-FIXTURE", { sinceMs: r.committedAtMs + 1 })).toEqual([]);
    expect(ids(await port.listChanges("RUN-FIXTURE", { untilMs: r.committedAtMs }))).toEqual(ids(d.revisions.filter((x) => x.committedAtMs <= r.committedAtMs)));
  });
  it("an unknown run id returns nothing", async () => {
    expect(await port.listChanges("RUN-DOES-NOT-EXIST")).toEqual([]);
  });
});

// Live adapters (Prometheus / Loki / Tempo) need the observability stack with a replayed run. Opt in with
//   pnpm infra:up && tsx scripts/telemetry/replay.ts --run A && LIVE_TELEMETRY_RUN=A pnpm test
// (LIVE_TELEMETRY_SCENARIO defaults to the run key; backend URLs come from PROMETHEUS_URL / LOKI_URL / TEMPO_URL).
const LIVE_RUN = process.env.LIVE_TELEMETRY_RUN;
describe.skipIf(!LIVE_RUN)("telemetry contract: live adapters (Prometheus, Loki, Tempo) against a replayed run [LIVE_TELEMETRY_RUN]", () => {
  const sid = process.env.LIVE_TELEMETRY_SCENARIO ?? LIVE_RUN ?? "A";
  it("MetricsQuery (PromQL): every series of the run, names and values as in the fixture", async () => {
    const sc = scenario(sid);
    const lt = createLiveTelemetry(staticRun({ key: LIVE_RUN!, startMs: sc.windowStartMs, endMs: sc.windowEndMs }));
    const { manifest } = buildReplay(sc, { runKey: LIVE_RUN! });
    const series = await lt.metrics.querySeries(LIVE_RUN!);
    expect(series.length).toBe(manifest.expected.metricSeries);
    const want = new Map(sc.metrics.map((m) => [m.id, m]));
    expect(series.every((s) => want.get(s.id)?.value === s.value && want.get(s.id)?.name === s.name)).toBe(true);
  });
  it("LogQuery (LogQL): every line, ids and trace ids as in the fixture", async () => {
    const sc = scenario(sid);
    const lt = createLiveTelemetry(staticRun({ key: LIVE_RUN!, startMs: sc.windowStartMs, endMs: sc.windowEndMs }));
    const logs = await lt.logs.queryLogs(LIVE_RUN!);
    expect(logs.length).toBe(buildReplay(sc, { runKey: LIVE_RUN! }).manifest.expected.logs);
    expect(logs.every((l) => sc.logs.find((x) => x.id === l.id)?.traceId === l.traceId)).toBe(true);
  });
  it("TraceQuery (TraceQL): every error trace complete (tail sampling keeps errors)", async () => {
    const sc = scenario(sid);
    const lt = createLiveTelemetry(staticRun({ key: LIVE_RUN!, startMs: sc.windowStartMs, endMs: sc.windowEndMs }));
    for (const t of buildReplay(sc, { runKey: LIVE_RUN! }).manifest.expected.errorTraceIds) {
      expect((await lt.traces.getTrace(LIVE_RUN!, t)).length).toBe(sc.spans.filter((s) => s.traceId === t).length);
    }
  });
});

describe("telemetry contract: adapters still to be built", () => {
  // Fixture mode serves metrics/logs/traces from the Postgres copy of the fixture (PgObservationStore, covered above);
  // a file-backed Metrics/Log/TraceQuery adapter would live in packages/adapters/src/fixtures, which has only the loader.
  it.todo("file-backed fixture adapter for MetricsQuery/LogQuery/TraceQuery in packages/adapters/src/fixtures (fixture mode reads the Postgres copy instead)");
});
