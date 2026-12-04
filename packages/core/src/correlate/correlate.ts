// Scenario O (alert storm): many services alert within a minute. Alerts are grouped by time, then linked
// through the dependency graph to the one upstream they all reach; the storm becomes ONE incident with one
// upstream cause. Every link explains itself, and services that merely share a team are never added.

import type { MetricSample, ServiceInfo } from "../types";

export interface ServiceAlert {
  id: string;
  service: string;
  alertname: string;
  firedAtMs: number;
}

export interface ServiceNode {
  id: string;
  owner: string;
  dependsOn: string[];
  edgePath: boolean;
}

export interface LinkedAlert {
  alert: ServiceAlert;
  link: "root" | "dependency_path" | "time_only";
  /** Service path from the alerting service to the root (inclusive). */
  path: string[];
  explanation: string;
}

export interface CorrelatedIncident {
  id: string;
  rootService: string;
  /** How many alerting services reach the root through the dependency graph. */
  coverage: number;
  firstMs: number;
  lastMs: number;
  alerts: LinkedAlert[];
  /** Filled by the caller from the attribution (e.g. "DestinationRule/ledger-service maxConnections 200→20"). */
  rootCause: string | null;
  explanation: string;
}

export interface CorrelationResult {
  totalServices: number;
  alertingServices: number;
  alerts: number;
  incidents: CorrelatedIncident[];
  /** Services not alerting and not on any path to a root — not in the blast radius, with the reason. */
  notAffected: { service: string; owner: string; reason: string }[];
  explanation: string;
}

export interface CorrelationOptions {
  /** Alerts within this gap of the previous alert belong to the same storm. */
  stormGapMs: number;
  /** A root must explain at least this many alerting services. */
  minCoverage: number;
  /** Merge storm alerts with no dependency path into the storm's incident (flagged time_only) instead of opening their own. */
  mergeTimeOnly: boolean;
  /** Preferred root (e.g. the attributed upstream) when it explains as many alerts as the best candidate. */
  rootHint?: string | null;
}

export const DEFAULT_CORRELATION: CorrelationOptions = { stormGapMs: 60_000, minCoverage: 2, mergeTimeOnly: true };

/** Alerts carried as Prometheus ALERTS series (alertstate=firing). */
export function alertsFromMetrics(metrics: MetricSample[]): ServiceAlert[] {
  return metrics
    .filter((m) => m.name === "ALERTS" && (m.labels.alertstate ?? "firing") === "firing" && m.labels.service)
    .map((m) => {
      const fired = m.labels.fired_at ? Date.parse(m.labels.fired_at) : NaN;
      return { id: m.id, service: m.labels.service, alertname: m.labels.alertname ?? "alert", firedAtMs: Number.isNaN(fired) ? m.windowStartMs : fired };
    });
}

/** The dependency graph from the platform configuration plus any extra services (scenario O's fictional ones). */
export function serviceGraphFrom(
  services: ServiceInfo[],
  dependencies: Record<string, string[]>,
  extra: { id: string; owner: string; dependsOn: string[]; edgePath?: boolean }[] = [],
): ServiceNode[] {
  const nodes = new Map<string, ServiceNode>();
  for (const s of services) nodes.set(s.id, { id: s.id, owner: s.owner, dependsOn: [...(dependencies[s.id] ?? [])], edgePath: s.edgePath });
  for (const e of extra) {
    const cur = nodes.get(e.id);
    if (cur) cur.dependsOn = [...new Set([...cur.dependsOn, ...e.dependsOn])];
    else nodes.set(e.id, { id: e.id, owner: e.owner, dependsOn: [...e.dependsOn], edgePath: e.edgePath ?? false });
  }
  return [...nodes.values()];
}

/** Shortest dependency path from `from` down to `to` (following "depends on" edges), or null. */
function pathTo(graph: Map<string, ServiceNode>, from: string, to: string): string[] | null {
  if (from === to) return [from];
  const prev = new Map<string, string>();
  const queue = [from];
  const seen = new Set([from]);
  while (queue.length) {
    const cur = queue.shift()!;
    for (const d of graph.get(cur)?.dependsOn ?? []) {
      if (seen.has(d)) continue;
      seen.add(d);
      prev.set(d, cur);
      if (d === to) {
        const path = [d];
        let x = d;
        while (prev.has(x)) {
          x = prev.get(x)!;
          path.unshift(x);
        }
        return path;
      }
      queue.push(d);
    }
  }
  return null;
}

