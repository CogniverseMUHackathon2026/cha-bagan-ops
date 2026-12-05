// R13 / Section 14B: drive the page-burn alert on the running stack and watch it fire AND clear.
//
//   tsx scripts/telemetry/check-alerts.ts                     # drive SLOPageBurn with a live replay of scenario A, watch fire + clear
//   tsx scripts/telemetry/check-alerts.ts --speed 2 --timeout 900
//   tsx scripts/telemetry/check-alerts.ts --history-only      # print the ALERTS firing/clearing intervals Prometheus holds
//
// How: scenario A (14.2% edge errors, burn ~142x against 99.9%) is replayed onto the wall clock over OTLP into the real
// Collector -> Prometheus remote write. The recording rules ops:edge_burn_rate:{5m,1h} and the alert SLOPageBurn
// (infra/prometheus/rules/platform.yml) do the rest. The script polls Prometheus /api/v1/alerts every 5 s and records
// every state transition, then prints the ALERTS{} intervals Prometheus itself stored for the last N hours (evidence
// for all the 14B alerts, including the ones this script does not drive).
// Exit code 1 if SLOPageBurn for this run did not both fire and clear.

import { buildReplay, OtlpHttpJsonExporter } from "../../packages/adapters/src/telemetry";
import { loadScenarioFile } from "../../packages/adapters/src/fixtures/loadScenario";
import { scenarioPath } from "./replay";

const args = process.argv.slice(2);
const opt = (n: string, d: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : d;
};
const flag = (n: string) => args.includes(`--${n}`);
const PROM = process.env.PROMETHEUS_URL ?? "http://localhost:9090";
const OTLP = process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://localhost:4318";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const iso = (ms: number) => new Date(ms).toISOString();

interface Alert {
  labels: Record<string, string>;
  state: string;
  activeAt: string;
  value?: string;
}

async function alerts(): Promise<Alert[]> {
  const r = await fetch(`${PROM}/api/v1/alerts`, { signal: AbortSignal.timeout(3000) });
  return ((await r.json()) as { data: { alerts: Alert[] } }).data.alerts;
}

const keyOf = (a: Alert) => `${a.labels.alertname}${a.labels.ops_run ? `{ops_run=${a.labels.ops_run},service=${a.labels.service}}` : ""}`;

export async function alertHistory(hours: number): Promise<string[]> {
  const end = Math.floor(Date.now() / 1000);
  const url = `${PROM}/api/v1/query_range?query=${encodeURIComponent("max by (alertname, alertstate, ops_run, service) (ALERTS)")}&start=${end - hours * 3600}&end=${end}&step=15`;
  const body = (await (await fetch(url)).json()) as { data: { result: Array<{ metric: Record<string, string>; values: Array<[number, string]> }> } };
  const out: string[] = [];
  for (const r of body.data.result.sort((a, b) => JSON.stringify(a.metric).localeCompare(JSON.stringify(b.metric)))) {
    const segs: Array<[number, number]> = [];
    let start = r.values[0][0];
    let prev = start;
    for (const [t] of r.values.slice(1)) {
      if (t - prev > 15) {
        segs.push([start, prev]);
        start = t;
      }
      prev = t;
    }
    segs.push([start, prev]);
    const m = r.metric;
    const name = `${m.alertname}[${m.alertstate}]${m.ops_run ? ` ops_run=${m.ops_run} service=${m.service}` : ""}`;
    out.push(`${name}: ${segs.map(([a, b]) => `${iso(a * 1000).slice(0, 19)}Z .. ${iso(b * 1000).slice(11, 19)}Z`).join(" | ")}`);
  }
  return out;
}

