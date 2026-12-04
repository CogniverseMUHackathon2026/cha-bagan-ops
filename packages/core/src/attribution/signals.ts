// Derived signals that tell mechanisms apart (R10): the reporter split (source vs destination sidecar),
// resource saturation inside an upstream, and the discriminators named in the attribution.

import type { MetricSample } from "../types";
import { normaliseServiceId } from "./identity";

export interface ReporterSplit {
  upstream: string | null;
  /** 5xx counted by the caller's sidecar (reporter=source). */
  source: number;
  /** 5xx counted by the upstream's own sidecar (reporter=destination). */
  destination: number;
  /** R10 ambient variant: 5xx counted by the destination's shared waypoint proxy (reporter=waypoint). */
  waypoint: number;
  sourceFlags: string[];
  metricIds: string[];
}

export interface SaturationSignal {
  service: string;
  metricId: string;
  name: string;
  value: number;
  /** Configured maximum, when the series carries it as a label (pool_max / max / limit). */
  limit: number | null;
  kind: "usage" | "pending" | "queue";
  text: string;
}

export interface Discriminator {
  /** What was compared. */
  name: string;
  /** What the data shows. */
  observed: string;
  /** What that rules in or out. */
  implies: string;
  evidenceIds: string[];
}

const fmt = (n: number) => n.toLocaleString("en-US");
const is5xx = (code: string | undefined) => !!code && /^5\d\d$/.test(code);

/** Failure counts by reporter role for calls to `upstream` (Istio standard metrics, reporter=source|destination). */
export function reporterSplit(metrics: MetricSample[], upstream: string | null): ReporterSplit | null {
  let source = 0;
  let destination = 0;
  let waypoint = 0;
  const flags = new Set<string>();
  const ids: string[] = [];
  for (const m of metrics) {
    const reporter = m.labels.reporter;
    if (reporter !== "source" && reporter !== "destination" && reporter !== "waypoint") continue;
    if (!is5xx(m.labels.response_code ?? m.labels.status)) continue;
    const dest = normaliseServiceId(m.labels.destination_workload ?? m.labels.destination_service ?? "");
    if (upstream && dest && dest !== upstream) continue;
    ids.push(m.id);
    if (reporter === "source") {
      source += m.value;
      const f = m.labels.response_flags;
      if (f && f !== "-" && m.value > 0) flags.add(f);
    } else if (reporter === "waypoint") waypoint += m.value;
    else destination += m.value;
  }
  if (ids.length === 0) return null;
  return { upstream, source, destination, waypoint, sourceFlags: [...flags], metricIds: ids };
}

/** Resource-saturation series reported by a service about itself (pools, pending requests, queues). */
export function saturationSignals(metrics: MetricSample[], service: string | null): SaturationSignal[] {
  if (!service) return [];
  const out: SaturationSignal[] = [];
  for (const m of metrics) {
    if (normaliseServiceId(m.labels.service) !== service || m.labels.reporter) continue;
    if (!/connection|pool|queue|pending|thread/i.test(m.name)) continue;
    const limitRaw = m.labels.pool_max ?? m.labels.max ?? m.labels.limit;
    const limit = limitRaw !== undefined && Number.isFinite(Number(limitRaw)) ? Number(limitRaw) : null;
    const kind: SaturationSignal["kind"] = /pending|waiting/i.test(m.name) ? "pending" : /queue/i.test(m.name) ? "queue" : "usage";
    const saturated = kind === "usage" ? limit !== null && m.value >= limit : m.value > 0;
    if (!saturated) continue;
    const text =
      kind === "usage"
        ? `${m.name} = ${fmt(m.value)} of ${fmt(limit!)} (pool exhausted)`
        : `${m.name} = ${fmt(m.value)}${kind === "pending" ? " waiting" : " queued"}`;
    out.push({ service, metricId: m.id, name: m.name, value: m.value, limit, kind, text: `${service}: ${text}` });
  }
  return out;
}
