// R8 evaluator: the multi-window multi-burn-rate ladder over real windows of 1-minute counts, with
//   - a no-data state and a no-data alert (a gap is never read as "zero errors"),
//   - a low-traffic guard (minimum events before a tier may fire),
//   - the budgeting method as a Strategy (Occurrences or Timeslices).
// Prefix sums make every window O(1), so the whole 72 h timeline is evaluated minute by minute.

import type { BurnTier } from "../../config";
import type { CountSeries } from "./series";
import { isoAt } from "./series";
import type { BudgetingStrategy, BudgetReport, WindowAgg } from "./budgeting";
import type { AdvancedSloConfig } from "./types";

export type TierState = "firing" | "ok" | "no_data" | "insufficient_traffic";

export interface WindowEval extends WindowAgg {
  ratio: number | null;
  burn: number | null;
}

export interface TierEval {
  tier: number;
  threshold: number;
  action: "page" | "ticket";
  long: WindowEval;
  short: WindowEval;
  state: TierState;
  explanation: string;
}

export interface NoDataState {
  firing: boolean;
  /** Minutes since the newest known sample. */
  staleMinutes: number;
  lastSampleMs: number | null;
  explanation: string;
}

export interface LadderEvaluation {
  seriesId: string;
  atMs: number;
  atIdx: number;
  objective: number;
  allowedRatio: number;
  method: BudgetingStrategy["method"];
  tiers: TierEval[];
  firing: TierEval | null;
  noData: NoDataState;
  decision: "page" | "ticket" | "no_data" | "none";
  summary: string;
}

export interface AlertInterval {
  alert: string;
  seriesId: string;
  fromIdx: number;
  /** Exclusive; null while still firing at the end of the data. */
  toIdx: number | null;
  fromMs: number;
  toMs: number | null;
  peakBurn: number | null;
}

export interface TimelinePoint {
  idx: number;
  atMs: number;
  sli: number | null;
  tier1LongBurn: number | null;
  tier1ShortBurn: number | null;
  decision: LadderEvaluation["decision"];
}

export interface SeriesTimeline {
  seriesId: string;
  alerts: AlertInterval[];
  points: TimelinePoint[];
  firstFiring: { tier: number; atMs: number; idx: number } | null;
}

/** Prefix sums over a series, built once per (series, objective, slice target). */
export class SeriesIndex {
  readonly pGood: Float64Array;
  readonly pTotal: Float64Array;
  readonly pObs: Int32Array;
  readonly pSliceGood: Int32Array;
  readonly pSliceBad: Int32Array;
  readonly pSliceEmpty: Int32Array;

  constructor(readonly series: CountSeries, readonly sliceTarget: number) {
    const n = series.length;
    this.pGood = new Float64Array(n + 1);
    this.pTotal = new Float64Array(n + 1);
    this.pObs = new Int32Array(n + 1);
    this.pSliceGood = new Int32Array(n + 1);
    this.pSliceBad = new Int32Array(n + 1);
    this.pSliceEmpty = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) {
      const obs = series.observed[i];
      const total = series.total[i];
      const good = series.good[i];
      this.pGood[i + 1] = this.pGood[i] + good;
      this.pTotal[i + 1] = this.pTotal[i] + total;
      this.pObs[i + 1] = this.pObs[i] + (obs ? 1 : 0);
      const judged = obs && total > 0;
      const sliceGood = judged && good / total >= sliceTarget;
      this.pSliceGood[i + 1] = this.pSliceGood[i] + (judged && sliceGood ? 1 : 0);
      this.pSliceBad[i + 1] = this.pSliceBad[i] + (judged && !sliceGood ? 1 : 0);
      this.pSliceEmpty[i + 1] = this.pSliceEmpty[i] + (obs && total === 0 ? 1 : 0);
    }
  }

  /** Window of `minutes` ending at minute boundary `endIdx` (exclusive), as known at that time. */
  window(endIdx: number, minutes: number): WindowAgg {
    const n = this.series.length;
    const to = Math.max(0, Math.min(n, endIdx));
    const from = Math.max(0, to - minutes);
    let good = this.pGood[to] - this.pGood[from];
    let total = this.pTotal[to] - this.pTotal[from];
    const observedMinutes = this.pObs[to] - this.pObs[from];
    let bridgedMinutes = 0;
    for (const b of this.series.bridges) {
      if (b.availableIdx >= to) continue; // its sample has not arrived yet at this time
      const overlap = Math.max(0, Math.min(b.toIdx + 1, to) - Math.max(b.fromIdx, from));
      if (overlap === 0) continue;
      const frac = overlap / (b.toIdx - b.fromIdx + 1);
      good += b.good * frac;
      total += b.total * frac;
      bridgedMinutes += overlap;
    }
    const noDataMinutes = Math.max(0, minutes - observedMinutes - bridgedMinutes);
    return {
      minutes,
      fromIdx: from,
      toIdx: to,
      good,
      total,
      bad: Math.max(0, total - good),
      observedMinutes,
      bridgedMinutes,
      noDataMinutes,
      coverage: minutes > 0 ? (observedMinutes + bridgedMinutes) / minutes : 0,
      slicesGood: this.pSliceGood[to] - this.pSliceGood[from],
      slicesBad: this.pSliceBad[to] - this.pSliceBad[from],
      slicesEmpty: this.pSliceEmpty[to] - this.pSliceEmpty[from],
    };
  }

  /** Index of the newest minute with known counts as of `endIdx`, or -1. */
  lastKnownIdx(endIdx: number): number {
    let last = -1;
    for (let i = Math.min(endIdx, this.series.length) - 1; i >= 0; i--) {
      if (this.series.observed[i]) {
        last = i;
        break;
      }
    }
    for (const b of this.series.bridges) if (b.availableIdx < endIdx && b.toIdx > last) last = b.toIdx;
    return last;
  }
}

