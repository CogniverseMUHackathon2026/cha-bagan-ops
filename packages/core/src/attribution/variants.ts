// R10 mechanism variants (Section 18: "HTTP/2, ambient waypoint, partial vs full ejection"). The same 503 can come
// from different Envoy limits depending on the data plane, the upstream protocol and how many hosts outlier
// detection has taken out. This module reads those facts from telemetry (falling back to declared platform facts)
// and decides WHICH config field is binding, so attribution names the right field and is not fooled by a
// look-alike change to a neighbouring field on the same object.
//
// Envoy/Istio semantics used here (stated so a reviewer can check them):
// - Istio DestinationRule connectionPool → Envoy circuit breakers on the caller-side cluster:
//     tcp.maxConnections             → max_connections      (gauge cx_open;          stat upstream_cx_overflow — only queues, errata #2)
//     http.http1MaxPendingRequests   → max_pending_requests (gauge rq_pending_open;  stat upstream_rq_pending_overflow → 503 UO)
//     http.http2MaxRequests          → max_requests         (gauge rq_open;          overflow also counted in upstream_rq_pending_overflow → 503 UO)
//     http.maxConcurrentStreams      → streams per HTTP/2 connection; when every connection is full new requests wait in the pending queue
//     http.maxRetries                → max_retries          (gauge rq_retry_open;    stat upstream_rq_retry_overflow)
// - HTTP/2 multiplexes many requests on few connections: the pending queue stays empty and max_requests binds instead.
// - Sidecar mode enforces the limit in EACH caller pod's sidecar (scaling callers adds capacity, errata #7); ambient mode
//   enforces L7 policy once, at the destination's shared waypoint (reporter="waypoint"), so scaling callers does not help.
// - UH (no healthy upstream) needs EVERY host ejected. maxEjectionPercent caps how many hosts may be out at once:
//   full ejection is only possible when it allows 100%; partial ejection leaves healthy hosts serving.

import type { ConfigRevision, LogLine, MetricSample } from "../types";
import type { PlatformFacts } from "./facts";
import type { FailureMode, ModeClassification } from "./modes";
import { normaliseServiceId } from "./identity";
import type { Discriminator, ReporterSplit } from "./signals";
import type { MechanismFit } from "./candidates";

export type DataPlaneMode = "sidecar" | "ambient";
export type UpstreamProtocol = "HTTP/1.1" | "HTTP/2";
export type BreakerThreshold = "cx" | "rq_pending" | "rq" | "rq_retry";

export interface DataPlaneReading {
  mode: DataPlaneMode;
  /** Where the connection-pool limit is enforced. */
  enforcedAt: string;
  /** True when every caller pod enforces its own copy of the limit (sidecar); false for a shared waypoint. */
  perCallerPod: boolean;
  /** The Istio reporter role that sees the mesh-generated 503s. */
  reporter: "source" | "waypoint";
  basis: string;
  evidenceIds: string[];
}

export interface ProtocolReading {
  value: UpstreamProtocol;
  basis: string;
  evidenceIds: string[];
}

export interface BreakerReading {
  threshold: BreakerThreshold;
  open: boolean;
  metricId: string;
  name: string;
}

export interface BindingLimit {
  /** The Envoy threshold that refused the requests. */
  envoyThreshold: string;
  /** Last segment of the Istio DestinationRule field that sets it (e.g. "http2MaxRequests"). */
  field: string;
  /** Full Istio field path. */
  fieldPath: string;
  observed: string;
  evidenceIds: string[];
}

export interface EjectionReading {
  hosts: number;
  ejected: number;
  /** ejected / hosts × 100, rounded to one decimal. */
  percent: number;
  /** maxEjectionPercent in force (latest revision, live state or metric label), when known. */
  maxEjectionPercent: number | null;
  /** Ejections refused because the cap was reached (outlier_detection_ejections_overflow). */
  overflow: number;
  capReached: boolean;
  scope: "full" | "partial";
  /** Share of failing attempts carrying UH. */
  uhShare: number;
  /** For full ejection: the revision that raised maxEjectionPercent to allow it, when one did. */
  capRaisedBy: string | null;
  /** Upstream pods that themselves answered 5xx (reporter=destination, per pod). */
  failingHosts: string[];
  evidenceIds: string[];
}

