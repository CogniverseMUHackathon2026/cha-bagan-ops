// Checks R8: SLOs over 72 h of 1-minute counters (fixtures/advanced/slo-72h.json).
// Run: pnpm exec tsx scripts/check-r8.ts [path/to/slo-72h.json]
// Every expectation is derived from the fixture's own rows by an independent, deliberately simple
// computation here — never from the generator's "facts" block and never hard-coded — so any seed must pass.

import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import type { PlatformConfig } from "../packages/core/src/index";
import {
  advancedSloConfigFrom,
  availabilitySeries,
  evaluateR8,
  SeriesIndex,
  evaluateTier,
  OCCURRENCES,
  type SloCounterData,
} from "../packages/core/src/slo/advanced/index";
import { loadSloCountersFile } from "../packages/adapters/src/fixtures/loadScenario";

const root = resolve(import.meta.dirname, "..");
const file = resolve(process.argv[2] ?? resolve(root, "fixtures/advanced/slo-72h.json"));
const config = JSON.parse(readFileSync(resolve(root, "config/platform.json"), "utf-8")) as PlatformConfig;
const raw = JSON.parse(readFileSync(file, "utf-8"));
const data: SloCounterData = loadSloCountersFile(file);

let failures = 0;
const check = (label: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};
const close = (a: number | null | undefined, b: number, rel = 1e-9) => a !== null && a !== undefined && Math.abs(a - b) <= rel * Math.max(1, Math.abs(b));

// ---------------- independent reading of the raw rows ----------------
const N: number = raw.window.minutes;
const edgeCols: string[] = raw.edge_counters.columns;
const ec = (c: string) => edgeCols.indexOf(c);
const latCols: string[] = raw.latency_histogram.columns;
const merCols: string[] = raw.merchant_counters.columns;
const mc = (c: string) => merCols.indexOf(c);

const seen = new Array(N).fill(false);
for (const r of raw.edge_counters.rows) seen[r[ec("minute")]] = true;
for (const r of raw.latency_histogram.rows) seen[r[latCols.indexOf("minute")]] = true;
for (const r of raw.merchant_counters.rows) seen[r[mc("minute")]] = true;
const gapMinutes = seen.map((s, i) => (s ? -1 : i)).filter((i) => i >= 0);

// Per-route deltas with reset handling (increase = new value on a drop), keyed by the minute of the sample.
const byRoute = new Map<string, number[][]>();
for (const r of raw.edge_counters.rows) {
  const list = byRoute.get(r[ec("route")]) ?? [];
  list.push(r);
  byRoute.set(r[ec("route")], list);
}
const resetMinutes = new Set<number>();
const dTotal = new Map<number, number>();
const dErr = new Map<number, number>();
let negative = 0;
const singleMinute = new Map<number, number>(); // minute -> number of routes with a 1-minute delta
for (const rows of byRoute.values()) {
  rows.sort((a, b) => a[ec("minute")] - b[ec("minute")]);
  for (let i = 1; i < rows.length; i++) {
    const [m0, , t0, e0] = [rows[i - 1][ec("minute")], 0, rows[i - 1][ec("requests_total")], rows[i - 1][ec("errors_total")]];
    const [m1, , t1, e1] = [rows[i][ec("minute")], 0, rows[i][ec("requests_total")], rows[i][ec("errors_total")]];
    let dt = t1 - t0;
    let de = e1 - e0;
    if (dt < 0 || de < 0) {
      resetMinutes.add(m1);
      dt = t1;
      de = e1;
    }
    if (dt < 0 || de < 0) negative++;
    dTotal.set(m1, (dTotal.get(m1) ?? 0) + dt);
    dErr.set(m1, (dErr.get(m1) ?? 0) + de);
    if (m1 - m0 === 1) singleMinute.set(m1, (singleMinute.get(m1) ?? 0) + 1);
  }
}
const routes = byRoute.size;
const sumWindow = (from: number, to: number) => {
  let t = 0;
  let e = 0;
  for (let m = Math.max(0, from); m < to; m++) {
    t += dTotal.get(m) ?? 0;
    e += dErr.get(m) ?? 0;
  }
  return { t, e };
};

