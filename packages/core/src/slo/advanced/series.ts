// R8 series builders. Each SLI is reduced to per-minute good/total counts on a fixed minute grid, with
// every judgement about the raw data recorded as a rule note in words (Specification pattern):
//   - cumulative counters: a drop is a RESET (process restart), increase = new value, never a negative rate;
//   - a scrape gap is NO DATA: its minutes are unobserved, never zero errors; the next cumulative sample
//     carries the increase over the gap as a "bridge" that windows may use once it has arrived;
//   - the latency SLI is threshold-based: good = requests in the bucket le ≤ threshold.

import type { LatencyHistogramSample, SloCounterData } from "./types";

export type RuleNoteKind = "baseline" | "counter_reset" | "scrape_gap" | "bridge" | "latency_threshold" | "zero_traffic";

export interface RuleNote {
  rule: RuleNoteKind;
  minute?: number;
  atMs?: number;
  text: string;
}

/** Counts known only in aggregate over several minutes (cumulative increase spanning a gap). */
export interface Bridge {
  fromIdx: number;
  /** Inclusive. */
  toIdx: number;
  good: number;
  total: number;
  /** Minute index whose sample delivered the increase; usable at the end of that minute. */
  availableIdx: number;
}

export interface CountSeries {
  id: string;
  label: string;
  /** The SLI definition in words: what counts as good and as total. */
  spec: string;
  startMs: number;
  stepMs: number;
  length: number;
  good: number[];
  total: number[];
  /** True when the minute's counts are individually known. */
  observed: boolean[];
  bridges: Bridge[];
  notes: RuleNote[];
}

export interface ScrapeGap {
  fromMinute: number;
  /** Inclusive. */
  toMinute: number;
  fromMs: number;
  toMs: number;
  minutes: number;
  text: string;
}

const fmt = (n: number) => Math.round(n).toLocaleString("en-US");

export function minuteToMs(data: { startMs: number; stepMs: number }, minute: number): number {
  return data.startMs + minute * data.stepMs;
}

export function isoAt(ms: number): string {
  return new Date(ms).toISOString().replace(/\.000Z$/, "Z");
}

function emptySeries(data: SloCounterData, id: string, label: string, spec: string): CountSeries {
  const n = data.minutes;
  return {
    id,
    label,
    spec,
    startMs: data.startMs,
    stepMs: data.stepMs,
    length: n,
    good: new Array(n).fill(0),
    total: new Array(n).fill(0),
    observed: new Array(n).fill(false),
    bridges: [],
    notes: [],
  };
}

/** Minutes with no sample in ANY series: scrape gaps (no data), as contiguous ranges. */
export function findScrapeGaps(data: SloCounterData): ScrapeGap[] {
  const seen = new Array(data.minutes).fill(false);
  for (const s of data.edge) if (s.minute >= 0 && s.minute < data.minutes) seen[s.minute] = true;
  for (const s of data.latency) if (s.minute >= 0 && s.minute < data.minutes) seen[s.minute] = true;
  for (const s of data.merchants) if (s.minute >= 0 && s.minute < data.minutes) seen[s.minute] = true;
  const gaps: ScrapeGap[] = [];
  let i = 0;
  while (i < data.minutes) {
    if (seen[i]) {
      i++;
      continue;
    }
    const from = i;
    while (i < data.minutes && !seen[i]) i++;
    const to = i - 1;
    const fromMs = minuteToMs(data, from);
    const toMs = minuteToMs(data, to + 1);
    gaps.push({
      fromMinute: from,
      toMinute: to,
      fromMs,
      toMs,
      minutes: to - from + 1,
      text: `Scrape gap: no sample in any series for minutes ${from}–${to} (${isoAt(fromMs)} to ${isoAt(toMs)}, ${to - from + 1} min). Treated as NO DATA, never as zero errors.`,
    });
  }
  return gaps;
}

/**
 * Availability SLI from cumulative edge counters (per route), summed over routes.
 * good = increase(requests_total) − increase(errors_total); total = increase(requests_total).
 */
