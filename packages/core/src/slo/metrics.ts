// The second, independent path to the indicator: edge counters from the metric series.
// Exclusions are applied by label, so the same rules hold on both paths (Appendix A.3).

import type { MetricSample } from "../types";
import { countsFrom, type Counts } from "./sli";

export interface MetricPathResult {
  available: boolean;
  counts: Counts;
  removed: Record<string, number>;
  seriesUsed: string[];
  notes: string[];
}

const EDGE = "gateway-edge";

export function sliFromMetrics(series: MetricSample[], enabledRules: string[], service?: string): MetricPathResult {
  const on = new Set(enabledRules);
  const removed: Record<string, number> = {};
  for (const id of enabledRules) removed[id] = 0;
  const seriesUsed: string[] = [];
  const notes: string[] = [];

  const edge = series.filter(
    (s) => s.labels.reporter === EDGE && (!service || s.labels.service === service),
  );
  const totals = edge.filter((s) => s.name === "http_requests_total");
  const errors = edge.filter((s) => s.name === "http_requests_errors_total");

  let total = 0;
  let bad = 0;
  for (const s of totals) {
    seriesUsed.push(s.id);
    if (on.has("canary") && s.labels.rollout === "canary") removed.canary += s.value;
    else total += s.value;
  }
  for (const s of errors) {
    seriesUsed.push(s.id);
    if (on.has("canary") && s.labels.rollout === "canary") continue; // already out of the total
    const shed = s.labels.status === "429" || (s.labels.response_flags ?? "").includes("RL");
    if (on.has("rate_limited") && shed) {
      removed.rate_limited += s.value;
      total -= s.value;
    } else {
      bad += s.value;
    }
  }
  if (on.has("retry_attempt")) {
    notes.push("Edge counters count each user request once; retries appear only as upstream_rq_retry.");
  }
  if (totals.length === 0) notes.push("No gateway-edge http_requests_total series: metric path unavailable.");

  return { available: totals.length > 0, counts: countsFrom(total, bad), removed, seriesUsed, notes };
}
