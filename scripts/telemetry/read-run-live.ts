// Reads one replayed run through the web app's live telemetry reader (apps/web/src/server/telemetry/{select,read}.ts)
// against the running stack and prints what an operator would see: per-signal path, degraded flag, label and gaps.
// The reader's second path (the Postgres copy in the app) is a STAND-IN here: the scenario's fixture rows from memory.
//
//   tsx scripts/telemetry/read-run-live.ts --run A-chaos-r7-xxxx --scenario A --start 2026-12-04T23:59:35.173Z --end 2026-12-05T00:02:05.173Z

import type { ScenarioRun } from "../../packages/core/src";
import { loadScenarioFile } from "../../packages/adapters/src/fixtures/loadScenario";
import { selectTelemetry } from "../../apps/web/src/server/telemetry/select";
import { readRunTelemetry } from "../../apps/web/src/server/telemetry/read";
import { scenarioPath } from "./replay";

const args = process.argv.slice(2);
const opt = (n: string, d?: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};

async function main() {
  const id = opt("run")!;
  const sc = loadScenarioFile(scenarioPath(opt("scenario", "A")!));
  const run = { id, windowStartMs: Date.parse(opt("start")!), windowEndMs: Date.parse(opt("end")!) };
  const mine = (r: string) => r === id;
  const backup = {
    querySeries: async (r: string) => (mine(r) ? sc.metrics : []),
    queryLogs: async (r: string) => (mine(r) ? sc.logs : []),
    getTrace: async (r: string, t: string) => (mine(r) ? sc.spans.filter((s) => s.traceId === t) : []),
    querySpans: async (r: string) => (mine(r) ? sc.spans : []),
  };
  const telemetry = selectTelemetry({
    fixture: backup,
    scenarios: { getRun: async (r: string) => (mine(r) ? ({ ...run, scenarioId: sc.id } as ScenarioRun) : null) },
    env: { ...process.env, TELEMETRY_ADAPTER: "live", TELEMETRY_RUN_KEY: "run" },
  });
  const r = await readRunTelemetry({ telemetry, observations: backup }, run);
  const live = telemetry.live!;
  const totals = await live.metrics.edgeRequestTotals(id).catch((e) => String(e));
  console.log(
    JSON.stringify(
      {
        at: new Date().toISOString(),
        run,
        window: [new Date(run.windowStartMs).toISOString(), new Date(run.windowEndMs).toISOString()],
        liveEdgeRequestTotal: Array.isArray(totals) ? totals.reduce((a, x) => a + x.value, 0) : totals,
        fixtureRequestTotal: sc.requests.length,
        degraded: r.source.degraded,
        label: r.source.label,
        signals: r.source.signals,
        gaps: r.source.gaps.map((g) => `${g.kind} [${g.signal}/${g.backend}] ${g.detail}`),
        pipeline: r.source.pipeline,
        collectorOutagesInWindow: await live.pipeline.outages(run.windowStartMs, run.windowEndMs + 60_000),
      },
      null,
      2,
    ),
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
