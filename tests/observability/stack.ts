// Helpers for the opt-in tests that run against the REAL observability stack
// (infra/docker-compose.observability.yml: OTel Collector -> Prometheus / Loki / Tempo, Grafana).
// Nothing here is mocked except where a function says so: data goes over OTLP/HTTP into the running
// Collector and is read back through the live PromQL / LogQL / TraceQL adapters.

import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogLine, LogQuery, MetricSample, MetricsQuery, ScenarioRun, TraceQuery, TraceSpan } from "@ops/core";
import { OtlpHttpJsonExporter, buildReplay, type ReplayBatch, type ReplayManifest, type ScenarioData } from "@ops/adapters";
import { selectTelemetry, type TelemetrySelection } from "../../apps/web/src/server/telemetry/select";
import { repo } from "../helpers";

export const URLS = {
  prometheus: process.env.PROMETHEUS_URL ?? "http://localhost:9090",
  loki: process.env.LOKI_URL ?? "http://localhost:3110",
  tempo: process.env.TEMPO_URL ?? "http://localhost:3200",
  collectorHealth: process.env.OTEL_COLLECTOR_HEALTH_URL ?? "http://localhost:13133",
  grafana: process.env.GRAFANA_URL ?? "http://localhost:3300",
  otlp: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://localhost:4318",
};

export const COMPOSE_FILE = repo("infra/docker-compose.observability.yml");
export const COLLECTOR_SERVICE = process.env.OTEL_COLLECTOR_SERVICE ?? "otel-collector";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const iso = (ms: number) => new Date(ms).toISOString();

export async function ok(url: string, timeoutMs = 2000): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })).ok;
  } catch {
    return false;
  }
}

export async function backendsReady() {
  const [collector, prometheus, loki, tempo] = await Promise.all([
    ok(`${URLS.collectorHealth}/`),
    ok(`${URLS.prometheus}/-/ready`),
    ok(`${URLS.loki}/ready`),
    ok(`${URLS.tempo}/ready`),
  ]);
  return { collector, prometheus, loki, tempo };
}

/** Polls `fn` until it returns a truthy value or the deadline passes; returns the last value. */
export async function waitFor<T>(fn: () => Promise<T>, timeoutMs: number, everyMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch {
      last = undefined as T;
    }
    if (Date.now() > deadline) return last;
    await sleep(everyMs);
  }
}

/** docker compose -f infra/docker-compose.observability.yml <verb> otel-collector */
export function compose(verb: "stop" | "start", service = COLLECTOR_SERVICE) {
  execFileSync("docker", ["compose", "-f", COMPOSE_FILE, verb, service], { stdio: "pipe", timeout: 60_000 });
}

export interface PromAlert {
  labels: Record<string, string>;
  state: "pending" | "firing";
  activeAt: string;
}
export async function promAlerts(): Promise<PromAlert[]> {
  const r = await fetch(`${URLS.prometheus}/api/v1/alerts`, { signal: AbortSignal.timeout(3000) });
  return ((await r.json()) as { data: { alerts: PromAlert[] } }).data.alerts;
}

/** A replay of a fixture scenario into the running Collector (OTLP/HTTP JSON), with a spool for outages. */
export function makeReplay(sc: ScenarioData, runKey: string, opts: { live?: boolean; speed?: number; startWallMs?: number } = {}) {
  const startWall = opts.startWallMs ?? Date.now() + 2000;
  const { batches, manifest } = buildReplay(sc, {
    runKey,
    timeShiftMs: opts.live ? startWall - sc.windowStartMs : 0,
    timeScale: opts.live ? (opts.speed ?? 1) : 1,
  });
  const spoolDir = mkdtempSync(join(tmpdir(), "cha-bagan-obs-spool-"));
  const exporter = new OtlpHttpJsonExporter({ endpoint: URLS.otlp, spoolDir, log: () => {} });
  return { batches, manifest, exporter, spoolDir };
}

export async function sendAll(exporter: OtlpHttpJsonExporter, batches: ReplayBatch[]) {
  let delivered = 0;
  let spooled = 0;
  for (const b of batches) {
    const r = await exporter.export(b.signal, b.body, b.records);
    if (r.ok) delivered++;
    else spooled++;
  }
  return { delivered, spooled };
}

/** The window a run occupies on the emitted timeline (shifted in live mode). */
export function runWindow(manifest: ReplayManifest, live: boolean) {
  return live
    ? { startMs: manifest.window.shiftedStartMs, endMs: manifest.window.shiftedEndMs }
    : { startMs: manifest.window.startMs, endMs: manifest.window.endMs };
}

/**
 * STAND-IN (in-memory, not Postgres): the second, independent telemetry path the web app fails over to.
 * In the app this is PgObservationStore (the Postgres copy of the run); here it serves the same fixture rows
 * from memory so the test does not write to the shared dev/test database. Only the LIVE side is under test.
 */
export function inMemoryBackupPath(sc: ScenarioData, runId: string, opts: { fail?: boolean } = {}): MetricsQuery & LogQuery & TraceQuery & { calls: number } {
  const self = {
    calls: 0,
    async querySeries(id: string): Promise<MetricSample[]> {
      self.calls++;
      if (opts.fail) throw Object.assign(new Error("connect ECONNREFUSED (stand-in backup path down)"), { code: "ECONNREFUSED" });
      return id === runId ? sc.metrics : [];
    },
    async queryLogs(id: string): Promise<LogLine[]> {
      self.calls++;
      if (opts.fail) throw Object.assign(new Error("connect ECONNREFUSED (stand-in backup path down)"), { code: "ECONNREFUSED" });
      return id === runId ? sc.logs : [];
    },
    async getTrace(id: string, traceId: string): Promise<TraceSpan[]> {
      self.calls++;
      return id === runId ? sc.spans.filter((s) => s.traceId === traceId) : [];
    },
    async querySpans(id: string): Promise<TraceSpan[]> {
      self.calls++;
      if (opts.fail) throw Object.assign(new Error("connect ECONNREFUSED (stand-in backup path down)"), { code: "ECONNREFUSED" });
      return id === runId ? sc.spans : [];
    },
  };
  return self;
}

/**
 * The web app's real composition (apps/web/src/server/telemetry/select.ts) in live mode, with the run id used
 * as the ops_run key. Backend URLs can be overridden (e.g. a dead port) to force a failover.
 */
export function liveSelection(
  sc: ScenarioData,
  run: Pick<ScenarioRun, "id" | "windowStartMs" | "windowEndMs">,
  opts: { env?: Record<string, string>; backup?: MetricsQuery & LogQuery & TraceQuery } = {},
): TelemetrySelection {
  return selectTelemetry({
    fixture: opts.backup ?? inMemoryBackupPath(sc, run.id),
    scenarios: { getRun: async (id: string) => (id === run.id ? ({ ...run, scenarioId: sc.id } as ScenarioRun) : null) },
    env: {
      TELEMETRY_ADAPTER: "live",
      TELEMETRY_RUN_KEY: "run",
      PROMETHEUS_URL: URLS.prometheus,
      LOKI_URL: URLS.loki,
      TEMPO_URL: URLS.tempo,
      OTEL_COLLECTOR_HEALTH_URL: URLS.collectorHealth,
      GRAFANA_URL: URLS.grafana,
      ...opts.env,
    },
  });
}