export function fmtWindow(min: number): string {
  if (min % 1440 === 0) return `${min / 1440}d`;
  if (min % 60 === 0) return `${min / 60}h`;
  return `${min}m`;
}

const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
const burnTxt = (b: number | null) => (b === null ? "n/a" : `${b.toFixed(1)}×`);

export interface EvaluateArgs {
  objective: number;
  ladder: BurnTier[];
  strategy: BudgetingStrategy;
  guard: AdvancedSloConfig["lowTrafficGuard"];
  noData: AdvancedSloConfig["noData"];
}

function evalWindow(idx: SeriesIndex, endIdx: number, minutes: number, strategy: BudgetingStrategy, allowed: number): WindowEval {
  const w = idx.window(endIdx, minutes);
  const ratio = strategy.badRatio(w);
  return { ...w, ratio, burn: ratio === null ? null : ratio / allowed };
}

/** The tier decision alone (no text), shared by the point-in-time view and the minute-by-minute timeline. */
export function decideTier(long: WindowEval, short: WindowEval, t: BurnTier, args: EvaluateArgs): TierState {
  if (short.coverage < args.noData.minShortWindowCoverage || short.ratio === null || long.ratio === null) return "no_data";
  if (long.total < args.guard.minEventsLong || short.total < args.guard.minEventsShort) return "insufficient_traffic";
  return (long.burn ?? 0) >= t.threshold && (short.burn ?? 0) >= t.threshold ? "firing" : "ok";
}

export function evaluateTier(idx: SeriesIndex, endIdx: number, t: BurnTier, args: EvaluateArgs): TierEval {
  const allowed = 1 - args.objective;
  const long = evalWindow(idx, endIdx, t.longWindowMin, args.strategy, allowed);
  const short = evalWindow(idx, endIdx, t.shortWindowMin, args.strategy, allowed);
  const L = fmtWindow(t.longWindowMin);
  const S = fmtWindow(t.shortWindowMin);
  const head = `Tier ${t.tier} (${L} AND ${S} ≥ ${t.threshold}×)`;
  const state = decideTier(long, short, t, args);
  let explanation: string;
  if (state === "no_data") {
    explanation = `${head}: NO DATA — the ${S} window has counts for ${Math.round(short.coverage * 100)}% of its minutes (minimum ${Math.round(args.noData.minShortWindowCoverage * 100)}%); not evaluated, and not treated as zero errors.`;
  } else if (state === "insufficient_traffic") {
    const oneBad = short.total > 0 ? 1 / short.total / allowed : Infinity;
    explanation =
      `${head}: LOW-TRAFFIC GUARD — ${fmt(long.total)} events in ${L} (minimum ${args.guard.minEventsLong}) and ${fmt(short.total)} in ${S} (minimum ${args.guard.minEventsShort}); ` +
      `one failure would read as ${Number.isFinite(oneBad) ? `${oneBad.toFixed(0)}×` : "an infinite"} burn, so the tier may not fire.`;
  } else {
    const fires = state === "firing";
    explanation = `${head}: ${L} burn ${burnTxt(long.burn)} (${fmt(long.bad)}/${fmt(long.total)}) and ${S} burn ${burnTxt(short.burn)} (${fmt(short.bad)}/${fmt(short.total)}) → ${fires ? `both over threshold, ${t.action.toUpperCase()}` : "not both over threshold"}.`;
    if (long.coverage < 1) explanation += ` ${L} window has data for ${Math.round(long.coverage * 100)}% of its minutes.`;
  }
  return { tier: t.tier, threshold: t.threshold, action: t.action, long, short, state, explanation };
}

export function noDataStateAt(idx: SeriesIndex, endIdx: number, cfg: AdvancedSloConfig["noData"]): NoDataState {
  const last = idx.lastKnownIdx(endIdx);
  const stale = last < 0 ? endIdx : endIdx - (last + 1);
  const lastMs = last < 0 ? null : idx.series.startMs + (last + 1) * idx.series.stepMs;
  const firing = stale >= cfg.afterMinutes;
  return {
    firing,
    staleMinutes: stale,
    lastSampleMs: lastMs,
    explanation: firing
      ? `NO-DATA ALERT: no sample for ${stale} min (threshold ${cfg.afterMinutes} min) since ${lastMs === null ? "the start" : isoAt(lastMs)}; the SLI is unknown, not healthy.`
      : `Data fresh: newest sample ${stale} min old (no-data alert after ${cfg.afterMinutes} min).`,
  };
}

