// Replays a scenario's request observations, metric series, log lines and trace spans into the
// OpenTelemetry Collector as OTLP/HTTP JSON (R7). Every record is tagged ops.run=<run key>.
//
//   tsx scripts/telemetry/replay.ts --scenario A                      # backfill with original timestamps (idempotent)
//   tsx scripts/telemetry/replay.ts --scenario A --run A-faults --faults all
//   tsx scripts/telemetry/replay.ts --scenario A --faults broken-traceparent,split-sampler,dropped-exemplars
//   tsx scripts/telemetry/replay.ts --scenario A --run A-live --live --speed 5    # onto the wall clock; alerts fire
//   tsx scripts/telemetry/replay.ts --scenario A --run A-outage --wait-collector 180   # survive a collector outage
//   tsx scripts/telemetry/replay.ts --flush-spool --run A-outage                   # resend only undelivered batches
//   tsx scripts/telemetry/replay.ts --scenario A --outage 90          # stop the collector container for 90 s mid-replay
//
// Collector unreachable -> each undelivered batch is spooled (content-addressed, so never twice) and
// the run is reported DEGRADED with exact counts; nothing is silently dropped and nothing is re-sent
// that the collector already accepted.

import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadScenarioFile } from "../../packages/adapters/src/fixtures/loadScenario";
import { OtlpHttpJsonExporter } from "../../packages/adapters/src/telemetry/otlp";
import { buildReplay, type ReplayFaults } from "../../packages/adapters/src/telemetry/replay";

const root = resolve(import.meta.dirname, "..", "..");
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string, d?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : d;
};

export function scenarioPath(id: string): string {
  for (const p of [`fixtures/scenario-${id}.compact.json`, `fixtures/advanced/scenario-${id}.compact.json`]) {
    if (existsSync(resolve(root, p))) return resolve(root, p);
  }
  throw new Error(`no fixture for scenario ${id}`);
}

export function parseFaults(spec: string | undefined): ReplayFaults {
  if (!spec) return {};
  const all = spec === "all";
  const has = (k: string) => all || spec.split(",").map((s) => s.trim()).includes(k);
  return { brokenTraceparent: has("broken-traceparent"), splitTailSampler: has("split-sampler"), droppedExemplars: has("dropped-exemplars") };
}

export const spoolDirFor = (run: string) => join(tmpdir(), "cha-bagan-otlp-spool", run.replace(/[^a-zA-Z0-9_.-]/g, "_"));
const COLLECTOR_CONTAINER = process.env.OTEL_COLLECTOR_CONTAINER ?? "chabagan-infra-otel-collector-1";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const iso = (ms: number) => new Date(ms).toISOString();

