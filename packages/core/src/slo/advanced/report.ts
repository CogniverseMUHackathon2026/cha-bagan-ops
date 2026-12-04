// R8 report: one call evaluates the 72 h of 1-minute counters — availability, latency and per-merchant
// SLIs — over the full ladder, minute by minute, and returns everything the API/UI needs in words and numbers.

import type { AdvancedSloConfig, SloCounterData } from "./types";
import { availabilitySeries, findScrapeGaps, isoAt, latencySeries, merchantSeries, type CountSeries, type RuleNote, type ScrapeGap } from "./series";
import { budgetingStrategy, type BudgetReport } from "./budgeting";
import {
  SeriesIndex,
  budgetAt,
  evaluateLadderAt,
  evaluateTimeline,
  type AlertInterval,
  type EvaluateArgs,
  type LadderEvaluation,
  type SeriesTimeline,
} from "./evaluator";
import { exportOpenSlo, exportPrometheusRules } from "./export";

export interface DegradationOnset {
  idx: number;
  atMs: number;
  /** Bad ratio of the first degraded minute. */
  ratio: number;
}

export interface SliReport {
  id: string;
  label: string;
  spec: string;
  objective: number;
  sliceTarget: number;
  atEval: LadderEvaluation;
  timeline: SeriesTimeline;
  budget: BudgetReport;
  /** First sustained run of minutes below objective (in the evaluation span). */
  onset: DegradationOnset | null;
  notes: RuleNote[];
}

export interface MerchantReport {
  merchantId: string;
  events: number;
  errors: number;
  errorRate: number;
  shareOfTraffic: number;
  atEval: LadderEvaluation;
  firing: AlertInterval[];
  /** Minutes where this merchant's SLI fired while the aggregate availability SLI did not. */
  insideHealthyAggregate: { fromIdx: number; toIdx: number; fromMs: number; toMs: number; minutes: number }[];
  surfaced: boolean;
  lowTraffic: boolean;
  explanation: string;
}

export interface EarlyWarning {
  latencyOnset: DegradationOnset | null;
  availabilityOnset: DegradationOnset | null;
  /** Minutes by which latency degradation preceded the first failing minute; null if not applicable. */
  leadMinutes: number | null;
  explanation: string;
}

export interface R8Report {
  service: string;
  window: { startMs: number; endMs: number; minutes: number };
  asOfMs: number;
  asOfIdx: number;
  config: AdvancedSloConfig;
  budgeting: { method: AdvancedSloConfig["budgetingMethod"]; explanation: string };
  availability: SliReport;
  latency: SliReport;
  merchants: MerchantReport[];
  surfacedMerchants: string[];
  lowTrafficMerchants: string[];
  scrapeGaps: ScrapeGap[];
  noDataAlerts: AlertInterval[];
  counterResets: RuleNote[];
  earlyWarning: EarlyWarning;
  /** Every rule's own explanation, in words (Specification pattern). */
  rules: { id: string; text: string }[];
  exports: { openSlo: string; prometheusRules: string };
}

export interface R8Options {
  /** Evaluate "as of" this time (default: end of data). The timeline still covers the whole data. */
  asOfMs?: number;
  /** Down-sampling step of timeline points (minutes). */
  pointStepMin?: number;
  /** Skip per-merchant timelines (cheaper) when only the point-in-time view is needed. */
  merchantTimelines?: boolean;
}

const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
const pct = (x: number, d = 2) => `${(x * 100).toFixed(d)}%`;

function firstOnset(s: CountSeries, objective: number, sustain: number, endIdx: number): DegradationOnset | null {
  const allowed = 1 - objective;
  let run = 0;
  let start = -1;
  for (let i = 0; i < Math.min(endIdx, s.length); i++) {
    if (!s.observed[i] || s.total[i] <= 0) continue; // no data neither extends nor breaks a run
    const bad = (s.total[i] - s.good[i]) / s.total[i];
    if (bad > allowed) {
      if (run === 0) start = i;
      run++;
      if (run >= sustain) {
        return { idx: start, atMs: s.startMs + start * s.stepMs, ratio: (s.total[start] - s.good[start]) / s.total[start] };
      }
    } else run = 0;
  }
  return null;
}

function firingMask(n: number, alerts: AlertInterval[], filter: (a: AlertInterval) => boolean): Uint8Array {
  const mask = new Uint8Array(n + 1);
  for (const a of alerts) {
    if (!filter(a)) continue;
    const to = a.toIdx ?? n + 1;
    for (let i = a.fromIdx; i < to && i <= n; i++) mask[i] = 1;
  }
  return mask;
}

