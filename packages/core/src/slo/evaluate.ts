// R1: the honest service level indicator, exclusions with their counterfactuals,
// multi-window multi-burn-rate ladder, and the error budget.

import type { BurnTier, SloPolicy } from "../config";
import type { RequestObservation, ServiceInfo } from "../types";
import { resolveRules, type ExclusionContext } from "./exclusions";
import { classify, countOutcomes, type Counts, type UserVisibleRequest } from "./sli";

export interface WindowResult {
  minutes: number;
  /** Share of the window covered by observed data (1 = fully observed). */
  coverage: number;
  counts: Counts;
  errorRateSustained: number;
  errorRateCleanPrior: number;
  /** The error rate used for the decision, per the configured history assumption. */
  errorRate: number;
  burn: number;
}

export interface TierResult {
  tier: number;
  threshold: number;
  action: "page" | "ticket";
  long: WindowResult;
  short: WindowResult;
  fires: boolean;
  explanation: string;
}

export interface ExclusionReport {
  ruleId: string;
  label: string;
  reason: string;
  removed: number;
  samples: string[];
  /** The indicator if this one rule were switched off and every other rule kept. */
  sliWithout: number;
  errorRateWithout: number;
  burnWithout: number;
}

export interface BudgetResult {
  requestRatePerSec: number;
  allowedFailures: number;
  consumedFailures: number;
  consumedFraction: number;
  remainingFraction: number;
}

export interface SloEvaluation {
  scope: string;
  policy: SloPolicy;
  allowedErrorRate: number;
  nowMs: number;
  dataStartMs: number;
  /** What a dashboard widget would show: every attempt, no exclusions. */
  raw: Counts;
  /** User-visible requests over the observed data, all enabled exclusions applied. */
  measured: Counts;
  exclusions: ExclusionReport[];
  tiers: TierResult[];
  firing: TierResult | null;
  singleWindow: { minutes: number; burn: number; threshold: number; wouldFire: boolean };
  budget: BudgetResult;
  decision: "page" | "ticket" | "none";
  assumptionNote: string;
}

export interface EvaluateInput {
  rows: RequestObservation[];
  services: ServiceInfo[];
  policy: SloPolicy;
  ladder: BurnTier[];
  nowMs: number;
  dataStartMs: number;
  /** Limit to one service; omit for the whole edge path. */
  service?: string;
  /** Budget already consumed earlier in the window (0..1), from stored history. */
  priorConsumedFraction?: number;
}

const MIN = 60_000;

export function evaluateSlo(input: EvaluateInput): SloEvaluation {
  const { policy, nowMs, dataStartMs } = input;
  const allowed = 1 - policy.objective;
  if (!(allowed > 0 && allowed < 1)) throw new Error(`Objective must be between 0 and 1, got ${policy.objective}`);

  const ctx: ExclusionContext = { services: new Map(input.services.map((s) => [s.id, s])) };
  const rows = input.service ? input.rows.filter((r) => r.service === input.service) : input.rows;
  const rules = resolveRules(policy.exclusions);
  const classification = classify(rows, rules, ctx);
  const measured = countOutcomes(classification.kept);

  const exclusions: ExclusionReport[] = rules.map((rule) => {
    const without = countOutcomes(classify(rows, rules.filter((r) => r.id !== rule.id), ctx).kept);
    return {
      ruleId: rule.id,
      label: rule.label,
      reason: rule.reason,
      removed: classification.removed[rule.id],
      samples: classification.samples[rule.id],
      sliWithout: without.sli,
      errorRateWithout: without.errorRate,
      burnWithout: without.errorRate / allowed,
    };
  });

  const windowOf = (minutes: number) =>
    evaluateWindow(classification.kept, minutes, nowMs, dataStartMs, allowed, policy);

  const tiers: TierResult[] = [...input.ladder]
    .sort((a, b) => a.tier - b.tier)
    .map((t) => {
      const long = windowOf(t.longWindowMin);
      const short = windowOf(t.shortWindowMin);
      const fires = long.burn >= t.threshold && short.burn >= t.threshold;
      const explanation =
        `Tier ${t.tier}: ${fmtWin(t.longWindowMin)} burn ${long.burn.toFixed(1)}× and ` +
        `${fmtWin(t.shortWindowMin)} burn ${short.burn.toFixed(1)}× vs ${t.threshold}× → ` +
        (fires ? `both over threshold, ${t.action.toUpperCase()}` : "not both over threshold, no alert");
      return { tier: t.tier, threshold: t.threshold, action: t.action, long, short, fires, explanation };
    });

  const firing = tiers.find((t) => t.fires) ?? null;
  const shortest = [...input.ladder].sort((a, b) => a.shortWindowMin - b.shortWindowMin)[0];
  const single = windowOf(shortest.shortWindowMin);

  const dataSpanSec = Math.max(1, (nowMs - dataStartMs) / 1000);
  const requestRatePerSec = measured.total / dataSpanSec;
  const allowedFailures = requestRatePerSec * policy.windowDays * 86_400 * allowed;
  const consumedFraction = allowedFailures > 0 ? measured.bad / allowedFailures : 0;

  return {
    scope: input.service ?? "edge path",
    policy,
    allowedErrorRate: allowed,
    nowMs,
    dataStartMs,
    raw: countOutcomes(rows),
    measured,
    exclusions,
    tiers,
    firing,
    singleWindow: {
      minutes: shortest.shortWindowMin,
      burn: single.burn,
      threshold: shortest.threshold,
      wouldFire: single.burn >= shortest.threshold,
    },
    budget: {
      requestRatePerSec,
      allowedFailures,
      consumedFailures: measured.bad,
      consumedFraction,
      remainingFraction: Math.max(0, 1 - consumedFraction - (input.priorConsumedFraction ?? 0)),
    },
    decision: firing ? firing.action : "none",
    assumptionNote:
      policy.historyAssumption === "sustained"
        ? "Long windows not fully covered by data assume the observed condition held for the whole window."
        : "Long windows not fully covered by data assume the time before the data was healthy at the same request rate.",
  };
}

function evaluateWindow(
  kept: UserVisibleRequest[],
  minutes: number,
  nowMs: number,
  dataStartMs: number,
  allowed: number,
  policy: SloPolicy,
): WindowResult {
  const windowMs = minutes * MIN;
  const from = nowMs - windowMs;
  const inWindow = kept.filter((r) => r.tsMs >= from && r.tsMs < nowMs);
  const counts = countOutcomes(inWindow);
  const coveredMs = Math.max(0, nowMs - Math.max(from, dataStartMs));
  const coverage = Math.min(1, coveredMs / windowMs);
  const errorRateSustained = counts.errorRate;
  const estimatedTotal = coverage > 0 ? counts.total / coverage : 0;
  const errorRateCleanPrior = estimatedTotal > 0 ? counts.bad / estimatedTotal : 0;
  const errorRate = policy.historyAssumption === "sustained" ? errorRateSustained : errorRateCleanPrior;
  return {
    minutes,
    coverage,
    counts,
    errorRateSustained,
    errorRateCleanPrior,
    errorRate,
    burn: errorRate / allowed,
  };
}

function fmtWin(min: number): string {
  if (min % 1440 === 0) return `${min / 1440}d`;
  if (min % 60 === 0) return `${min / 60}h`;
  return `${min}m`;
}