async function collectorUp(): Promise<boolean> {
  try {
    const r = await fetch("http://localhost:13133/", { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

async function main() {
  const scenarioId = opt("scenario", "A")!;
  const run = opt("run", scenarioId)!;
  const endpoint = opt("endpoint", process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://localhost:4318")!;
  const spoolDir = spoolDirFor(run);
  const exporter = new OtlpHttpJsonExporter({ endpoint, spoolDir });

  if (flag("flush-spool")) {
    const before = exporter.spoolCount();
    const r = await exporter.flushSpool();
    console.log(`[replay] flush-spool run=${run}: ${before} batch(es) spooled, sent ${r.sent} (${r.records} records), failed ${r.failed}, left ${exporter.spoolCount()}`);
    process.exit(r.failed ? 1 : 0);
  }

  const live = flag("live");
  const speed = Number(opt("speed", "1"));
  const faults = parseFaults(opt("faults"));
  const sc = loadScenarioFile(scenarioPath(scenarioId));
  const startWall = Date.now() + 2000;
  const { batches, manifest } = buildReplay(sc, {
    runKey: run,
    faults,
    timeShiftMs: live ? startWall - sc.windowStartMs : 0,
    timeScale: live ? speed : 1,
  });

  const outDir = join(tmpdir(), "cha-bagan-replay");
  mkdirSync(outDir, { recursive: true });
  const manifestFile = join(outDir, `${run.replace(/[^a-zA-Z0-9_.-]/g, "_")}.manifest.json`);
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));

  console.log(`[replay] scenario ${sc.id} "${sc.title}" -> run ${run} via ${endpoint}`);
  console.log(
    `[replay] ${manifest.expected.requests} requests -> ${manifest.expected.requestSeries} edge_requests_total series; ` +
      `${manifest.expected.metricSeries} metric series; ${manifest.expected.logs} logs; ${manifest.expected.spans} spans in ${manifest.expected.traces} traces; ` +
      `${manifest.expected.exemplars} exemplars`,
  );
  console.log(`[replay] mode: ${live ? `LIVE (wall clock, ${speed}x: ${iso(manifest.window.shiftedStartMs)} .. ${iso(manifest.window.shiftedEndMs)})` : `BACKFILL (original timestamps ${iso(sc.windowStartMs)} .. ${iso(sc.windowEndMs)})`}`);
  const fl = Object.entries(faults).filter(([, v]) => v).map(([k]) => k);
  if (fl.length) {
    console.log(`[replay] injected faults: ${fl.join(", ")}`);
    if (manifest.injected.brokenSpans.length) console.log(`         broken traceparent on ${manifest.injected.brokenSpans.map((s) => s.id).join(", ")}`);
    if (manifest.injected.droppedSpans.length) console.log(`         split tail sampler dropped ${manifest.injected.droppedSpans.map((s) => s.id).join(", ")} (simulated second collector replica)`);
    if (faults.droppedExemplars) console.log(`         ${manifest.injected.exemplarsDropped} exemplar(s) dropped`);
  }

  // Optional: stop the collector container for N seconds part-way through (R7 outage drill).
  const outageS = Number(opt("outage", "0"));
  let outageStartedAt: number | undefined;
  let outageTimer: ReturnType<typeof setTimeout> | undefined;
  const startOutage = async () => {
    if (!outageS || outageStartedAt) return;
    // Let batches already accepted clear the tail sampler's 5 s decision window first: traces still
    // waiting for a sampling decision live only in collector memory and die with the process (a
    // known limitation of tail sampling without a persistent queue, reported separately).
    await sleep(8000);
    outageStartedAt = Date.now();
    console.log(`[replay] OUTAGE: docker stop ${COLLECTOR_CONTAINER} at ${iso(outageStartedAt)} for ${outageS} s`);
    execFileSync("docker", ["stop", COLLECTOR_CONTAINER], { stdio: "ignore" });
    outageTimer = setTimeout(() => {
      execFileSync("docker", ["start", COLLECTOR_CONTAINER], { stdio: "ignore" });
      console.log(`[replay] OUTAGE over: docker start ${COLLECTOR_CONTAINER} at ${iso(Date.now())}`);
    }, outageS * 1000);
  };

  let ok = 0;
  let spooled = 0;
  let records = 0;
  let spooledRecords = 0;
  const half = Math.floor(batches.length / 2);
  for (let i = 0; i < batches.length; i++) {
    const b = batches[i];
    if (i === half) await startOutage();
    if (live) {
      const wait = b.sendAtMs - Date.now();
      if (wait > 0) await sleep(wait);
    }
    const r = await exporter.export(b.signal, b.body, b.records);
    if (r.ok) {
      ok++;
      records += b.records;
    } else {
      spooled++;
      spooledRecords += b.records;
      console.log(`[replay] DEGRADED ${b.signal} batch "${b.note}" not delivered (${r.error}); spooled ${r.spooled ? "to " + r.spooled : "(spooling off)"}`);
    }
  }
  console.log(`[replay] delivered ${ok}/${batches.length} batches (${records} records); spooled ${spooled} batches (${spooledRecords} records)`);

  // Wait for the collector to return and forward only what was not accepted (no double counting).
  const waitS = Number(opt("wait-collector", outageS ? String(outageS + 60) : "0"));
  if (exporter.spoolCount() > 0 && waitS > 0) {
    const deadline = Date.now() + waitS * 1000;
    console.log(`[replay] waiting up to ${waitS} s for the collector to come back...`);
    while (Date.now() < deadline && !(await collectorUp())) await sleep(2000);
    await sleep(3000); // receivers start a moment after health turns green
    for (let attempt = 0; attempt < 10 && exporter.spoolCount() > 0; attempt++) {
      const f = await exporter.flushSpool();
      console.log(`[replay] flush-spool: sent ${f.sent} batch(es) (${f.records} records), failed ${f.failed}, left ${exporter.spoolCount()}`);
      if (exporter.spoolCount() > 0) await sleep(5000);
    }
  }
  if (outageTimer && outageStartedAt && Date.now() - outageStartedAt < outageS * 1000) {
    await sleep(outageS * 1000 - (Date.now() - outageStartedAt) + 500);
  }
  console.log(`[replay] manifest: ${manifestFile}`);
  console.log(
    exporter.spoolCount() > 0
      ? `[replay] RESULT: DEGRADED — ${exporter.spoolCount()} batch(es) still spooled in ${spoolDir}; run --flush-spool --run ${run} when the collector is back`
      : `[replay] RESULT: complete — all ${batches.length} batches accepted by the collector exactly once`,
  );
  console.log(`[replay] backends need ~10 s (tail-sampling decision wait + batching) before the data is queryable`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
