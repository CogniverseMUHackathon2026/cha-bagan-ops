// Turns raw request attempts into user-visible requests by applying the enabled exclusion rules,
// and counts what each rule removed.

import type { Outcome, RequestObservation } from "../types";
import type { ExclusionContext, ExclusionRule } from "./exclusions";

export interface UserVisibleRequest {
  key: string;
  tsMs: number;
  outcome: Outcome;
  service: string;
  route: string;
  attempts: number;
  statusCode?: number;
  responseFlags?: string;
  merchantId?: string;
  pod?: string;
}

export interface Classification {
  kept: UserVisibleRequest[];
  /** Requests removed, per rule id, in the order rules were applied (first matching rule wins). */
  removed: Record<string, number>;
  /** A few example observation ids per rule, used as evidence links. */
  samples: Record<string, string[]>;
}

export interface Counts {
  total: number;
  good: number;
  bad: number;
  errorRate: number;
  sli: number;
  noData: boolean;
}

const SAMPLE_LIMIT = 5;

export function classify(
  rows: RequestObservation[],
  rules: ExclusionRule[],
  ctx: ExclusionContext,
): Classification {
  const removed: Record<string, number> = {};
  const samples: Record<string, string[]> = {};
  for (const rule of rules) {
    removed[rule.id] = 0;
    samples[rule.id] = [];
  }
  const note = (ruleId: string, obsId: string) => {
    removed[ruleId]++;
    if (samples[ruleId].length < SAMPLE_LIMIT) samples[ruleId].push(obsId);
  };

  const dropRules = rules.filter((r) => r.kind === "drop");
  const collapse = rules.find((r) => r.kind === "collapse");

  const survivors: RequestObservation[] = [];
  for (const row of rows) {
    const hit = dropRules.find((rule) => rule.matches(row, ctx));
    if (hit) note(hit.id, row.id);
    else survivors.push(row);
  }

  if (!collapse) {
    return { kept: survivors.map((r) => toUserVisible(r.id, r, r, 1)), removed, samples };
  }

  // Group attempts of the same logical request; the user sees the outcome of the final attempt.
  const groups = new Map<string, { first: RequestObservation; last: RequestObservation; attempts: number }>();
  for (const row of survivors) {
    const key = row.requestId ?? (row.attemptNumber > 1 ? null : row.id);
    if (key === null) {
      // A retry we cannot tie to its original request: never count it as a new user request.
      note(collapse.id, row.id);
      continue;
    }
    const g = groups.get(key);
    if (!g) {
      groups.set(key, { first: row, last: row, attempts: 1 });
      continue;
    }
    g.attempts++;
    if (row.attemptNumber >= g.last.attemptNumber) g.last = row;
    if (row.attemptNumber < g.first.attemptNumber) g.first = row;
    note(collapse.id, row.id);
  }

  const kept: UserVisibleRequest[] = [];
  for (const [key, g] of groups) kept.push(toUserVisible(key, g.first, g.last, g.attempts));
  return { kept, removed, samples };
}

function toUserVisible(
  key: string,
  first: RequestObservation,
  last: RequestObservation,
  attempts: number,
): UserVisibleRequest {
  return {
    key,
    tsMs: first.tsMs,
    outcome: last.outcome,
    service: first.service,
    route: first.route,
    attempts,
    statusCode: last.statusCode,
    responseFlags: last.responseFlags,
    merchantId: first.merchantId,
    pod: first.pod,
  };
}

export function countOutcomes(items: { outcome: Outcome }[]): Counts {
  let bad = 0;
  for (const it of items) if (it.outcome === "error") bad++;
  return countsFrom(items.length, bad);
}

export function countsFrom(total: number, bad: number): Counts {
  const errorRate = total > 0 ? bad / total : 0;
  return { total, good: total - bad, bad, errorRate, sli: 1 - errorRate, noData: total === 0 };
}