export interface MechanismVariant {
  /** Short labels for the variants recognised, e.g. ["HTTP/2", "ambient waypoint", "partial ejection"]. */
  labels: string[];
  dataPlane: DataPlaneReading | null;
  protocol: ProtocolReading | null;
  breakers: BreakerReading[];
  bindingLimit: BindingLimit | null;
  ejection: EjectionReading | null;
  notes: string[];
  discriminators: Discriminator[];
  /** Metric/log ids the readings rest on (all exist in the inputs). */
  evidenceIds: string[];
}

export interface VariantInput {
  mode: FailureMode;
  caller: string | null;
  upstream: string | null;
  metrics: MetricSample[];
  logs: LogLine[];
  revisions: ConfigRevision[];
  facts: PlatformFacts;
  classification: ModeClassification;
  split: ReporterSplit | null;
}

const n0 = (x: number) => x.toLocaleString("en-US");
const lastSeg = (f: string) => f.split(".").pop() ?? f;

const FIELD_OF: Record<BreakerThreshold, { field: string; path: string; envoy: string }> = {
  cx: { field: "maxConnections", path: "trafficPolicy.connectionPool.tcp.maxConnections", envoy: "max_connections (cx_open)" },
  rq_pending: { field: "http1MaxPendingRequests", path: "trafficPolicy.connectionPool.http.http1MaxPendingRequests", envoy: "max_pending_requests (rq_pending_open)" },
  rq: { field: "http2MaxRequests", path: "trafficPolicy.connectionPool.http.http2MaxRequests", envoy: "max_requests (rq_open)" },
  rq_retry: { field: "maxRetries", path: "trafficPolicy.connectionPool.http.maxRetries", envoy: "max_retries (rq_retry_open)" },
};

/** Does this metric describe the cluster/service `upstream`? */
function aboutUpstream(m: MetricSample, upstream: string | null): boolean {
  if (!upstream) return true;
  let raw = m.labels.cluster ?? m.labels.destination_workload ?? m.labels.destination_service ?? m.labels.service;
  // Waypoint/inbound clusters ("inbound-vip|8080|http|ledger-service.ns.svc…") name the service in the last segment.
  if (raw && raw.includes("|") && !raw.includes("||")) raw = raw.split("|").pop() ?? raw;
  const id = normaliseServiceId(raw);
  return !id || id === upstream;
}

function breakerThreshold(name: string): BreakerThreshold | null {
  const m = /circuit_breakers?_(?:default|high)_(rq_pending|rq_retry|rq|cx_pool|cx)_open$/.exec(name);
  if (!m || m[1] === "cx_pool") return null;
  return m[1] as BreakerThreshold;
}

