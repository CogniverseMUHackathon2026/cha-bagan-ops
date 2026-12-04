// Boundary validation for SLO policy changes. Pure: returns field-level problems, never throws.

import type { BurnTier, HistoryAssumption, SloPolicy } from "./config";
import { EXCLUSION_RULES } from "./slo/exclusions";

export interface FieldProblem {
  field: string;
  problem: string;
}

export interface SloPatch {
  objective?: unknown;
  windowDays?: unknown;
  exclusions?: unknown;
  historyAssumption?: unknown;
  burnLadder?: unknown;
}

const ASSUMPTIONS: HistoryAssumption[] = ["sustained", "clean_prior"];

export function validateSloPatch(patch: SloPatch): FieldProblem[] {
  const problems: FieldProblem[] = [];
  const { objective, windowDays, exclusions, historyAssumption, burnLadder } = patch;

  if (objective !== undefined && !(typeof objective === "number" && objective > 0 && objective < 1)) {
    problems.push({ field: "objective", problem: "must be a number strictly between 0 and 1, e.g. 0.999" });
  }
  if (windowDays !== undefined && !(typeof windowDays === "number" && Number.isInteger(windowDays) && windowDays > 0)) {
    problems.push({ field: "windowDays", problem: "must be a positive whole number of days" });
  }
  if (exclusions !== undefined) {
    if (!Array.isArray(exclusions) || exclusions.some((e) => typeof e !== "string")) {
      problems.push({ field: "exclusions", problem: "must be an array of rule ids" });
    } else {
      const unknown = exclusions.filter((e) => !Object.hasOwn(EXCLUSION_RULES, e as string)); // own keys only: not "constructor"/"__proto__"
      if (unknown.length) {
        problems.push({
          field: "exclusions",
          problem: `unknown rule id(s): ${unknown.join(", ")}; known: ${Object.keys(EXCLUSION_RULES).join(", ")}`,
        });
      }
      if (new Set(exclusions).size !== exclusions.length) {
        problems.push({ field: "exclusions", problem: "contains duplicates" });
      }
    }
  }
  if (historyAssumption !== undefined && !ASSUMPTIONS.includes(historyAssumption as HistoryAssumption)) {
    problems.push({ field: "historyAssumption", problem: `must be one of: ${ASSUMPTIONS.join(", ")}` });
  }
  if (burnLadder !== undefined) {
    if (!Array.isArray(burnLadder) || burnLadder.length === 0) {
      problems.push({ field: "burnLadder", problem: "must be a non-empty array of tiers" });
    } else {
      burnLadder.forEach((t: Partial<BurnTier>, i: number) => {
        const ok =
          t &&
          Number.isInteger(t.tier) &&
          typeof t.longWindowMin === "number" &&
          typeof t.shortWindowMin === "number" &&
          t.longWindowMin > t.shortWindowMin &&
          t.shortWindowMin > 0 &&
          typeof t.threshold === "number" &&
          t.threshold > 0 &&
          (t.action === "page" || t.action === "ticket");
        if (!ok) {
          problems.push({
            field: `burnLadder[${i}]`,
            problem: "needs tier, longWindowMin > shortWindowMin > 0, threshold > 0, action page|ticket",
          });
        }
      });
    }
  }
  return problems;
}

/** Applies an already-validated patch to the default policy. */
export function applySloPatch(base: SloPolicy, patch: SloPatch): SloPolicy {
  return {
    objective: (patch.objective as number) ?? base.objective,
    windowDays: (patch.windowDays as number) ?? base.windowDays,
    exclusions: (patch.exclusions as string[]) ?? base.exclusions,
    historyAssumption: (patch.historyAssumption as HistoryAssumption) ?? base.historyAssumption,
  };
}