const cfg = advancedSloConfigFrom(config, "payments-api");
const allowed = 1 - cfg.objective;
const report = evaluateR8(data, cfg);

console.log(`\n=== R8 over ${N} minutes (${raw.window.start} → ${raw.window.end}), ${routes} routes, objective ${cfg.objective}, ${cfg.budgetingMethod}`);
console.log(`  ${report.availability.atEval.summary}`);
console.log(`  ${report.latency.atEval.summary}`);

// ---- all four tiers over real windows ----
console.log("\n--- all four tiers over real windows");
const ladder = [...cfg.ladder].sort((a, b) => a.tier - b.tier);
check(`ladder has ${ladder.length} tiers and all are evaluated`, report.availability.atEval.tiers.length === ladder.length && ladder.length === 4);
for (const t of report.availability.atEval.tiers) {
  const spec = ladder.find((x) => x.tier === t.tier)!;
  const L = sumWindow(N - spec.longWindowMin, N);
  const S = sumWindow(N - spec.shortWindowMin, N);
  const longBurn = L.e / L.t / allowed;
  const shortBurn = S.e / S.t / allowed;
  const expectFire = longBurn >= spec.threshold && shortBurn >= spec.threshold;
  check(
    `tier ${t.tier}: ${spec.longWindowMin} min window is real (coverage ${(t.long.coverage * 100).toFixed(1)}%) and burns match an independent recount`,
    t.long.minutes === spec.longWindowMin && t.long.coverage >= 0.99 && close(t.long.burn, longBurn, 1e-6) && close(t.short.burn, shortBurn, 1e-6),
    `long ${t.long.burn?.toFixed(2)}× vs ${longBurn.toFixed(2)}×, short ${t.short.burn?.toFixed(2)}× vs ${shortBurn.toFixed(2)}×`,
  );
  check(`tier ${t.tier}: decision ${t.state} agrees with the recount (fire=${expectFire})`, (t.state === "firing") === expectFire, t.explanation);
}

// ---- counter resets ----
console.log("\n--- counter resets");
const reportedResets = new Set(report.counterResets.map((r) => r.minute));
check(`resets found where a cumulative counter drops (${[...resetMinutes].join(", ") || "none"})`, resetMinutes.size === reportedResets.size && [...resetMinutes].every((m) => reportedResets.has(m)));
const avail = availabilitySeries(data);
const negSeries = avail.total.some((t, i) => t < 0 || avail.good[i] < 0 || avail.good[i] > t);
check("no negative rate anywhere (good ≤ total, both ≥ 0)", negative === 0 && !negSeries);
for (const m of resetMinutes) {
  check(`reset minute ${m}: increase equals the new counter value`, close(avail.total[m], dTotal.get(m) ?? NaN), `${avail.total[m]} vs ${dTotal.get(m)}`);
}
for (const r of report.counterResets) console.log(`    · ${r.text}`);

