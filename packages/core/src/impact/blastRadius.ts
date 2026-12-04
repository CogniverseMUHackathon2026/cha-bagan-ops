// R3: who is actually affected. User-visible impact (exclusions applied, retries collapsed) is kept apart
// from internal attempts, retry amplification is computed from observed counters, and the affected set
// never widens to services that merely share a team, a namespace or a dependency in the other direction.

import type { SloPolicy } from "../config";
import type { MetricSample, RequestObservation, ServiceInfo } from "../types";
import { classify, countOutcomes, type Counts } from "../slo/sli";
import { resolveRules } from "../slo/exclusions";
import type { PlatformFacts } from "../attribution/facts";
import type { AttributionResult } from "../attribution/attribute";
import { normaliseServiceId } from "../attribution/identity";

export interface AffectedService {
  service: string;
  owner: string;
  role: "symptom" | "constrained" | "cause" | "subset";
  reason: string;
}

export interface RouteImpact {
  route: string;
  requests: number;
  failed: number;
  errorRate: number;
}

export interface PodImpact {
  pod: string;
  attempts: number;
  failed: number;
  errorRate: number;
  notReady?: string;
}

export interface Amplification {
  userRequests: number;
  attempts: number;
  retryAttempts: number;
  failedUserRequests: number;
  failedAttempts: number;
  /** Attempts per failed user request (errata #4: 3 in scenario D). */
  attemptsPerFailedRequest: number | null;
  /** Load amplification = total attempts ÷ (total − retries) (errata #4: ≈1.08× in scenario D). */
  loadAmplification: number;
  /** The same ratio from upstream_rq_total and upstream_rq_retry, when those counters exist. */
  fromMetrics: { upstreamRqTotal: number; upstreamRqRetry: number; loadAmplification: number; seriesIds: string[] } | null;
}

export type Subset =
  | { kind: "canary"; name: string; requests: number; failed: number; errorRate: number; reason: string }
  | { kind: "pod"; name: string; service: string; reason: string }
  | { kind: "rate_limited"; name: string; shed: number; shedRate: number; reason: string }
  | { kind: "route"; name: string; reason: string };

export interface BlastRadius {
  userVisible: Counts;
  internal: Counts;
  amplification: Amplification;
  affectedServices: AffectedService[];
  /** Services considered but kept out of the blast radius, with the reason. */
  excludedServices: { service: string; reason: string }[];
  routes: RouteImpact[];
  pods: PodImpact[];
  canary: { requests: number; failed: number; errorRate: number } | null;
  shed: { requests: number; shedRate: number } | null;
  subset: Subset | null;
}

export interface BlastRadiusInput {
  requests: RequestObservation[];
  metrics: MetricSample[];
  services: ServiceInfo[];
  dependencies: Record<string, string[]>;
  policy: SloPolicy;
  facts: PlatformFacts;
  attribution?: AttributionResult | null;
}

const rate = (bad: number, total: number) => (total > 0 ? bad / total : 0);

