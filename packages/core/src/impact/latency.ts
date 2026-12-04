// Scenario N (gray failure): some pods slow, readiness probes green, only p99 on some routes. The threshold
// latency SLI fires while availability does not, and the blast radius is limited to the routes (and pods)
// that are actually slow — never widened to routes whose latency is fine.

import type { BurnTier, SloPolicy } from "../config";
import type { LogLine, MetricSample, RequestObservation, ServiceInfo, TraceSpan } from "../types";
import { evaluateSlo, type SloEvaluation } from "../slo/evaluate";
import { evaluateLatencySlo } from "../slo/advanced/snapshots";
import { classify } from "../slo/sli";
import { resolveRules } from "../slo/exclusions";

export interface RouteLatency {
  route: string;
  requests: number;
  slow: number;
  slowRate: number;
  /** Latency burn for this route alone (slow share ÷ allowed share). */
  burn: number;
  p99Ms: number;
  p99Source: "metric" | "rows";
  affected: boolean;
  evidenceIds: string[];
}

export interface SlowPod {
  pod: string;
  service: string | null;
  signals: string[];
  /** Readiness reports the pod healthy while it is slow (the "gray" part). */
  probesGreen: boolean;
  evidenceIds: string[];
}

export interface GrayFailureAssessment {
  thresholdMs: number;
  latency: SloEvaluation;
  availability: SloEvaluation;
  latencyFires: boolean;
  availabilityFires: boolean;
  routes: RouteLatency[];
  affectedRoutes: string[];
  unaffectedRoutes: string[];
  slowPods: SlowPod[];
  classification: "gray_failure" | "latency_and_availability" | "availability_only" | "none";
  explanation: string[];
}

export interface GrayFailureInput {
  requests: RequestObservation[];
  metrics: MetricSample[];
  logs: LogLine[];
  spans: TraceSpan[];
  services: ServiceInfo[];
  policy: SloPolicy;
  ladder: BurnTier[];
  nowMs: number;
  dataStartMs: number;
  /** From the latency SLO configuration (platform facts / R8 config). */
  thresholdMs: number;
  objective: number;
}

const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[Math.max(0, i)];
}

function serviceOfPod(pod: string, services: ServiceInfo[]): string | null {
  const match = services.filter((s) => pod.startsWith(`${s.id}-`)).sort((a, b) => b.id.length - a.id.length)[0];
  return match?.id ?? null;
}