// ---- scrape gap: explicit no-data ----
console.log("\n--- scrape gap → no data, never zero errors");
const gapFrom = gapMinutes[0];
const gapTo = gapMinutes[gapMinutes.length - 1];
check(`scrape gap derived from rows (${gapMinutes.length} min) is reported`, gapMinutes.length > 0 && report.scrapeGaps.length > 0 && report.scrapeGaps[0].fromMinute === gapFrom && report.scrapeGaps[0].toMinute === gapTo);
if (gapMinutes.length > 0) {
  const nd = report.noDataAlerts.find((a) => a.fromIdx > gapFrom && a.fromIdx <= gapTo + 1);
  check(
    "a no-data alert fires during the gap and clears once samples return",
    !!nd && nd.fromIdx - gapFrom <= cfg.noData.afterMinutes && nd.toIdx !== null && nd.toIdx > gapTo,
    nd ? `alert minutes ${nd.fromIdx}–${nd.toIdx}` : "no alert",
  );
  const inside = Math.min(gapTo, gapFrom + cfg.noData.afterMinutes + 2);
  const atGap = evaluateR8(data, cfg, { asOfMs: data.startMs + (inside + 1) * data.stepMs, merchantTimelines: false });
  const t1 = atGap.availability.atEval.tiers[0];
  check(`evaluated inside the gap (minute ${inside}): decision no_data, tier ${t1.tier} state no_data — not "ok"`, atGap.availability.atEval.decision === "no_data" && t1.state === "no_data", t1.explanation);
  check("no-data explanation says the SLI is unknown, not healthy", /unknown, not healthy/.test(atGap.availability.atEval.noData.explanation));
  const all = sumWindow(0, N);
  const full = new SeriesIndex(avail, cfg.objective).window(N, N);
  check(
    "errors that happened during the gap are not lost: the next cumulative sample carries them",
    close(full.total, all.t, 1e-9) && close(full.bad, all.e, 1e-9),
    `${Math.round(full.bad)} errors / ${Math.round(full.total)} requests vs recount ${all.e} / ${all.t}`,
  );
}

// ---- latency SLI: queueing before the first 503 ----
console.log("\n--- latency SLI (threshold-based good events)");
const leIdx = latCols.findIndex((c) => c === `le_${cfg.latency.thresholdMs}`);
check(`latency threshold ${cfg.latency.thresholdMs} ms is a histogram bucket in the fixture`, leIdx >= 0);
const infIdx = latCols.findIndex((c) => /inf$/i.test(c));
const sustain = cfg.onset.sustainMinutes;
const firstRun = (bad: (m: number) => number | null) => {
  let run = 0;
  let start = -1;
  for (let m = 0; m < N; m++) {
    const b = bad(m);
    if (b === null) continue;
    if (b > 0) {
      if (run === 0) start = m;
      if (++run >= sustain) return start;
    } else run = 0;
  }
  return -1;
};
const latByMinute = new Map<number, number[]>();
for (const r of raw.latency_histogram.rows) latByMinute.set(r[latCols.indexOf("minute")], r);
const latOnset = firstRun((m) => {
  const r = latByMinute.get(m);
  if (!r) return null;
  return (r[infIdx] - r[leIdx]) / r[infIdx] - (1 - cfg.latency.objective);
});
const avOnset = firstRun((m) => (singleMinute.get(m) === routes && (dTotal.get(m) ?? 0) > 0 ? (dErr.get(m)! / dTotal.get(m)!) - allowed : null));
check(
  `latency degrades (queueing) before the first failing minute: latency onset minute ${latOnset}, availability onset minute ${avOnset}`,
  latOnset >= 0 && avOnset >= 0 && latOnset < avOnset && report.earlyWarning.latencyOnset?.idx === latOnset && report.earlyWarning.availabilityOnset?.idx === avOnset,
  report.earlyWarning.explanation,
);
check("latency SLI evaluated on the same four-tier ladder", report.latency.atEval.tiers.length === ladder.length);

// ---- per-merchant SLI ----
console.log("\n--- per-merchant SLI");
const merchants = new Map<string, Map<number, [number, number]>>();
for (const r of raw.merchant_counters.rows) {
  const id = r[mc("merchant_id")];
  const m = merchants.get(id) ?? new Map();
  m.set(r[mc("minute")], [r[mc("requests")], r[mc("errors")]]);
  merchants.set(id, m);
}
// A merchant failing 100% for a sustained stretch while the edge aggregate is inside its objective.
const healthyAgg = (m: number) => singleMinute.get(m) === routes && (dErr.get(m) ?? 0) / Math.max(1, dTotal.get(m) ?? 0) <= allowed;
const expectSurfaced: string[] = [];
for (const [id, rows] of merchants) {
  let run = 0;
  let best = 0;
  for (let m = 0; m < N; m++) {
    const r = rows.get(m);
    if (r && r[0] > 0 && r[1] === r[0] && healthyAgg(m)) best = Math.max(best, ++run);
    else if (r && r[0] > 0) run = 0;
  }
  if (best >= 60) expectSurfaced.push(id);
}
check(`merchants at 100% failure for ≥ 60 min inside a healthy aggregate: ${expectSurfaced.join(", ") || "none"}`, expectSurfaced.length > 0);
for (const id of expectSurfaced) {
  const m = report.merchants.find((x) => x.merchantId === id);
  check(`${id} is surfaced per merchant while the aggregate stays healthy`, !!m && m.surfaced && m.insideHealthyAggregate.length > 0, m?.explanation);
}
check("no healthy merchant is surfaced", report.surfacedMerchants.every((id) => expectSurfaced.includes(id)), report.surfacedMerchants.join(", "));