export function evaluateLadderAt(idx: SeriesIndex, endIdx: number, args: EvaluateArgs): LadderEvaluation {
  const tiers = [...args.ladder].sort((a, b) => a.tier - b.tier).map((t) => evaluateTier(idx, endIdx, t, args));
  const firing = tiers.find((t) => t.state === "firing") ?? null;
  const noData = noDataStateAt(idx, endIdx, args.noData);
  const decision: LadderEvaluation["decision"] = firing ? firing.action : noData.firing ? "no_data" : "none";
  const atMs = idx.series.startMs + endIdx * idx.series.stepMs;
  const summary = firing
    ? `${idx.series.label}: tier ${firing.tier} ${firing.action.toUpperCase()} at ${isoAt(atMs)} — ${firing.explanation}`
    : noData.firing
      ? `${idx.series.label}: ${noData.explanation}`
      : `${idx.series.label}: no tier firing at ${isoAt(atMs)}${tiers.some((t) => t.state === "insufficient_traffic") ? " (low-traffic guard holding some tiers)" : ""}${tiers.some((t) => t.state === "no_data") ? " (some tiers have no data)" : ""}.`;
  return {
    seriesId: idx.series.id,
    atMs,
    atIdx: endIdx,
    objective: args.objective,
    allowedRatio: 1 - args.objective,
    method: args.strategy.method,
    tiers,
    firing,
    noData,
    decision,
    summary,
  };
}

/** Evaluate the ladder at every minute boundary; return alert intervals and down-sampled points. */
export function evaluateTimeline(idx: SeriesIndex, args: EvaluateArgs, pointStepMin = 15): SeriesTimeline {
  const n = idx.series.length;
  const ladder = [...args.ladder].sort((a, b) => a.tier - b.tier);
  const open = new Map<string, AlertInterval>();
  const alerts: AlertInterval[] = [];
  const points: TimelinePoint[] = [];
  let firstFiring: SeriesTimeline["firstFiring"] = null;
  const at = (i: number) => idx.series.startMs + i * idx.series.stepMs;
  const track = (name: string, active: boolean, i: number, burn: number | null) => {
    const cur = open.get(name);
    if (active && !cur) {
      const a: AlertInterval = { alert: name, seriesId: idx.series.id, fromIdx: i, toIdx: null, fromMs: at(i), toMs: null, peakBurn: burn };
      open.set(name, a);
      alerts.push(a);
    } else if (active && cur) {
      if (burn !== null && (cur.peakBurn === null || burn > cur.peakBurn)) cur.peakBurn = burn;
    } else if (!active && cur) {
      cur.toIdx = i;
      cur.toMs = at(i);
      open.delete(name);
    }
  };
  const allowed = 1 - args.objective;
  let lastKnown = -1;
  for (let i = 1; i <= n; i++) {
    const tiers = ladder.map((t) => {
      const long = evalWindow(idx, i, t.longWindowMin, args.strategy, allowed);
      const short = evalWindow(idx, i, t.shortWindowMin, args.strategy, allowed);
      return { tier: t.tier, action: t.action, long, short, state: decideTier(long, short, t, args) };
    });
    for (const t of tiers) {
      const firing = t.state === "firing";
      track(`tier${t.tier}`, firing, i, firing ? Math.min(t.long.burn ?? 0, t.short.burn ?? 0) : null);
      if (firing && !firstFiring) firstFiring = { tier: t.tier, atMs: at(i), idx: i };
    }
    // Incremental no-data tracking (same rule as noDataStateAt).
    if (idx.series.observed[i - 1]) lastKnown = i - 1;
    for (const b of idx.series.bridges) if (b.availableIdx === i - 1 && b.toIdx > lastKnown) lastKnown = b.toIdx;
    const nd = { firing: i - (lastKnown + 1) >= args.noData.afterMinutes };
    track("no_data", nd.firing, i, null);
    if (i % pointStepMin === 0 || i === n) {
      const t1 = tiers[0];
      const w = idx.window(i, pointStepMin);
      const ratio = args.strategy.badRatio(w);
      const f = tiers.find((t) => t.state === "firing");
      points.push({
        idx: i,
        atMs: at(i),
        sli: ratio === null ? null : 1 - ratio,
        tier1LongBurn: t1?.long.burn ?? null,
        tier1ShortBurn: t1?.short.burn ?? null,
        decision: f ? f.action : nd.firing ? "no_data" : "none",
      });
    }
  }
  return { seriesId: idx.series.id, alerts, points, firstFiring };
}

export function budgetAt(idx: SeriesIndex, endIdx: number, strategy: BudgetingStrategy, objective: number, windowDays: number, sliceTarget: number): BudgetReport {
  const all = idx.window(endIdx, endIdx);
  return strategy.budget(all, { allowedRatio: 1 - objective, windowDays, target: sliceTarget });
}
