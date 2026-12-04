// Prints the R1 evaluation for every generated scenario: honest indicator, exclusions with
// counterfactuals, both telemetry paths, the burn ladder and the budget. Run: pnpm slo:report

import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { evaluateSlo, sliFromMetrics, sloPolicyFor, type SloPolicy } from "@ops/core";
import { loadPlatformConfig, loadScenarioFile } from "@ops/adapters";

const root = resolve(import.meta.dirname, "..");
const config = loadPlatformConfig(resolve(root, "config/platform.json"));
const index = JSON.parse(readFileSync(resolve(root, "fixtures/index.json"), "utf-8"));
const only = process.argv[2];

const pct = (x: number, d = 2) => `${(x * 100).toFixed(d)}%`;
const n = (x: number) => Math.round(x).toLocaleString("en-US");

function report(file: string, policy: SloPolicy, label = "") {
  const s = loadScenarioFile(resolve(root, "fixtures", file));
  const ev = evaluateSlo({
    rows: s.requests,
    services: config.services,
    policy,
    ladder: config.burnLadder,
    nowMs: s.evaluationMs,
    dataStartMs: s.windowStartMs,
  });
  const mp = sliFromMetrics(s.metrics, policy.exclusions);

  console.log(`\n=== Scenario ${s.id}: ${s.title} ${label}`);
  console.log(`  objective ${pct(policy.objective, 1)} / ${policy.windowDays}d · history assumption: ${policy.historyAssumption}`);
  console.log(`  dashboard (raw attempts):  ${n(ev.raw.bad)} / ${n(ev.raw.total)} = ${pct(ev.raw.errorRate)} errors`);
  console.log(`  HONEST user-visible:       ${n(ev.measured.bad)} / ${n(ev.measured.total)} = ${pct(ev.measured.errorRate, 3)} errors · SLI ${pct(ev.measured.sli, 3)}`);
  console.log(
    `  metric path cross-check:   ${mp.available ? `${n(mp.counts.bad)} / ${n(mp.counts.total)} = ${pct(mp.counts.errorRate, 3)}` : "unavailable"}` +
      (mp.available ? (Math.abs(mp.counts.errorRate - ev.measured.errorRate) < 1e-9 ? "  ✓ both paths agree" : "  ✗ PATHS DISAGREE") : ""),
  );
  for (const x of ev.exclusions) {
    console.log(
      `    - ${x.label.padEnd(38)} removed ${n(x.removed).padStart(6)} · without it: ${pct(x.errorRateWithout, 3)} (${x.burnWithout.toFixed(1)}×)`,
    );
  }
  for (const t of ev.tiers) console.log(`  ${t.explanation}`);
  console.log(
    `  single-window (${ev.singleWindow.minutes}m only): ${ev.singleWindow.burn.toFixed(1)}× → ${ev.singleWindow.wouldFire ? "would page" : "would not page"}`,
  );
  console.log(
    `  budget: ${n(ev.budget.consumedFailures)} of ${n(ev.budget.allowedFailures)} allowed failures used (${pct(ev.budget.consumedFraction)}) · remaining ${pct(ev.budget.remainingFraction)}`,
  );
  console.log(`  DECISION: ${ev.decision.toUpperCase()}${ev.firing ? ` (tier ${ev.firing.tier})` : ""}`);
}

for (const sc of index.scenarios) {
  if (only && sc.id !== only) continue;
  report(sc.file, sloPolicyFor(config, "payments-api"));
}

if (!only || only === "A") {
  const base = sloPolicyFor(config, "payments-api");
  report("scenario-A.compact.json", { ...base, objective: 0.99 }, "(config changed: objective 99%)");
  report("scenario-A.compact.json", { ...base, historyAssumption: "clean_prior" }, "(config changed: clean prior history, errata #5)");
}