async function main() {
  const hours = Number(opt("history-hours", "24"));
  if (flag("history-only")) {
    console.log(`== ALERTS intervals stored by Prometheus, last ${hours} h (15 s resolution; a gap = cleared) ==`);
    for (const l of await alertHistory(hours)) console.log(`  ${l}`);
    return;
  }
  const speed = Number(opt("speed", "2"));
  const timeoutS = Number(opt("timeout", "900"));
  const run = opt("run", `A-r13-${Date.now().toString(36)}`);
  const sc = loadScenarioFile(scenarioPath(opt("scenario", "A")));
  const startWall = Date.now() + 2000;
  const { batches, manifest } = buildReplay(sc, { runKey: run, timeShiftMs: startWall - sc.windowStartMs, timeScale: speed });
  const exporter = new OtlpHttpJsonExporter({ endpoint: OTLP });

  console.log(`[alerts] ${iso(Date.now())} driving SLOPageBurn: scenario ${sc.id} live replay as ops_run=${run} at ${speed}x`);
  console.log(`[alerts] replay window on the wall clock: ${iso(manifest.window.shiftedStartMs)} .. ${iso(manifest.window.shiftedEndMs)}; ${manifest.expected.requests} requests, ${manifest.expected.errorRequests} errors`);
  const before = await alerts();
  console.log(`[alerts] alerts active before: ${before.map((a) => `${keyOf(a)}=${a.state}`).join(", ") || "(none)"}`);

  const states = new Map<string, string>(before.map((a) => [keyOf(a), a.state]));
  const timeline: string[] = [];
  const mine = `SLOPageBurn{ops_run=${run},service=payments-api}`;
  let fired: number | undefined;
  let cleared: number | undefined;
  let pending: number | undefined;
  let sendDone = false;
  let lastPrint = 0;

  // Sender: batches go out at their (compressed) wall-clock instants.
  const sender = (async () => {
    let ok = 0;
    for (const b of batches) {
      const wait = b.sendAtMs - Date.now();
      if (wait > 0) await sleep(wait);
      if ((await exporter.export(b.signal, b.body, b.records)).ok) ok++;
    }
    sendDone = true;
    console.log(`[alerts] ${iso(Date.now())} replay finished: ${ok}/${batches.length} batches accepted by the collector`);
  })();

  const deadline = Date.now() + timeoutS * 1000;
  while (Date.now() < deadline) {
    const now = Date.now();
    const cur = await alerts().catch(() => undefined);
    if (cur) {
      const seen = new Map(cur.map((a) => [keyOf(a), a]));
      for (const [k, a] of seen) {
        if (states.get(k) !== a.state) {
          const line = `${iso(now)}  ${k}: ${states.get(k) ?? "inactive"} -> ${a.state} (activeAt ${a.activeAt}, value ${a.value ?? "?"})`;
          timeline.push(line);
          console.log(`[alerts] ${line}`);
          states.set(k, a.state);
        }
      }
      for (const k of [...states.keys()]) {
        if (!seen.has(k)) {
          const line = `${iso(now)}  ${k}: ${states.get(k)} -> inactive (cleared)`;
          timeline.push(line);
          console.log(`[alerts] ${line}`);
          states.delete(k);
        }
      }
      if (seen.get(mine)?.state === "pending" && !pending) pending = now;
      if (seen.get(mine)?.state === "firing" && !fired) fired = now;
      if (fired && !seen.has(mine) && !cleared) cleared = now;
    }
    const burn = await fetch(`${PROM}/api/v1/query?query=${encodeURIComponent(`ops:edge_burn_rate:5m{ops_run="${run}"}`)}`)
      .then((r) => r.json() as Promise<{ data: { result: Array<{ value: [number, string] }> } }>)
      .then((j) => j.data.result[0]?.value[1] ?? "absent")
      .catch(() => "?");
    const burn1h = await fetch(`${PROM}/api/v1/query?query=${encodeURIComponent(`ops:edge_burn_rate:1h{ops_run="${run}"}`)}`)
      .then((r) => r.json() as Promise<{ data: { result: Array<{ value: [number, string] }> } }>)
      .then((j) => j.data.result[0]?.value[1] ?? "absent")
      .catch(() => "?");
    const b = `burn5m=${burn === "absent" || burn === "?" ? burn : Number(burn).toFixed(1)} burn1h=${burn1h === "absent" || burn1h === "?" ? burn1h : Number(burn1h).toFixed(1)}`;
    if (now - lastPrint >= 30_000) {
      console.log(`[alerts] ${iso(now)}  ${b}`);
      lastPrint = now;
    }
    if (cleared && sendDone) break;
    await sleep(5000);
  }
  await sender;

  console.log("\n== Timeline (polled /api/v1/alerts every 5 s) ==");
  for (const l of timeline) console.log(`  ${l}`);
  console.log(`\n== ALERTS intervals stored by Prometheus, last ${hours} h ==`);
  for (const l of await alertHistory(hours)) console.log(`  ${l}`);

  const okFire = !!fired;
  const okClear = !!cleared;
  console.log("");
  console.log(`${okFire ? "PASS" : "FAIL"}  SLOPageBurn fired for ops_run=${run}${fired ? ` at ${iso(fired)} (pending since ${pending ? iso(pending) : "?"}; replay started ${iso(startWall)})` : ""}`);
  console.log(`${okClear ? "PASS" : "FAIL"}  SLOPageBurn cleared for ops_run=${run}${cleared ? ` at ${iso(cleared)} (${Math.round((cleared - (fired ?? cleared)) / 1000)} s after firing; replay ended ${iso(manifest.window.shiftedEndMs)})` : ""}`);
  process.exit(okFire && okClear ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
