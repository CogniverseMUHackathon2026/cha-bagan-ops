// Health of the collection pipeline itself (R7). Backends can be up while the Collector is down; in
// that case results are partial and must be labelled degraded, and an empty window is a gap, not zero.
//   - now:     the Collector's health_check extension (:13133)
//   - history: Prometheus scrapes the Collector directly; up{job="otel-collector"} == 0 (or missing
//              samples) marks an outage interval.

import type { ResilientHttp } from "../resilience";
import { backendHttp, type LiveTelemetryConfig } from "./common";

export interface OutageInterval {
  startMs: number;
  endMs: number;
  /** "down" = up == 0 samples; "missing" = no scrape samples (Prometheus or collector unreachable). */
  evidence: "down" | "missing";
}

export interface PipelineStatus {
  collector: "up" | "down" | "unknown";
  checkedAtMs: number;
  /** When the current outage began, as far as this process or Prometheus can tell. */
  downSinceMs?: number;
  detail: string;
  degraded: boolean;
  label: string;
}

const SCRAPE_STEP_S = 5;

export class PipelineHealth {
  private cached?: PipelineStatus;
  private downSinceMs?: number;
  private readonly promHttp: ResilientHttp;
  private outageCache = new Map<string, { atMs: number; value: OutageInterval[] | null }>();

  constructor(private readonly cfg: LiveTelemetryConfig) {
    // The health probe is a plain 1.5 s fetch (cached 5 s): it must notice recovery immediately, so no breaker.
    this.promHttp = backendHttp("prometheus-pipeline", { ...cfg.limits, maxQueriesPerMinute: 60 });
  }

  /** Current collector state (cached 5 s so polling adapters add no load). */
  async status(): Promise<PipelineStatus> {
    const now = Date.now();
    if (this.cached && now - this.cached.checkedAtMs < 5000) return this.cached;
    let collector: PipelineStatus["collector"] = "unknown";
    let detail = "";
    try {
      const res = await fetchWithTimeout(`${this.cfg.collectorHealthUrl}/`, 1500);
      collector = res.ok ? "up" : "down";
      detail = res.ok ? "collector health_check OK" : `collector health_check HTTP ${res.status}`;
    } catch (e) {
      collector = "down";
      detail = `collector health_check unreachable: ${(e as { cause?: { code?: string } })?.cause?.code ?? (e as Error).message}`;
    }
    if (collector === "down") {
      if (this.downSinceMs === undefined) {
        // Ask Prometheus when it last saw the collector up, so "since" survives a process restart.
        const lastUp = await this.lastSeenUpMs().catch(() => undefined);
        this.downSinceMs = lastUp ?? now;
      }
    } else {
      this.downSinceMs = undefined;
    }
    const degraded = collector !== "up";
    this.cached = {
      collector,
      checkedAtMs: now,
      downSinceMs: this.downSinceMs,
      detail,
      degraded,
      label: degraded
        ? `DEGRADED: OpenTelemetry Collector ${collector}${this.downSinceMs ? ` since ${new Date(this.downSinceMs).toISOString()}` : ""}; telemetry after that point is missing (a gap, not zero)`
        : "telemetry pipeline healthy",
    };
    return this.cached;
  }

  private async lastSeenUpMs(): Promise<number | undefined> {
    const end = Date.now() / 1000;
    const url = `${this.cfg.prometheusUrl}/api/v1/query_range?query=${encodeURIComponent('up{job="otel-collector"}')}&start=${end - 3600}&end=${end}&step=${SCRAPE_STEP_S}`;
    const res = await this.promHttp.request(url);
    const body = (await res.json()) as PromRange;
    let last: number | undefined;
    for (const s of body.data?.result ?? []) for (const [t, v] of s.values) if (v === "1") last = Math.max(last ?? 0, t * 1000);
    return last;
  }

  /**
   * Outage intervals of the collector within [startMs, endMs], from Prometheus' own scrapes.
   * Returns null when Prometheus holds no collector-health data for that window at all (unknown).
   */
  async outages(startMs: number, endMs: number): Promise<OutageInterval[] | null> {
    const key = `${Math.floor(startMs / 5000)}-${Math.floor(endMs / 5000)}`;
    const hit = this.outageCache.get(key);
    if (hit && Date.now() - hit.atMs < 15_000) return hit.value;
    const spanS = Math.max(1, (endMs - startMs) / 1000);
    const step = Math.max(SCRAPE_STEP_S, Math.ceil(spanS / 1000)); // never more than ~1000 points
    const url =
      `${this.cfg.prometheusUrl}/api/v1/query_range?query=${encodeURIComponent('up{job="otel-collector"}')}` +
      `&start=${startMs / 1000}&end=${endMs / 1000}&step=${step}`;
    const res = await this.promHttp.request(url);
    const body = (await res.json()) as PromRange;
    const samples = new Map<number, string>();
    for (const s of body.data?.result ?? []) for (const [t, v] of s.values) samples.set(Math.round(t), v);
    if (samples.size === 0) {
      this.outageCache.set(key, { atMs: Date.now(), value: null });
      return null;
    }
    const out: OutageInterval[] = [];
    let cur: OutageInterval | undefined;
    // Walk the expected grid; Prometheus' lookback (5 min) fills short gaps, so a "down" sample or a
    // missing point both count. Only judge the grid between the first and last known samples.
    const times = [...samples.keys()].sort((a, b) => a - b);
    for (let t = times[0]; t <= times[times.length - 1]; t += step) {
      const v = samples.get(t);
      const bad = v === undefined ? "missing" : v === "0" ? "down" : undefined;
      if (bad) {
        if (!cur) cur = { startMs: t * 1000, endMs: t * 1000, evidence: bad };
        cur.endMs = (t + step) * 1000;
        if (bad === "down") cur.evidence = "down";
      } else if (cur) {
        out.push(cur);
        cur = undefined;
      }
    }
    if (cur) out.push(cur);
    // The query grid cannot see a collector that is down *now* if its last sample is still inside
    // Prometheus' lookback; the live probe covers that case.
    this.outageCache.set(key, { atMs: Date.now(), value: out });
    return out;
  }
}

interface PromRange {
  data?: { result?: Array<{ metric: Record<string, string>; values: Array<[number, string]> }> };
}

async function fetchWithTimeout(url: string, ms: number): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}