export function correlateAlerts(alerts: ServiceAlert[], graphNodes: ServiceNode[], opts: Partial<CorrelationOptions> = {}): CorrelationResult {
  const o: CorrelationOptions = { ...DEFAULT_CORRELATION, ...opts };
  const graph = new Map(graphNodes.map((n) => [n.id, n]));
  const sorted = [...alerts].sort((a, b) => a.firedAtMs - b.firedAtMs);

  // 1. Storms: alerts separated by less than stormGapMs.
  const storms: ServiceAlert[][] = [];
  for (const a of sorted) {
    const last = storms[storms.length - 1];
    if (last && a.firedAtMs - last[last.length - 1].firedAtMs <= o.stormGapMs) last.push(a);
    else storms.push([a]);
  }

  const incidents: CorrelatedIncident[] = [];
  const onPath = new Set<string>();
  let n = 0;
  for (const storm of storms) {
    let pending = [...storm];
    while (pending.length) {
      const services = [...new Set(pending.map((a) => a.service))];
      // 2. Root = the service reached by the most alerting services (ties: the hint, then the deepest).
      let best: { root: string; covered: string[] } | null = null;
      for (const cand of graph.keys()) {
        const covered = services.filter((s) => pathTo(graph, s, cand) !== null);
        if (!best || covered.length > best.covered.length) best = { root: cand, covered };
        else if (covered.length === best.covered.length) {
          const hintWins = o.rootHint && cand === o.rootHint && best.root !== o.rootHint;
          const deeper = pathTo(graph, best.root, cand) !== null && best.root !== o.rootHint;
          if (hintWins || deeper) best = { root: cand, covered };
        }
      }
      if (!best || best.covered.length < o.minCoverage) {
        // No shared upstream explains these alerts: each service is its own incident.
        for (const svc of services) {
          const own = pending.filter((a) => a.service === svc);
          incidents.push(makeIncident(++n, svc, 1, own.map((a) => ({ alert: a, link: "root" as const, path: [svc], explanation: `${svc} alerted; no shared upstream with other alerts in the storm` })), null));
        }
        break;
      }
      const linked: LinkedAlert[] = [];
      const rest: ServiceAlert[] = [];
      for (const a of pending) {
        const path = pathTo(graph, a.service, best.root);
        if (path) {
          for (const p of path) onPath.add(p);
          linked.push({
            alert: a,
            link: a.service === best.root ? "root" : "dependency_path",
            path,
            explanation: a.service === best.root ? `${a.service} is the root service itself` : `${path.join(" → ")}: depends on ${best.root}${path.length > 2 ? " transitively" : " directly"}`,
          });
        } else rest.push(a);
      }
      if (o.mergeTimeOnly) {
        for (const a of rest) {
          linked.push({
            alert: a,
            link: "time_only",
            path: [a.service],
            explanation: `${a.service} alerted inside the same storm (within ${Math.round(o.stormGapMs / 1000)} s) but has no dependency path to ${best.root} in the graph: linked by time only, flagged for review — not a separate incident`,
          });
        }
        pending = [];
      } else pending = rest;
      onPath.add(best.root);
      incidents.push(makeIncident(++n, best.root, best.covered.length, linked, null));
    }
  }

  const alerting = new Set(alerts.map((a) => a.service));
  const notAffected: CorrelationResult["notAffected"] = [];
  for (const node of graph.values()) {
    if (alerting.has(node.id) || onPath.has(node.id)) continue;
    const sameTeam = [...alerting].filter((s) => graph.get(s)?.owner === node.owner);
    notAffected.push({
      service: node.id,
      owner: node.owner,
      reason: sameTeam.length
        ? `no alert and no dependency path to the root; shares team ${node.owner} with ${sameTeam.slice(0, 3).join(", ")}${sameTeam.length > 3 ? "…" : ""}, which is not a reason to add it to the blast radius`
        : "no alert and no dependency path to the root",
    });
  }

  const totalAlerts = alerts.length;
  return {
    totalServices: graph.size,
    alertingServices: alerting.size,
    alerts: totalAlerts,
    incidents,
    notAffected,
    explanation: `${totalAlerts} alert(s) from ${alerting.size} of ${graph.size} services → ${incidents.length} incident(s)${incidents.length ? `: ${incidents.map((i) => `${i.id} rooted at ${i.rootService} (${i.alerts.length} alerts, ${i.coverage} via the dependency graph${i.alerts.some((a) => a.link === "time_only") ? `, ${i.alerts.filter((a) => a.link === "time_only").length} by time only` : ""})`).join("; ")}` : ""}.`,
  };
}

function makeIncident(n: number, root: string, coverage: number, alerts: LinkedAlert[], rootCause: string | null): CorrelatedIncident {
  const times = alerts.map((a) => a.alert.firedAtMs);
  const first = Math.min(...times);
  const last = Math.max(...times);
  return {
    id: `CORR-${n}`,
    rootService: root,
    coverage,
    firstMs: first,
    lastMs: last,
    alerts,
    rootCause,
    explanation: `${alerts.length} alert(s) between ${new Date(first).toISOString()} and ${new Date(last).toISOString()} linked to one upstream, ${root}: ${coverage} alerting service(s) depend on it${alerts.some((a) => a.link === "time_only") ? `; ${alerts.filter((a) => a.link === "time_only").map((a) => a.alert.service).join(", ")} linked by time only` : ""}.`,
  };
}

/** Attach the attributed cause to the incident whose root is the attribution's upstream. */
export function attachRootCause(result: CorrelationResult, upstream: string | null, cause: string | null): CorrelationResult {
  return {
    ...result,
    incidents: result.incidents.map((i) =>
      upstream && i.rootService === upstream && cause
        ? { ...i, rootCause: cause, explanation: `${i.explanation} Upstream cause: ${cause}.` }
        : i,
    ),
  };
}