// ---- low-traffic guard ----
console.log("\n--- low-traffic guard");
const totals = [...merchants.entries()].map(([id, rows]) => [id, [...rows.values()].reduce((s, r) => s + r[0], 0)] as const).sort((a, b) => a[1] - b[1]);
const [lowId, lowEvents] = totals[0];
const low = report.merchants.find((m) => m.merchantId === lowId)!;
check(`lowest-traffic merchant ${lowId} (${lowEvents} requests in 72 h) is held by the guard`, report.lowTrafficMerchants.includes(lowId) && low.atEval.tiers[0].state === "insufficient_traffic", low.explanation);
// Counterfactual: one failure in its last active minute would read as a huge burn without the guard.
const lastMinute = Math.max(...[...merchants.get(lowId)!.entries()].filter(([, r]) => r[0] > 0).map(([m]) => m));
const injected: SloCounterData = {
  ...data,
  merchants: data.merchants.map((r) => (r.merchantId === lowId && r.minute === lastMinute ? { ...r, errors: Math.max(1, r.errors) } : r)),
};
const asOf = data.startMs + (lastMinute + 1) * data.stepMs;
const guarded = evaluateR8(injected, cfg, { asOfMs: asOf, merchantTimelines: false }).merchants.find((m) => m.merchantId === lowId)!;
const unguarded = evaluateR8(injected, advancedSloConfigFrom(config, "payments-api", { lowTrafficGuard: { minEventsLong: 0, minEventsShort: 0 } }), { asOfMs: asOf, merchantTimelines: false }).merchants.find((m) => m.merchantId === lowId)!;
check(
  `one injected failure for ${lowId}: the fast-burn tier pages without the guard and is held with it`,
  unguarded.atEval.tiers[0].state === "firing" && guarded.atEval.tiers[0].state === "insufficient_traffic" && guarded.atEval.tiers.filter((t) => t.state === "insufficient_traffic").every((t) => t.long.total < cfg.lowTrafficGuard.minEventsLong || t.short.total < cfg.lowTrafficGuard.minEventsShort),
  `unguarded: ${unguarded.atEval.tiers[0].explanation} | guarded: ${guarded.atEval.tiers.map((t) => `tier ${t.tier} ${t.state}`).join(", ")}`,
);

// ---- Occurrences vs Timeslices (Strategy chosen by configuration) ----
console.log("\n--- budgeting method: Occurrences vs Timeslices");
const occ = report.availability.budget;
const ts = evaluateR8(data, advancedSloConfigFrom(config, "payments-api", { budgetingMethod: "Timeslices" }), { merchantTimelines: false });
let badSlices = 0;
for (let m = 0; m < N; m++) {
  if (singleMinute.get(m) !== routes || (dTotal.get(m) ?? 0) === 0) continue;
  if (1 - dErr.get(m)! / dTotal.get(m)! < cfg.timesliceTarget) badSlices++;
}
const allW = sumWindow(0, N);
check("Occurrences: consumed = bad events in the data", occ.method === "Occurrences" && occ.unit === "events" && close(occ.consumed, allW.e, 1e-9), occ.explanation);
check(`Timeslices: consumed = minutes with SLI < ${cfg.timesliceTarget} (${badSlices})`, ts.availability.budget.method === "Timeslices" && ts.availability.budget.unit === "minutes" && ts.availability.budget.consumed === badSlices, ts.availability.budget.explanation);
check("the two strategies give different budget views of the same data", Math.abs(occ.consumedFraction - ts.availability.budget.consumedFraction) > 1e-6);
check("each strategy explains itself", /Occurrences:/.test(report.budgeting.explanation) && /Timeslices:/.test(ts.budgeting.explanation));