/** Latest value of `field` on `upstream`'s DestinationRule: newest revision, else live state. */
function fieldValue(revisions: ConfigRevision[], facts: PlatformFacts, upstream: string | null, field: string): number | null {
  const revs = revisions
    .filter((r) => r.objectKind === "DestinationRule" && lastSeg(r.field) === field && (!upstream || normaliseServiceId(r.objectName) === upstream))
    .sort((a, b) => (b.syncedAtMs ?? b.mergedAtMs ?? b.committedAtMs) - (a.syncedAtMs ?? a.mergedAtMs ?? a.committedAtMs));
  const live = (facts.liveState ?? []).find((l) => /^DestinationRule\//.test(l.object) && lastSeg(l.field) === field && (!upstream || normaliseServiceId(l.object.split("/")[1]) === upstream));
  const raw = live?.value ?? revs[0]?.currentValue;
  const n = Number(raw);
  return raw !== undefined && Number.isFinite(n) ? n : null;
}

export function readDataPlane(metrics: MetricSample[], facts: PlatformFacts, caller: string | null, upstream: string | null): DataPlaneReading | null {
  const waypointSeries = metrics.filter((m) => m.labels.reporter === "waypoint" && aboutUpstream(m, upstream));
  const waypointStats = metrics.filter((m) => /waypoint/.test(m.labels.reporter ?? "") && m.labels.reporter !== "waypoint" && aboutUpstream(m, upstream));
  const declared = facts.mesh?.dataPlane;
  if (waypointSeries.length > 0 || waypointStats.length > 0 || declared === "ambient") {
    const name =
      waypointSeries.find((m) => m.labels.waypoint)?.labels.waypoint ??
      waypointStats[0]?.labels.reporter ??
      (upstream ? facts.mesh?.waypoints?.[upstream] : undefined) ??
      `${upstream ?? "upstream"}-waypoint`;
    const ids = [...waypointSeries, ...waypointStats].map((m) => m.id);
    return {
      mode: "ambient",
      enforcedAt: `${name} (shared waypoint for ${upstream ?? "the upstream"})`,
      perCallerPod: false,
      reporter: "waypoint",
      basis: ids.length
        ? `${ids.length} series reported by the waypoint (reporter=waypoint / ${name}); no caller sidecar reports them`
        : `declared data plane: ambient (waypoint ${name})`,
      evidenceIds: ids,
    };
  }
  const sourceSeries = metrics.filter((m) => m.labels.reporter === "source" && aboutUpstream(m, upstream));
  if (sourceSeries.length > 0 || declared === "sidecar") {
    return {
      mode: "sidecar",
      enforcedAt: `${caller ?? "the caller"}'s sidecar, per caller pod`,
      perCallerPod: true,
      reporter: "source",
      basis: sourceSeries.length ? `reporter=source series from ${caller ?? "the caller"}'s sidecar` : "declared data plane: sidecar",
      evidenceIds: sourceSeries.map((m) => m.id),
    };
  }
  return null;
}

export function readProtocol(metrics: MetricSample[], facts: PlatformFacts, revisions: ConfigRevision[], upstream: string | null): ProtocolReading | null {
  const h2 = metrics.filter((m) => /upstream_cx_http2_total$/.test(m.name) && m.value > 0 && aboutUpstream(m, upstream));
  const h1 = metrics.filter((m) => /upstream_cx_http1_total$/.test(m.name) && m.value > 0 && aboutUpstream(m, upstream));
  if (h2.length > 0 && h1.length === 0) {
    return { value: "HTTP/2", basis: `upstream connections are HTTP/2 (${h2.map((m) => `${m.name} = ${n0(m.value)}`).join(", ")}; no HTTP/1.1 connections)`, evidenceIds: h2.map((m) => m.id) };
  }
  if (h1.length > 0 && h2.length === 0) {
    return { value: "HTTP/1.1", basis: `upstream connections are HTTP/1.1 (${h1.map((m) => `${m.name} = ${n0(m.value)}`).join(", ")})`, evidenceIds: h1.map((m) => m.id) };
  }
  const declared = upstream ? facts.mesh?.protocols?.[upstream] : undefined;
  if (declared) return { value: /2|grpc/i.test(declared) ? "HTTP/2" : "HTTP/1.1", basis: `declared upstream protocol ${declared}`, evidenceIds: [] };
  const upgrade = revisions.find((r) => r.objectKind === "DestinationRule" && /h2UpgradePolicy/.test(r.field) && normaliseServiceId(r.objectName) === upstream);
  if (upgrade) return { value: upgrade.currentValue === "UPGRADE" ? "HTTP/2" : "HTTP/1.1", basis: `h2UpgradePolicy = ${upgrade.currentValue} (${upgrade.id})`, evidenceIds: [] };
  return null;
}

export function readBreakers(metrics: MetricSample[], upstream: string | null): BreakerReading[] {
  const out: BreakerReading[] = [];
  for (const m of metrics) {
    const t = breakerThreshold(m.name);
    if (!t || !aboutUpstream(m, upstream)) continue;
    out.push({ threshold: t, open: m.value > 0, metricId: m.id, name: m.name });
  }
  return out;
}

/** The connection-pool threshold that refused the requests, from breaker gauges, else from an active stat pinned at a configured value. */
function bindingLimitFrom(
  breakers: BreakerReading[],
  protocol: ProtocolReading | null,
  metrics: MetricSample[],
  revisions: ConfigRevision[],
  facts: PlatformFacts,
  upstream: string | null,
): BindingLimit | null {
  const open = breakers.filter((b) => b.open);
  const closed = breakers.filter((b) => !b.open);
  const stat = (re: RegExp) => metrics.find((m) => re.test(m.name) && aboutUpstream(m, upstream));
  const rqActive = stat(/upstream_rq_active$/);
  const pendingActive = stat(/upstream_rq_pending_active$/);
  const cxActive = stat(/upstream_cx_active$/);
  const closedTxt = closed.length ? `; ${closed.map((b) => `${b.name} = 0`).join(", ")}` : "";

  // Requests are refused (503 UO) by max_requests or max_pending_requests; max_connections alone only queues (errata #2).
  const refusing = open.find((b) => b.threshold === "rq") ?? open.find((b) => b.threshold === "rq_pending") ?? open.find((b) => b.threshold === "cx");
  if (refusing) {
    const t = refusing.threshold;
    let f = FIELD_OF[t];
    const ids = [refusing.metricId, ...closed.map((b) => b.metricId)];
    let observed = `${refusing.name} = 1 (open)${closedTxt}`;
    if (t === "rq_pending" && protocol?.value === "HTTP/2") {
      // HTTP/2: requests only wait when every connection is at its stream limit and no new connection may open.
      const streams = fieldValue(revisions, facts, upstream, "maxConcurrentStreams");
      const conns = fieldValue(revisions, facts, upstream, "maxConnections");
      const streamsActive = stat(/upstream_cx_http2_streams_active|http2_active_streams/);
      if (streams !== null && streamsActive && conns !== null && cxActive && cxActive.value >= conns && streamsActive.value >= streams * conns) {
        f = { field: "maxConcurrentStreams", path: "trafficPolicy.connectionPool.http.maxConcurrentStreams", envoy: "HTTP/2 max_concurrent_streams per connection (pending queue fills)" };
        observed += `; ${streamsActive.name} = ${n0(streamsActive.value)} = ${conns} connections × ${streams} streams`;
        ids.push(streamsActive.id, cxActive.id);
      }
    }
    if (t === "rq" && rqActive) {
      observed += `; ${rqActive.name} = ${n0(rqActive.value)}`;
      ids.push(rqActive.id);
    }
    if (pendingActive && (t === "rq" || f.field === "maxConcurrentStreams")) {
      observed += `; ${pendingActive.name} = ${n0(pendingActive.value)}`;
      ids.push(pendingActive.id);
    }
    if (t === "cx" && !open.some((b) => b.threshold === "rq_pending")) {
      // max_connections open with the pending queue closed cannot produce fast 503s on its own.
      observed += " (max_connections only queues; pending queue not overflowing)";
    }
    return { envoyThreshold: f.envoy, field: f.field, fieldPath: f.path, observed, evidenceIds: [...new Set(ids)] };
  }

  // No gauges: an active stat pinned exactly at a configured value names the limit.
  const pinned: [MetricSample | undefined, BreakerThreshold][] = [
    [rqActive, "rq"],
    [pendingActive, "rq_pending"],
  ];
  for (const [m, t] of pinned) {
    if (!m) continue;
    const v = fieldValue(revisions, facts, upstream, FIELD_OF[t].field);
    if (v !== null && m.value === v && v > 0) {
      return { envoyThreshold: FIELD_OF[t].envoy, field: FIELD_OF[t].field, fieldPath: FIELD_OF[t].path, observed: `${m.name} = ${n0(m.value)} = configured ${FIELD_OF[t].field}`, evidenceIds: [m.id] };
    }
  }
  return null;
}

export function readEjection(
  metrics: MetricSample[],
  revisions: ConfigRevision[],
  facts: PlatformFacts,
  classification: ModeClassification,
  upstream: string | null,
): EjectionReading | null {
  if (!upstream) return null;
  const active = metrics.filter((m) => m.name === "outlier_detection_ejections_active" && aboutUpstream(m, upstream));
  const ejected = active.length ? Math.max(...active.map((m) => m.value)) : 0;
  if (ejected <= 0) return null;
  const membership = metrics.find((m) => /membership_total$/.test(m.name) && aboutUpstream(m, upstream));
  const hosts = membership?.value ?? facts.workloads[upstream]?.desired ?? 0;
  if (hosts <= 0) return null;
  const overflowM = metrics.filter((m) => /ejections_overflow$/.test(m.name) && aboutUpstream(m, upstream));
  const overflow = overflowM.reduce((s, m) => s + m.value, 0);
  const label = active.find((m) => m.labels.max_ejection_percent)?.labels.max_ejection_percent;
  const maxEjectionPercent = fieldValue(revisions, facts, upstream, "maxEjectionPercent") ?? (label !== undefined && Number.isFinite(Number(label)) ? Number(label) : null);
  const percent = Math.round((ejected / hosts) * 1000) / 10;
  const capRev = revisions.find((r) => {
    if (r.objectKind !== "DestinationRule" || lastSeg(r.field) !== "maxEjectionPercent" || normaliseServiceId(r.objectName) !== upstream) return false;
    const prev = Number(r.previousValue);
    const cur = Number(r.currentValue);
    return Number.isFinite(prev) && Number.isFinite(cur) && prev < percent && cur >= percent;
  });
  const uh = classification.modes.find((m) => m.mode === "host_ejection")?.attempts ?? 0;
  const failingHosts = [
    ...new Set(
      metrics
        .filter((m) => m.labels.reporter === "destination" && /^5/.test(m.labels.response_code ?? m.labels.status ?? "") && m.value > 0 && (m.labels.destination_pod ?? m.labels.pod) && aboutUpstream(m, upstream))
        .map((m) => (m.labels.destination_pod ?? m.labels.pod) as string),
    ),
  ];
  return {
    hosts,
    ejected,
    percent,
    maxEjectionPercent,
    overflow,
    capReached: overflow > 0 || (maxEjectionPercent !== null && percent >= maxEjectionPercent && percent < 100),
    scope: ejected >= hosts ? "full" : "partial",
    capRaisedBy: capRev?.id ?? null,
    uhShare: classification.failingAttempts ? uh / classification.failingAttempts : 0,
    failingHosts,
    evidenceIds: [...active, ...(membership ? [membership] : []), ...overflowM].map((m) => m.id),
  };
}

/** Analyse the variant for the primary mechanism. Never throws; returns empty readings when nothing applies. */
export function analyseVariant(input: VariantInput): MechanismVariant {
  const { mode, caller, upstream, metrics, revisions, facts, classification, split } = input;
  const labels: string[] = [];
  const notes: string[] = [];
  const discriminators: Discriminator[] = [];
  const poolish = mode === "pool_overflow" || mode === "retries_exhausted";
  const dataPlane = upstream ? readDataPlane(metrics, facts, caller, upstream) : null;
  const protocol = upstream ? readProtocol(metrics, facts, revisions, upstream) : null;
  const breakers = upstream ? readBreakers(metrics, upstream) : [];
  const bindingLimit = poolish ? bindingLimitFrom(breakers, protocol, metrics, revisions, facts, upstream) : null;
  const ejection = readEjection(metrics, revisions, facts, classification, upstream);
  const up = upstream ?? "the upstream";

  if (protocol?.value === "HTTP/2") {
    labels.push("HTTP/2");
    if (poolish) {
      notes.push(
        `HTTP/2 to ${up}: ${protocol.basis}. Requests multiplex as streams on a few connections, so the pending queue (http1MaxPendingRequests) and maxConnections rarely bind; ` +
          `the limit that refuses requests is max_requests (http2MaxRequests) or, when every connection is at maxConcurrentStreams, the pending queue behind them.`,
      );
    }
  }
  if (bindingLimit) {
    discriminators.push({
      name: "Which connection-pool breaker opened",
      observed: bindingLimit.observed,
      implies: `${bindingLimit.envoyThreshold} refused the requests, so the binding field is ${bindingLimit.fieldPath}; a change to another connectionPool field on the same object did not cause these 503s`,
      evidenceIds: bindingLimit.evidenceIds,
    });
  }

  if (dataPlane?.mode === "ambient") {
    labels.push("ambient waypoint");
    const wp = metrics.filter((m) => m.labels.reporter === "waypoint" && /^5/.test(m.labels.response_code ?? "") && aboutUpstream(m, upstream));
    const wpCount = wp.reduce((s, m) => s + m.value, 0);
    const wpFlags = [...new Set(wp.map((m) => m.labels.response_flags).filter((f): f is string => !!f && f !== "-"))];
    const dest = split?.destination ?? 0;
    // Ambient has no L7 reporter=destination: the upstream's own server counter is the destination-side evidence.
    const own = metrics.filter((m) => /http_server_requests_total|http_server_request_count/.test(m.name) && normaliseServiceId(m.labels.service) === upstream && /^5/.test(m.labels.status_class ?? m.labels.status ?? m.labels.code ?? ""));
    const ownErr = own.reduce((s, m) => s + m.value, 0);
    const ownTxt = own.length ? `; ${up}'s own server counter: ${n0(ownErr)} × 5xx` : "";
    if (poolish || mode === "host_ejection") {
      discriminators.push({
        name: "503s by reporter (ambient: waypoint vs destination)",
        observed: `${n0(wpCount)} × 503${wpFlags.length ? " " + wpFlags.join("/") : ""} at reporter=waypoint vs ${n0(dest)} × 503 at reporter=destination${ownTxt}; no caller sidecar exists to report them`,
        implies: `${dataPlane.enforcedAt} refused the calls before they reached a ${up} pod — a configured mesh limit, not an application regression in ${up}, which would show 503 at reporter=destination`,
        evidenceIds: [...new Set([...wp.map((m) => m.id), ...(split?.metricIds ?? []), ...own.map((m) => m.id)])],
      });
    }
    // Did scaling the caller change anything? With a shared waypoint it should not.
    const replicas = revisions.find((r) => r.objectKind === "Deployment" && /replicas/.test(r.field) && normaliseServiceId(r.objectName) === caller);
    const phases = metrics
      .filter((m) => m.name === "http_requests_errors_total" && m.labels.reporter === "gateway-edge" && m.labels.phase)
      .sort((a, b) => a.windowStartMs - b.windowStartMs);
    let scaleTxt = "";
    if (replicas && phases.length >= 2) {
      const rate = (m: MetricSample) => m.value / Math.max(1, (m.windowEndMs - m.windowStartMs) / 1000);
      const before = rate(phases[0]);
      const after = rate(phases[phases.length - 1]);
      scaleTxt = ` ${caller} was scaled ${replicas.previousValue} → ${replicas.currentValue} replicas (${replicas.id}) and the edge error rate went ${before.toFixed(1)}/s → ${after.toFixed(1)}/s (${phases.map((m) => m.id).join(", ")}): more callers did not add capacity.`;
      discriminators.push({
        name: `Effect of scaling ${caller ?? "the caller"}`,
        observed: `${replicas.previousValue} → ${replicas.currentValue} replicas; edge 503/s ${before.toFixed(1)} → ${after.toFixed(1)}`,
        implies: `the limit is not per caller pod: it sits at the shared waypoint (errata #7). In sidecar mode doubling ${caller} would have doubled the aggregate pool`,
        evidenceIds: [replicas.id, ...phases.map((m) => m.id)].filter((id) => metrics.some((m) => m.id === id)),
      });
    }
    if (poolish) {
      notes.push(`Ambient mode: the ${bindingLimit?.field ?? "connection-pool"} limit is enforced once at ${dataPlane.enforcedAt}, shared by every caller pod, not in each ${caller ?? "caller"} sidecar.${scaleTxt} Scaling ${caller ?? "the caller"} is not a remediation.`);
    }
  } else if (dataPlane?.mode === "sidecar" && poolish && caller) {
    notes.push(`Sidecar mode: the limit is enforced per ${caller} pod by its own sidecar, so the aggregate cap scales with ${caller}'s replica count (errata #7).`);
  }

  if (ejection) {
    labels.push(ejection.scope === "full" ? "full ejection" : "partial ejection");
    const cap = ejection.maxEjectionPercent;
    const capTxt = cap !== null ? `maxEjectionPercent ${cap}%` : "maxEjectionPercent unknown";
    if (ejection.scope === "full") {
      discriminators.push({
        name: "Ejection scope (ejected hosts vs maxEjectionPercent)",
        observed: `${ejection.ejected} of ${ejection.hosts} ${up} hosts ejected (${ejection.percent}%), ${capTxt}; ${Math.round(ejection.uhShare * 100)}% of failing attempts carry UH`,
        implies: `full ejection: no healthy host is left, so every call fails fast with UH. Only a maxEjectionPercent of 100% lets outlier detection eject every host; a lower cap would have kept ${up} serving`,
        evidenceIds: ejection.evidenceIds,
      });
      notes.push(`Full ejection: ${ejection.ejected}/${ejection.hosts} hosts out of rotation; UH is the mesh refusing for lack of healthy hosts, not ${up} answering.`);
    } else {
      const healthy = ejection.hosts - ejection.ejected;
      discriminators.push({
        name: "Ejection scope (ejected hosts vs maxEjectionPercent)",
        observed: `${ejection.ejected} of ${ejection.hosts} ${up} hosts ejected (${ejection.percent}%), ${capTxt}${ejection.overflow ? `, ${n0(ejection.overflow)} ejection(s) refused by the cap` : ""}; ${Math.round(ejection.uhShare * 100)}% of failing attempts carry UH`,
        implies: `partial ejection: ${healthy} healthy host(s) still serve, so UH ${ejection.uhShare > 0 ? "covers only a fraction of the failures" : "does not occur"}. Outlier detection is containing a host fault, not causing the failures${ejection.failingHosts.length ? `; the failing hosts answer 503 themselves (${ejection.failingHosts.join(", ")})` : ""}`,
        evidenceIds: ejection.evidenceIds,
      });
      if (ejection.capReached && cap !== null) {
        const needed = ejection.failingHosts.length > ejection.ejected ? Math.ceil((ejection.failingHosts.length / ejection.hosts) * 100) : null;
        notes.push(
          `Partial ejection at the cap: ${ejection.ejected}/${ejection.hosts} = ${ejection.percent}% ejected, ${capTxt}` +
            (ejection.failingHosts.length > ejection.ejected ? `, but ${ejection.failingHosts.length} hosts are failing, so ${ejection.failingHosts.length - ejection.ejected} stay in rotation and keep answering 503` : "") +
            `. Raising maxEjectionPercent${needed ? ` to ≥ ${needed}%` : ""} would contain more of them — a mitigation to propose for approval, not the cause.`,
        );
      } else {
        notes.push(`Partial ejection: ${ejection.ejected}/${ejection.hosts} hosts ejected, ${capTxt}; the remaining hosts carry the traffic.`);
      }
    }
  }

  const ids = new Set<string>([...(dataPlane?.evidenceIds ?? []), ...(protocol?.evidenceIds ?? []), ...(bindingLimit?.evidenceIds ?? []), ...(ejection?.evidenceIds ?? [])]);
  for (const d of discriminators) for (const id of d.evidenceIds) ids.add(id);
  const known = new Set(metrics.map((m) => m.id));
  return { labels, dataPlane, protocol, breakers, bindingLimit, ejection, notes, discriminators, evidenceIds: [...ids].filter((id) => known.has(id)) };
}

/**
 * Field-level fit for a revision under the recognised variant. Returns null when the variant has nothing to add,
 * so the general mechanism rules decide. Only DestinationRule connectionPool / outlierDetection fields on the failing
 * upstream, and application changes to that upstream in ambient mode, are judged here.
 */
export function variantFit(
  rev: ConfigRevision,
  mode: FailureMode,
  upstream: string | null,
  onUpstream: boolean,
  v: MechanismVariant | null | undefined,
): { fit: MechanismFit; reason: string } | null {
  if (!v) return null;
  const f = lastSeg(rev.field);
  const prev = Number(rev.previousValue);
  const cur = Number(rev.currentValue);
  const numeric = Number.isFinite(prev) && Number.isFinite(cur);
  const up = upstream ?? "the upstream";
  const where = v.dataPlane?.mode === "ambient" ? ` It is enforced at ${v.dataPlane.enforcedAt}, shared by every caller pod.` : "";

  // Ambient: an application change to the upstream cannot produce a waypoint-generated UO.
  if (v.dataPlane?.mode === "ambient" && onUpstream && rev.objectKind === "Deployment" && /image|env|resources/i.test(rev.field) && (mode === "pool_overflow" || mode === "retries_exhausted")) {
    const d = v.discriminators.find((x) => /ambient/.test(x.name));
    return {
      fit: "none",
      reason: `an application change to ${up} would make ${up}'s pods answer 503 (reporter=destination); ${d ? d.observed : "the 503s carry UO from the waypoint"}, so ${v.dataPlane.enforcedAt} refused them before any ${up} pod — the new build is not involved`,
    };
  }
  if (rev.objectKind === "Deployment" && /replicas/.test(rev.field) && v.dataPlane?.mode === "ambient" && (mode === "pool_overflow" || mode === "retries_exhausted")) {
    return { fit: "none", reason: `scaling ${rev.objectName} ${rev.previousValue} → ${rev.currentValue} adds callers, not capacity: the limit sits at ${v.dataPlane.enforcedAt}` };
  }

  if (rev.objectKind !== "DestinationRule" || !onUpstream) return null;

  if ((mode === "pool_overflow" || mode === "retries_exhausted") && /connectionPool/.test(rev.field) && v.bindingLimit) {
    const b = v.bindingLimit;
    if (f === b.field) {
      if (numeric && cur >= prev) return { fit: "none", reason: `${rev.field} was raised ${rev.previousValue} → ${rev.currentValue}; a higher limit cannot cause this overflow` };
      return {
        fit: "direct",
        reason: `${rev.field} sets ${b.envoyThreshold}, the breaker that refused the requests (${b.observed}); ${rev.previousValue} → ${rev.currentValue} is the binding change.${where}`,
      };
    }
    const why =
      v.protocol?.value === "HTTP/2" && (f === "http1MaxPendingRequests" || f === "maxConnections")
        ? `under HTTP/2 requests multiplex on few connections, so ${f} did not bind: ${b.observed}`
        : `its breaker did not open (${b.observed})`;
    return { fit: "none", reason: `${rev.field} ${rev.previousValue} → ${rev.currentValue} is on the same DestinationRule, but ${why}. The binding field is ${b.fieldPath}` };
  }

  const e = v.ejection;
  if (/outlierDetection/.test(rev.field) && e) {
    if (e.scope === "partial") {
      return {
        fit: "none",
        reason: `partial ejection (${e.ejected}/${e.hosts} hosts = ${e.percent}%): healthy hosts keep serving, so outlier detection is containing a host fault, not causing the failures; ${rev.field} ${rev.previousValue} → ${rev.currentValue} does not explain them`,
      };
    }
    if (mode === "host_ejection") {
      if (f === "maxEjectionPercent") {
        if (numeric && cur >= e.percent && prev < e.percent) {
          const keep = Math.max(1, Math.floor((prev / 100) * e.hosts));
          return {
            fit: "direct",
            reason: `UH needs every host ejected: ${e.ejected}/${e.hosts} = ${e.percent}% is only possible because maxEjectionPercent went ${rev.previousValue} → ${rev.currentValue}; at ${rev.previousValue}% at most ${keep} of ${e.hosts} hosts could be out and the rest would still serve`,
          };
        }
        return { fit: "none", reason: `maxEjectionPercent ${rev.previousValue} → ${rev.currentValue} does not change whether ${e.percent}% of hosts can be ejected` };
      }
      // Without a change to the cap, the trigger change is judged by the general rules.
      if (!e.capRaisedBy) return null;
      return {
        fit: "possible",
        reason: `${rev.field} ${rev.previousValue} → ${rev.currentValue} changes how fast or how long hosts are ejected, not how many may be out at once; by itself it cannot take all ${e.hosts} hosts out — the raised cap (${e.capRaisedBy}) is what allows full ejection`,
      };
    }
  }
  return null;
}