export function availabilitySeries(data: SloCounterData, id = "availability"): CountSeries {
  const s = emptySeries(
    data,
    id,
    "Availability (edge)",
    "good = increase(requests_total) − increase(errors_total), total = increase(requests_total), measured at gateway-edge and summed over routes",
  );
  const byRoute = new Map<string, typeof data.edge>();
  for (const e of data.edge) {
    const list = byRoute.get(e.route) ?? [];
    list.push(e);
    byRoute.set(e.route, list);
  }
  const routes = [...byRoute.keys()].sort();
  const obsCount = new Array(data.minutes).fill(0);
  const bridges = new Map<string, Bridge>();
  const resets = new Map<number, string[]>();

  for (const route of routes) {
    const samples = byRoute.get(route)!.slice().sort((a, b) => a.minute - b.minute);
    let prev: (typeof samples)[number] | null = null;
    for (const cur of samples) {
      if (!prev) {
        s.notes.push({
          rule: "baseline",
          minute: cur.minute,
          atMs: minuteToMs(data, cur.minute),
          text: `${route}: first sample at minute ${cur.minute} is the counter baseline; a cumulative counter's increase is only known from the second sample on.`,
        });
        prev = cur;
        continue;
      }
      let dTotal = cur.requestsTotal - prev.requestsTotal;
      let dErr = cur.errorsTotal - prev.errorsTotal;
      if (dTotal < 0 || dErr < 0) {
        // Counter reset: the process restarted and counted up from zero again.
        const list = resets.get(cur.minute) ?? [];
        list.push(`${route} ${fmt(prev.requestsTotal)} → ${fmt(cur.requestsTotal)}`);
        resets.set(cur.minute, list);
        dTotal = cur.requestsTotal;
        dErr = cur.errorsTotal;
      }
      const span = cur.minute - prev.minute;
      if (span === 1) {
        s.good[cur.minute] += dTotal - dErr;
        s.total[cur.minute] += dTotal;
        obsCount[cur.minute]++;
      } else if (span > 1) {
        const key = `${prev.minute + 1}-${cur.minute}`;
        const b = bridges.get(key) ?? { fromIdx: prev.minute + 1, toIdx: cur.minute, good: 0, total: 0, availableIdx: cur.minute };
        b.good += dTotal - dErr;
        b.total += dTotal;
        bridges.set(key, b);
      }
      prev = cur;
    }
  }
  for (let i = 0; i < data.minutes; i++) s.observed[i] = routes.length > 0 && obsCount[i] === routes.length;
  for (const [minute, list] of [...resets.entries()].sort((a, b) => a[0] - b[0])) {
    s.notes.push({
      rule: "counter_reset",
      minute,
      atMs: minuteToMs(data, minute),
      text: `Counter reset at minute ${minute} (${isoAt(minuteToMs(data, minute))}) on ${list.length} series (${list.join("; ")}): treated as a process restart, increase = the new value, no negative rate.`,
    });
  }
  s.bridges = [...bridges.values()].sort((a, b) => a.fromIdx - b.fromIdx);
  for (const b of s.bridges) {
    s.notes.push({
      rule: "bridge",
      minute: b.fromIdx,
      atMs: minuteToMs(data, b.fromIdx),
      text: `Minutes ${b.fromIdx}–${b.toIdx}: the cumulative sample at minute ${b.availableIdx} carries ${fmt(b.total)} requests and ${fmt(b.total - b.good)} errors over ${b.toIdx - b.fromIdx + 1} min. Long windows use this aggregate once it has arrived; the per-minute values stay unknown (no-data slices).`,
    });
  }
  return s;
}

/** Pick the latency bucket used as the "good" boundary; never interpolates above the threshold. */
export function latencyBucketFor(le: number[], thresholdMs: number): { index: number; le: number; exact: boolean } {
  let idx = -1;
  for (let i = 0; i < le.length; i++) if (le[i] <= thresholdMs) idx = i;
  if (idx < 0) idx = 0;
  return { index: idx, le: le[idx], exact: le[idx] === thresholdMs };
}

/** Latency SLI (threshold-based good events) from per-minute cumulative-by-bucket histogram rows. */
export function latencySeries(data: SloCounterData, thresholdMs: number, id = "latency"): CountSeries {
  const first: LatencyHistogramSample | undefined = data.latency[0];
  const bucket = first ? latencyBucketFor(first.le, thresholdMs) : { index: 0, le: thresholdMs, exact: true };
  const s = emptySeries(
    data,
    id,
    `Latency ≤ ${bucket.le} ms (edge)`,
    `good = requests in bucket le=${bucket.le} ms, total = requests in bucket le=+Inf; a request slower than ${bucket.le} ms is a bad event even when it succeeds`,
  );
  s.notes.push({
    rule: "latency_threshold",
    text: bucket.exact
      ? `Latency threshold ${thresholdMs} ms matches histogram bucket le=${bucket.le}.`
      : `Latency threshold ${thresholdMs} ms is not a bucket boundary; using le=${bucket.le} ms, the largest bucket at or below it (conservative: never counts a slower request as good).`,
  });
  for (const row of data.latency) {
    if (row.minute < 0 || row.minute >= data.minutes) continue;
    const total = row.counts[row.counts.length - 1] ?? 0;
    const good = row.counts[bucket.index] ?? 0;
    s.good[row.minute] = good;
    s.total[row.minute] = total;
    s.observed[row.minute] = true;
  }
  return s;
}

/**
 * Per-merchant availability SLI from per-minute merchant counters. A minute with no row for a merchant
 * is zero traffic for that merchant, unless it is a global scrape gap (then it is no data).
 */
export function merchantSeries(data: SloCounterData, gaps: ScrapeGap[] = findScrapeGaps(data)): Map<string, CountSeries> {
  const inGap = new Array(data.minutes).fill(false);
  for (const g of gaps) for (let m = g.fromMinute; m <= g.toMinute; m++) inGap[m] = true;
  const out = new Map<string, CountSeries>();
  const ids = [...new Set(data.merchants.map((m) => m.merchantId))].sort();
  for (const id of ids) {
    const s = emptySeries(data, `merchant:${id}`, `Merchant ${id}`, `good = requests − errors for merchant ${id} (user-visible, per minute), total = requests`);
    for (let i = 0; i < data.minutes; i++) s.observed[i] = !inGap[i];
    out.set(id, s);
  }
  for (const r of data.merchants) {
    const s = out.get(r.merchantId);
    if (!s || r.minute < 0 || r.minute >= data.minutes) continue;
    s.good[r.minute] += r.requests - r.errors;
    s.total[r.minute] += r.requests;
    s.observed[r.minute] = true;
  }
  return out;
}