export function assessGrayFailure(input: GrayFailureInput): GrayFailureAssessment {
  const allowed = 1 - input.objective;
  const latency = evaluateLatencySlo({
    rows: input.requests,
    services: input.services,
    policy: input.policy,
    ladder: input.ladder,
    nowMs: input.nowMs,
    dataStartMs: input.dataStartMs,
    thresholdMs: input.thresholdMs,
    objective: input.objective,
  });
  const availability = evaluateSlo({ rows: input.requests, services: input.services, policy: input.policy, ladder: input.ladder, nowMs: input.nowMs, dataStartMs: input.dataStartMs });

  // Per-route latency on user-visible requests (same exclusions as R1).
  const ctx = { services: new Map(input.services.map((s) => [s.id, s])) };
  const kept = classify(input.requests, resolveRules(input.policy.exclusions), ctx).kept;
  const latencyByKey = new Map(input.requests.map((r) => [r.requestId ?? r.id, r.latencyMs]));
  const byRoute = new Map<string, number[]>();
  for (const k of kept) {
    const list = byRoute.get(k.route) ?? [];
    list.push(latencyByKey.get(k.key) ?? 0);
    byRoute.set(k.route, list);
  }
  const routes: RouteLatency[] = [...byRoute.entries()]
    .map(([route, lats]) => {
      const sorted = [...lats].sort((a, b) => a - b);
      const slow = lats.filter((l) => l > input.thresholdMs).length;
      const slowRate = lats.length ? slow / lats.length : 0;
      const metric = input.metrics.find((m) => /p99/.test(m.name) && m.labels.route === route);
      return {
        route,
        requests: lats.length,
        slow,
        slowRate,
        burn: slowRate / allowed,
        p99Ms: metric ? metric.value : percentile(sorted, 0.99),
        p99Source: metric ? ("metric" as const) : ("rows" as const),
        affected: slowRate > allowed,
        evidenceIds: metric ? [metric.id] : [],
      };
    })
    .sort((a, b) => b.slowRate - a.slowRate);

  // Slow pods: slow signals keyed by pod, with readiness for the "probes green" judgement.
  const pods = new Map<string, SlowPod>();
  const podEntry = (pod: string) => {
    let p = pods.get(pod);
    if (!p) {
      p = { pod, service: serviceOfPod(pod, input.services), signals: [], probesGreen: false, evidenceIds: [] };
      pods.set(pod, p);
    }
    return p;
  };
  for (const m of input.metrics) {
    const pod = m.labels.pod;
    if (!pod) continue;
    const seconds = /_seconds/.test(m.name);
    const asMs = seconds ? m.value * 1000 : m.value;
    if (/gc_pause|latency|duration/.test(m.name) && asMs > input.thresholdMs) {
      const p = podEntry(pod);
      p.signals.push(`${m.name} = ${m.value}${seconds ? " s" : " ms"} (> ${input.thresholdMs} ms)`);
      p.evidenceIds.push(m.id);
    }
  }
  for (const s of input.spans) {
    const pod = String(s.attributes["k8s.pod.name"] ?? s.attributes["net.peer.name"] ?? "");
    const d = Number(s.attributes["duration_ms"] ?? 0);
    if (pod && d > input.thresholdMs) {
      const p = podEntry(pod);
      p.signals.push(`${s.service} ${s.spanKind} span ${d} ms`);
      p.evidenceIds.push(s.id);
    }
  }
  for (const l of input.logs) {
    for (const pod of pods.keys()) {
      if (l.message.includes(pod) && /gc|pause|slow|latency/i.test(l.message)) {
        const p = pods.get(pod)!;
        p.signals.push(`log: ${l.message.length > 90 ? l.message.slice(0, 87) + "…" : l.message}`);
        p.evidenceIds.push(l.id);
      }
    }
  }
  for (const p of pods.values()) {
    const ready = input.metrics.filter((m) => m.name === "kube_pod_status_ready" && m.labels.pod === p.pod);
    p.probesGreen = ready.length > 0 && ready.every((m) => m.value >= 1);
    if (p.probesGreen) p.evidenceIds.push(...ready.map((m) => m.id));
    p.evidenceIds = [...new Set(p.evidenceIds)];
  }
  const slowPods = [...pods.values()].filter((p) => p.signals.length > 0);

  const latencyFires = latency.firing !== null;
  const availabilityFires = availability.firing !== null;
  const affectedRoutes = routes.filter((r) => r.affected).map((r) => r.route);
  const unaffectedRoutes = routes.filter((r) => !r.affected).map((r) => r.route);
  const classification: GrayFailureAssessment["classification"] = latencyFires
    ? availabilityFires
      ? "latency_and_availability"
      : "gray_failure"
    : availabilityFires
      ? "availability_only"
      : "none";
  const explanation: string[] = [
    `Latency SLI (≤ ${input.thresholdMs} ms, objective ${pct(input.objective, 2)}): ${pct(latency.measured.errorRate, 2)} of user requests slow → ${latency.firing ? `tier ${latency.firing.tier} fires (${latency.firing.explanation})` : "no tier fires"}.`,
    `Availability SLI (objective ${pct(input.policy.objective, 2)}): ${pct(availability.measured.errorRate, 3)} failed → ${availability.firing ? `tier ${availability.firing.tier} fires` : "no tier fires"}.`,
    `Blast radius limited to ${affectedRoutes.join(", ") || "no route"} (${routes
      .filter((r) => r.affected)
      .map((r) => `${r.route}: ${pct(r.slowRate)} slow, p99 ${Math.round(r.p99Ms)} ms`)
      .join("; ")}); unaffected: ${unaffectedRoutes.map((r) => `${r} (p99 ${Math.round(routes.find((x) => x.route === r)!.p99Ms)} ms)`).join(", ") || "none"}.`,
  ];
  if (slowPods.length) {
    explanation.push(
      `Slow pods: ${slowPods.map((p) => `${p.pod}${p.service ? ` (${p.service})` : ""}${p.probesGreen ? ", readiness green" : ""}`).join("; ")} — ${slowPods.every((p) => p.probesGreen) ? "probes pass while requests are slow: a gray failure that health checks cannot see" : "some pods are also failing readiness"}.`,
    );
  }
  return { thresholdMs: input.thresholdMs, latency, availability, latencyFires, availabilityFires, routes, affectedRoutes, unaffectedRoutes, slowPods, classification, explanation };
}