export function measureBlastRadius(input: BlastRadiusInput): BlastRadius {
  const services = new Map(input.services.map((s) => [s.id, s]));
  const ctx = { services };
  const rules = resolveRules(input.policy.exclusions);
  const kept = classify(input.requests, rules, ctx).kept;
  const userVisible = countOutcomes(kept);

  // Internal: every attempt that reached the application (shed requests never did).
  const reached = input.requests.filter((r) => !r.meshRejected);
  const internal = countOutcomes(reached);

  // Amplification from rows.
  const retryAttempts = reached.filter((r) => r.attemptNumber > 1).length;
  const failedUserKeys = new Set(kept.filter((k) => k.outcome === "error").map((k) => k.key));
  const failedAttemptsOfFailedRequests = reached.filter((r) => r.outcome === "error" && failedUserKeys.has(r.requestId ?? r.id)).length;
  const fromRowsLoad = reached.length - retryAttempts > 0 ? reached.length / (reached.length - retryAttempts) : 1;

  // Amplification from counters.
  const rqTotal = input.metrics.filter((m) => m.name === "upstream_rq_total");
  const rqRetry = input.metrics.filter((m) => m.name === "upstream_rq_retry");
  let fromMetrics: Amplification["fromMetrics"] = null;
  if (rqTotal.length && rqRetry.length) {
    const clusters = new Set(rqRetry.map((m) => m.labels.cluster));
    const total = rqTotal.filter((m) => clusters.has(m.labels.cluster)).reduce((s, m) => s + m.value, 0);
    const retry = rqRetry.reduce((s, m) => s + m.value, 0);
    fromMetrics = {
      upstreamRqTotal: total,
      upstreamRqRetry: retry,
      loadAmplification: total - retry > 0 ? total / (total - retry) : 1,
      seriesIds: [...rqTotal, ...rqRetry].filter((m) => clusters.has(m.labels.cluster)).map((m) => m.id),
    };
  }

  const amplification: Amplification = {
    userRequests: userVisible.total,
    attempts: reached.length,
    retryAttempts,
    failedUserRequests: userVisible.bad,
    failedAttempts: internal.bad,
    attemptsPerFailedRequest: userVisible.bad > 0 ? failedAttemptsOfFailedRequests / userVisible.bad : null,
    loadAmplification: fromRowsLoad,
    fromMetrics,
  };

  // Per route (user-visible) and per pod (attempts).
  const routeMap = new Map<string, { requests: number; failed: number }>();
  for (const k of kept) {
    const r = routeMap.get(k.route) ?? { requests: 0, failed: 0 };
    r.requests++;
    if (k.outcome === "error") r.failed++;
    routeMap.set(k.route, r);
  }
  const routes = [...routeMap.entries()]
    .map(([route, v]) => ({ route, ...v, errorRate: rate(v.failed, v.requests) }))
    .sort((a, b) => b.failed - a.failed || b.requests - a.requests);

  const notReady = new Map<string, string>();
  for (const w of Object.values(input.facts.workloads)) for (const p of w.notReady) notReady.set(p.name, p.reason);
  const podMap = new Map<string, { attempts: number; failed: number }>();
  for (const r of reached) {
    if (!r.pod || r.isCanary) continue;
    const p = podMap.get(r.pod) ?? { attempts: 0, failed: 0 };
    p.attempts++;
    if (r.outcome === "error") p.failed++;
    podMap.set(r.pod, p);
  }
  const pods = [...podMap.entries()]
    .map(([pod, v]) => ({ pod, ...v, errorRate: rate(v.failed, v.attempts), notReady: notReady.get(pod) }))
    .sort((a, b) => b.failed - a.failed);

  // Canary health and shed rate are reported separately: they are real user outcomes (errata #9).
  const canaryRows = input.requests.filter((r) => r.isCanary);
  const canary = canaryRows.length
    ? (() => {
        const c = countOutcomes(canaryRows);
        return { requests: c.total, failed: c.bad, errorRate: c.errorRate };
      })()
    : null;
  const shedN = input.requests.filter((r) => r.meshRejected).length;
  const shed = shedN ? { requests: shedN, shedRate: rate(shedN, input.requests.length) } : null;

  // Affected services, from the attributed mechanism; never widened beyond the call path.
  const attribution = input.attribution ?? null;
  const mech = attribution?.mechanism ?? null;
  const affected: AffectedService[] = [];
  const excluded: { service: string; reason: string }[] = [];
  const owner = (id: string) => services.get(id)?.owner ?? "unknown";
  const caller = mech?.caller ?? null;
  if (caller && (userVisible.bad > 0 || internal.bad > 0)) {
    affected.push({
      service: caller,
      owner: owner(caller),
      role: mech?.segment === "pod" ? "subset" : "symptom",
      reason:
        mech?.segment === "pod"
          ? `only pod ${mech.pod} fails; ${caller} as a service is not the cause`
          : mech?.segment === "canary"
            ? `the failures are on ${caller}'s canary subset`
            : `returns the errors users see; it is the victim, not the cause`,
    });
  }
  const upstream = attribution?.externalUpstream ?? mech?.upstream ?? null;
  if (caller && upstream) {
    const onPath = (input.dependencies[caller] ?? []).includes(upstream);
    if (onPath) {
      affected.push({
        service: upstream,
        owner: owner(upstream),
        role: attribution?.kind === "external" ? "cause" : "constrained",
        reason:
          attribution?.kind === "external"
            ? `returns genuine errors to ${caller}`
            : `healthy, but ${caller} is allowed fewer connections to it than it needs (${mech?.mode.replace(/_/g, " ")})`,
      });
    } else {
      excluded.push({ service: upstream, reason: `${caller} does not call ${upstream} in the dependency graph; not widened` });
    }
  }
  // Same-team or same-name neighbours are explicitly not affected.
  for (const s of input.services) {
    if (affected.some((a) => a.service === s.id) || s.id === "gateway-edge") continue;
    if (upstream && normaliseServiceId(s.id) !== upstream && s.id.replace(/-(service|cache)$/, "") === upstream.replace(/-(service|cache)$/, "")) {
      excluded.push({ service: s.id, reason: `near-identical name to ${upstream} but a separate deployment and owner; no evidence it is involved` });
    }
  }
  if (caller) {
    const callers = Object.entries(input.dependencies).filter(([, deps]) => deps.includes(caller)).map(([c]) => c);
    for (const c of callers) if (c !== "gateway-edge") excluded.push({ service: c, reason: `calls ${caller} (dependency in the other direction); no observed impact` });
  }

  // Subset: degradation confined to part of the system.
  let subset: Subset | null = null;
  const userFine = userVisible.errorRate <= 1 - input.policy.objective;
  if (mech?.segment === "pod" && mech.pod) {
    const p = pods.find((x) => x.pod === mech.pod);
    subset = {
      kind: "pod",
      name: mech.pod,
      service: caller ?? "unknown",
      reason: `${mech.pod} is ${notReady.get(mech.pod) ?? "not ready"}; ${p ? `${p.failed} of its ${p.attempts} attempts failed` : input.attribution?.podInference?.pod === mech.pod ? "the request rows carry no pod, so it is identified from failing spans and logs" : "it served no traffic"} while the other replicas carry the load`,
    };
  } else if (canary && canary.failed > 0 && (mech?.segment === "canary" || userFine)) {
    const c = input.facts.activeCanaries[0];
    subset = {
      kind: "canary",
      name: c ? `${c.rollout}/${c.subset}${c.version ? ` (${c.version})` : ""}` : "canary route",
      requests: canary.requests,
      failed: canary.failed,
      errorRate: canary.errorRate,
      reason: `canary fails ${(canary.errorRate * 100).toFixed(1)}% of its ${canary.requests.toLocaleString("en-US")} requests; stable traffic is inside the objective`,
    };
  } else if (shed && userFine) {
    subset = {
      kind: "rate_limited",
      name: "edge local rate limiter",
      shed: shed.requests,
      shedRate: shed.shedRate,
      reason: `${(shed.shedRate * 100).toFixed(1)}% of requests (${shed.requests.toLocaleString("en-US")}) were shed with 429 before reaching the app; application traffic is healthy`,
    };
  }

  return {
    userVisible,
    internal,
    amplification,
    affectedServices: affected,
    excludedServices: excluded,
    routes,
    pods,
    canary,
    shed,
    subset,
  };
}