// ---- configuration, not constants ----
console.log("\n--- configuration drives the decision");
const loose = advancedSloConfigFrom(config, "payments-api", { objective: 0.99 });
const idx = new SeriesIndex(avail, loose.objective);
const t1Loose = evaluateTier(idx, N, ladder[0], { objective: 0.99, ladder, strategy: OCCURRENCES, guard: loose.lowTrafficGuard, noData: loose.noData });
check(
  "objective 99.9% → 99% on the same stored data divides every burn by 10",
  close(t1Loose.long.burn! * 10, report.availability.atEval.tiers[0].long.burn!, 1e-9),
  `${report.availability.atEval.tiers[0].long.burn?.toFixed(1)}× → ${t1Loose.long.burn?.toFixed(1)}×`,
);

// ---- export ----
console.log("\n--- OpenSLO and Prometheus export");
const os = report.exports.openSlo;
const pr = report.exports.prometheusRules;
check("OpenSLO: SLO documents for availability and latency", (os.match(/^kind: SLO$/gm) ?? []).length === 2 && /apiVersion: openslo\/v1/.test(os) && new RegExp(`budgetingMethod: ${cfg.budgetingMethod}`).test(os));
check(`OpenSLO: one AlertPolicy per tier plus no-data, per SLI (${(ladder.length + 1) * 2})`, (os.match(/^kind: AlertPolicy$/gm) ?? []).length === (ladder.length + 1) * 2);
check(`Prometheus: one alert per tier plus no-data, per SLI (${(ladder.length + 1) * 2})`, (pr.match(/- alert: /g) ?? []).length === (ladder.length + 1) * 2);
check(`Prometheus: tier 1 threshold = ${ladder[0].threshold} × ${allowed.toPrecision(3)}`, pr.includes(`> ${+(ladder[0].threshold * allowed).toPrecision(6)}`));
check("Prometheus: absent_over_time no-data alert and low-traffic guard in the alert expression", /absent_over_time/.test(pr) && new RegExp(`>= ${cfg.lowTrafficGuard.minEventsLong}`).test(pr));
const tsExport = ts.exports.openSlo;
check("Timeslices export carries timeSliceTarget and timeSliceWindow", /timeSliceTarget: /.test(tsExport) && /timeSliceWindow: 1m/.test(tsExport));

// ---- every rule explains itself ----
console.log("\n--- rules explain themselves");
check("reset, gap, guard, budgeting and ladder rules all have words", ["counter_reset", "scrape_gap", "guard.low_traffic", "guard.no_data", "budgeting.", "ladder.tier1"].every((k) => report.rules.some((r) => r.id.includes(k) && r.text.length > 20)));
for (const r of report.rules.slice(0, 12)) console.log(`    · ${r.id}: ${r.text}`);

// Cross-check against the generator's facts, if present (informational, never the source of an expectation).
if (raw.facts) {
  console.log(`\n  (fixture facts, for reference: reset ${raw.facts.counter_reset_minute}, gap ${raw.facts.scrape_gap_minutes?.join("–")}, failing merchant ${raw.facts.failing_merchant?.id}, low-traffic ${raw.facts.low_traffic_merchant})`);
}

console.log(`\n${failures === 0 ? "ALL R8 CHECKS PASSED" : `${failures} R8 CHECK(S) FAILED`} (${file})`);
process.exit(failures === 0 ? 0 : 1);
