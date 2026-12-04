// Bridges from request rows to the R8/R12 views: indicator snapshots for verification (same exclusions as
// R1), and the threshold latency SLI evaluated on the same ladder as availability.

import type { BurnTier, SloPolicy } from "../../config";
import type { RequestObservation, ServiceInfo } from "../../types";
import { classify, countOutcomes } from "../sli";
import { resolveRules } from "../exclusions";
import { evaluateSlo, type SloEvaluation } from "../evaluate";

export interface RowSnapshot {
  atMs: number;
  fromMs: number;
  errorRate: number;
  total: number;
  bad: number;
}

/**
 * User-visible error rate per bucket (exclusions applied, retries collapsed), for verification with a hold
 * period. Each snapshot covers [atMs − bucketMs, atMs).
 */
export function indicatorSnapshots(args: {
  rows: RequestObservation[];
  services: ServiceInfo[];
  policy: SloPolicy;
  fromMs: number;
  toMs: number;
  bucketMs: number;
}): RowSnapshot[] {
  const ctx = { services: new Map(args.services.map((s) => [s.id, s])) };
  const kept = classify(args.rows, resolveRules(args.policy.exclusions), ctx).kept;
  const out: RowSnapshot[] = [];
  for (let from = args.fromMs; from < args.toMs; from += args.bucketMs) {
    const to = Math.min(args.toMs, from + args.bucketMs);
    const c = countOutcomes(kept.filter((k) => k.tsMs >= from && k.tsMs < to));
    out.push({ atMs: to, fromMs: from, errorRate: c.errorRate, total: c.total, bad: c.bad });
  }
  return out;
}

/** Map each attempt to a latency outcome: bad when slower than the threshold, whatever its status. */
export function latencyRows(rows: RequestObservation[], thresholdMs: number): RequestObservation[] {
  return rows.map((r) => ({ ...r, outcome: r.latencyMs > thresholdMs ? "error" : "success" }));
}

/** Threshold latency SLI over request rows on the same ladder and exclusions as availability (R1). */
export function evaluateLatencySlo(args: {
  rows: RequestObservation[];
  services: ServiceInfo[];
  policy: SloPolicy;
  ladder: BurnTier[];
  nowMs: number;
  dataStartMs: number;
  thresholdMs: number;
  objective: number;
  service?: string;
}): SloEvaluation {
  return evaluateSlo({
    rows: latencyRows(args.rows, args.thresholdMs),
    services: args.services,
    policy: { ...args.policy, objective: args.objective },
    ladder: args.ladder,
    nowMs: args.nowMs,
    dataStartMs: args.dataStartMs,
    service: args.service,
  });
}
