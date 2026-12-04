// Budgeting method as a Strategy chosen by configuration (OpenSLO budgetingMethod):
//   Occurrences — the bad ratio is bad events ÷ events; the budget is a share of events.
//   Timeslices  — each minute is a slice that is good when its SLI meets the slice target; the bad ratio is
//                 bad slices ÷ judged slices; the budget is a share of the minutes in the budget window.
// Each strategy explains itself in words.

import type { BudgetingMethod } from "./types";

/** Aggregate of one window over a series. */
export interface WindowAgg {
  minutes: number;
  /** Minute indexes [fromIdx, toIdx) covered by the window, clipped to the data. */
  fromIdx: number;
  toIdx: number;
  good: number;
  total: number;
  bad: number;
  observedMinutes: number;
  /** Minutes known only in aggregate (cumulative increase across a gap). */
  bridgedMinutes: number;
  /** Minutes with no data at all (unobserved and not bridged, including time before the data starts). */
  noDataMinutes: number;
  /** Share of the window with known counts (observed or bridged). */
  coverage: number;
  slicesGood: number;
  slicesBad: number;
  /** Observed minutes with zero events: not judged as slices. */
  slicesEmpty: number;
}

export interface BudgetReport {
  method: BudgetingMethod;
  /** Over the observed data up to the evaluation time. */
  allowed: number;
  consumed: number;
  consumedFraction: number;
  remainingFraction: number;
  unit: "events" | "minutes";
  explanation: string;
}

export interface BudgetingStrategy {
  readonly method: BudgetingMethod;
  describe(target: number): string;
  /** The bad ratio used for burn rates; null when the window holds nothing to judge. */
  badRatio(w: WindowAgg): number | null;
  budget(all: WindowAgg, args: { allowedRatio: number; windowDays: number; target: number }): BudgetReport;
}

const fmt = (n: number, d = 0) => n.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d });
const pct = (x: number, d = 2) => `${(x * 100).toFixed(d)}%`;

export const OCCURRENCES: BudgetingStrategy = {
  method: "Occurrences",
  describe: (target) =>
    `Occurrences: every request counts; the bad ratio is bad events ÷ all events, and the budget allows ${pct(1 - target, 3)} of requests to fail.`,
  badRatio: (w) => (w.total > 0 ? w.bad / w.total : null),
  budget(all, { allowedRatio, windowDays }) {
    const knownMinutes = all.observedMinutes + all.bridgedMinutes;
    const budgetMinutes = windowDays * 1440;
    // Project the budget window's events from the observed request rate.
    const projectedEvents = knownMinutes > 0 ? (all.total / knownMinutes) * budgetMinutes : 0;
    const allowed = projectedEvents * allowedRatio;
    const consumedFraction = allowed > 0 ? all.bad / allowed : 0;
    return {
      method: "Occurrences",
      allowed,
      consumed: all.bad,
      consumedFraction,
      remainingFraction: Math.max(0, 1 - consumedFraction),
      unit: "events",
      explanation:
        `Occurrences: ${fmt(all.bad)} bad of ${fmt(all.total)} requests over ${fmt(knownMinutes)} known minutes; ` +
        `the ${windowDays}-day budget at this request rate allows ${fmt(allowed)} failures → ${pct(consumedFraction)} consumed.`,
    };
  },
};

export const TIMESLICES: BudgetingStrategy = {
  method: "Timeslices",
  describe: (target) =>
    `Timeslices: each 1-minute slice is good when its SLI ≥ ${pct(target, 3)}; the bad ratio is bad slices ÷ judged slices, so one bad minute costs the same whatever its traffic. Slices with no data or no traffic are not judged.`,
  badRatio: (w) => (w.slicesGood + w.slicesBad > 0 ? w.slicesBad / (w.slicesGood + w.slicesBad) : null),
  budget(all, { allowedRatio, windowDays, target }) {
    const budgetMinutes = windowDays * 1440;
    const allowed = budgetMinutes * allowedRatio;
    const consumedFraction = allowed > 0 ? all.slicesBad / allowed : 0;
    return {
      method: "Timeslices",
      allowed,
      consumed: all.slicesBad,
      consumedFraction,
      remainingFraction: Math.max(0, 1 - consumedFraction),
      unit: "minutes",
      explanation:
        `Timeslices: ${fmt(all.slicesBad)} bad minutes (SLI < ${pct(target, 3)}) of ${fmt(all.slicesGood + all.slicesBad)} judged; ` +
        `the ${windowDays}-day budget allows ${fmt(allowed, 1)} bad minutes → ${pct(consumedFraction)} consumed ` +
        `(${fmt(all.minutes - all.observedMinutes)} minutes without per-minute data and ${fmt(all.slicesEmpty)} zero-traffic minutes not judged).`,
    };
  },
};

export const BUDGETING_STRATEGIES: Record<BudgetingMethod, BudgetingStrategy> = {
  Occurrences: OCCURRENCES,
  Timeslices: TIMESLICES,
};

export function budgetingStrategy(method: BudgetingMethod): BudgetingStrategy {
  const s = BUDGETING_STRATEGIES[method];
  if (!s) throw new Error(`Unknown budgeting method "${method}" in configuration (expected Occurrences or Timeslices)`);
  return s;
}