function sliReport(series: CountSeries, objective: number, sliceTarget: number, cfg: AdvancedSloConfig, asOfIdx: number, pointStepMin: number): SliReport {
  const strategy = budgetingStrategy(cfg.budgetingMethod);
  const idx = new SeriesIndex(series, sliceTarget);
  const args: EvaluateArgs = { objective, ladder: cfg.ladder, strategy, guard: cfg.lowTrafficGuard, noData: cfg.noData };
  return {
    id: series.id,
    label: series.label,
    spec: series.spec,
    objective,
    sliceTarget,
    atEval: evaluateLadderAt(idx, asOfIdx, args),
    timeline: evaluateTimeline(idx, args, pointStepMin),
    budget: budgetAt(idx, asOfIdx, strategy, objective, cfg.windowDays, sliceTarget),
    onset: firstOnset(series, objective, cfg.onset.sustainMinutes, asOfIdx),
    notes: series.notes,
  };
}

export function evaluateR8(data: SloCounterData, cfg: AdvancedSloConfig, opts: R8Options = {}): R8Report {
  const n = data.minutes;
  const asOfIdx = opts.asOfMs === undefined ? n : Math.max(0, Math.min(n, Math.floor((opts.asOfMs - data.startMs) / data.stepMs)));
  const asOfMs = data.startMs + asOfIdx * data.stepMs;
  const step = opts.pointStepMin ?? 15;
  const strategy = budgetingStrategy(cfg.budgetingMethod);
  const gaps = findScrapeGaps(data);

  const availability = sliReport(availabilitySeries(data), cfg.objective, cfg.timesliceTarget, cfg, asOfIdx, step);
  const latency = sliReport(latencySeries(data, cfg.latency.thresholdMs), cfg.latency.objective, cfg.latency.objective, cfg, asOfIdx, step);
  const aggFiring = firingMask(n, availability.timeline.alerts, (a) => a.alert.startsWith("tier"));

  // Per-merchant SLIs.
  const mSeries = merchantSeries(data, gaps);
  let allEvents = 0;
  for (const s of mSeries.values()) for (let i = 0; i < Math.min(asOfIdx, s.length); i++) allEvents += s.total[i];
  const mArgs: EvaluateArgs = { objective: cfg.merchant.objective, ladder: cfg.ladder, strategy, guard: cfg.lowTrafficGuard, noData: cfg.noData };
  const merchants: MerchantReport[] = [];
  for (const [merchantId, s] of mSeries) {
    const idx = new SeriesIndex(s, cfg.merchant.objective);
    const atEval = evaluateLadderAt(idx, asOfIdx, mArgs);
    const timeline = opts.merchantTimelines === false ? null : evaluateTimeline(idx, mArgs, step);
    const firing = timeline ? timeline.alerts.filter((a) => a.alert.startsWith("tier")) : [];
    const mask = firingMask(n, firing, () => true);
    const inside: MerchantReport["insideHealthyAggregate"] = [];
    let i = 1;
    while (i <= n) {
      if (mask[i] && !aggFiring[i]) {
        const from = i;
        while (i <= n && mask[i] && !aggFiring[i]) i++;
        inside.push({ fromIdx: from, toIdx: i, fromMs: data.startMs + from * data.stepMs, toMs: data.startMs + i * data.stepMs, minutes: i - from });
      } else i++;
    }
    let events = 0;
    let good = 0;
    for (let k = 0; k < Math.min(asOfIdx, s.length); k++) {
      events += s.total[k];
      good += s.good[k];
    }
    const errors = events - good;
    const held = atEval.tiers.filter((t) => t.state === "insufficient_traffic");
    const lowTraffic = held.length > 0;
    const surfaced = inside.length > 0 || (atEval.firing !== null && availability.atEval.firing === null);
    const share = allEvents > 0 ? events / allEvents : 0;
    let explanation: string;
    if (surfaced) {
      const mins = inside.reduce((a, b) => a + b.minutes, 0);
      // Failure rate of this merchant over the stretch where it fired alone (from its own counts).
      let fe = 0;
      let ft = 0;
      for (const iv of inside) for (let k = Math.max(0, iv.fromIdx - 1); k < iv.toIdx - 1 && k < s.length; k++) if (s.observed[k]) {
        ft += s.total[k];
        fe += s.total[k] - s.good[k];
      }
      explanation =
        `${merchantId} carries ${pct(share, 2)} of traffic; its own SLI fired for ${fmt(mins)} min while the aggregate availability SLI did not` +
        (inside.length ? ` (first from ${isoAt(inside[0].fromMs)})` : "") +
        `, failing ${pct(ft > 0 ? fe / ft : 0, 1)} of its requests (${fmt(fe)}/${fmt(ft)}) over that stretch. So small a share moves the aggregate too little to cross any tier, so it is surfaced per merchant.`;
    } else if (lowTraffic) {
      explanation = `${merchantId}: ${fmt(events)} requests in the data; the low-traffic guard holds tier${held.length > 1 ? "s" : ""} ${held.map((t) => t.tier).join(", ")} — ${held[0].explanation}`;
    } else explanation = atEval.summary;
    merchants.push({ merchantId, events, errors, errorRate: events > 0 ? errors / events : 0, shareOfTraffic: share, atEval, firing, insideHealthyAggregate: inside, surfaced, lowTraffic, explanation });
  }

  const latOn = latency.onset;
  const avOn = availability.onset;
  const lead = latOn && avOn ? avOn.idx - latOn.idx : null;
  const earlyWarning: EarlyWarning = {
    latencyOnset: latOn,
    availabilityOnset: avOn,
    leadMinutes: lead,
    explanation:
      latOn && avOn
        ? lead !== null && lead > 0
          ? `Latency SLI degraded first: from ${isoAt(latOn.atMs)} (${pct(latOn.ratio, 1)} of requests over ${cfg.latency.thresholdMs} ms — queueing) to the first failing minute at ${isoAt(avOn.atMs)} (${pct(avOn.ratio, 1)} errors): ${lead} min of warning before the first 503s.`
          : `Availability degraded at ${isoAt(avOn.atMs)}, latency at ${isoAt(latOn.atMs)}; latency gave no lead.`
        : latOn
          ? `Latency degraded from ${isoAt(latOn.atMs)}; availability stayed within objective.`
          : avOn
            ? `Availability degraded from ${isoAt(avOn.atMs)} with no latency warning.`
            : "Neither SLI fell below its objective for a sustained run.",
  };

  const noDataAlerts = availability.timeline.alerts.filter((a) => a.alert === "no_data");
  const counterResets = availability.notes.filter((x) => x.rule === "counter_reset");
  const rules: { id: string; text: string }[] = [
    { id: "sli.availability", text: availability.spec },
    { id: "sli.latency", text: latency.spec },
    { id: "sli.merchant", text: `Per-merchant availability SLI at objective ${pct(cfg.merchant.objective, 3)}, evaluated on the same ladder as the aggregate.` },
    { id: `budgeting.${cfg.budgetingMethod}`, text: strategy.describe(cfg.timesliceTarget) },
    ...[...cfg.ladder].sort((a, b) => a.tier - b.tier).map((t) => ({ id: `ladder.tier${t.tier}`, text: `Tier ${t.tier}: ${t.longWindowMin} min AND ${t.shortWindowMin} min windows both burning ≥ ${t.threshold}× → ${t.action}.` })),
    { id: "guard.low_traffic", text: `Low-traffic guard: a tier may fire only with ≥ ${cfg.lowTrafficGuard.minEventsLong} events in its long window and ≥ ${cfg.lowTrafficGuard.minEventsShort} in its short window.` },
    { id: "guard.no_data", text: `No-data: a short window with known counts for < ${Math.round(cfg.noData.minShortWindowCoverage * 100)}% of its minutes reports no_data, and a no-data alert fires after ${cfg.noData.afterMinutes} min without a sample. A gap is never zero errors.` },
    ...[...availability.notes, ...latency.notes].filter((x) => x.rule !== "baseline").map((x, k) => ({ id: `data.${x.rule}.${k}`, text: x.text })),
    ...gaps.map((g, k) => ({ id: `data.scrape_gap.${k}`, text: g.text })),
  ];

  return {
    service: cfg.service,
    window: { startMs: data.startMs, endMs: data.endMs, minutes: n },
    asOfMs,
    asOfIdx,
    config: cfg,
    budgeting: { method: cfg.budgetingMethod, explanation: strategy.describe(cfg.timesliceTarget) },
    availability,
    latency,
    merchants: merchants.sort((a, b) => Number(b.surfaced) - Number(a.surfaced) || b.errorRate - a.errorRate),
    surfacedMerchants: merchants.filter((m) => m.surfaced).map((m) => m.merchantId),
    lowTrafficMerchants: merchants.filter((m) => m.lowTraffic).map((m) => m.merchantId),
    scrapeGaps: gaps,
    noDataAlerts,
    counterResets,
    earlyWarning,
    rules,
    exports: { openSlo: exportOpenSlo(cfg), prometheusRules: exportPrometheusRules(cfg) },
  };
}
