// Evidence bundle and ruled-out alternatives. Every reference points at a record that exists in the inputs;
// an orphan CLIENT span (a failed call with no SERVER span from the callee) is evidence in its own right.

import type { LogLine, MetricSample, RequestObservation, TraceSpan } from "../types";
import type { PlatformFacts } from "./facts";
import type { FailureMode, ModeClassification } from "./modes";
import { normaliseServiceId } from "./identity";

export interface EvidenceRef {
  kind: "metric" | "log" | "span";
  id: string;
  why: string;
}

export interface EvidenceBundle {
  metrics: EvidenceRef[];
  logs: EvidenceRef[];
  spans: EvidenceRef[];
  orphanClientSpans: string[];
}

export interface RuledOut {
  alternative: string;
  reason: string;
}

const MODE_METRICS: Record<FailureMode, string[]> = {
  pool_overflow: ["upstream_rq_pending_overflow", "upstream_cx_overflow", "upstream_cx_active"],
  host_ejection: ["outlier_detection_ejections_active"],
  deadline_exceeded: ["upstream_rq_timeout"],
  retries_exhausted: ["upstream_rq_retry", "upstream_rq_total"],
  connect_failure: ["kube_pod_status_ready", "kube_pod_container_status_restarts_total", "kube_deployment_status_replicas_ready", "outlier_detection_ejections_active"],
  connection_termination: ["upstream_cx_destroy_remote"],
  rate_limited: ["envoy_http_local_rate_limited"],
  upstream_error: ["upstream_rq_retry", "upstream_rq_total"],
  application_error: ["rollout_canary_weight_percent"],
  unclassified: [],
};

const MODE_LOG_PATTERNS: Record<FailureMode, RegExp> = {
  pool_overflow: /\bUO\b|overflow/i,
  host_ejection: /\bUH\b|no_healthy_upstream|ejected/i,
  deadline_exceeded: /\bUT\b|deadline|timed? ?out/i,
  retries_exhausted: /\bURX\b|retr(y|ies)/i,
  connect_failure: /\bUF\b|CrashLoopBackOff|OOMKilled|connect(ion)? (error|failure|refused)/i,
  connection_termination: /\bUC\b|connection termination/i,
  rate_limited: /\bRL\b|local_rate_limited|x-envoy-ratelimited/i,
  upstream_error: /error|timeout|timed out|rejected|not available|exhausted|queue full/i,
  application_error: /panic|exception|error/i,
  unclassified: /error/i,
};

export function orphanClientSpans(spans: TraceSpan[]): TraceSpan[] {
  return spans.filter((c) => {
    if (c.spanKind !== "CLIENT" || (c.statusCode ?? 0) < 500) return false;
    const callee = normaliseServiceId(String(c.attributes["peer.service"] ?? c.attributes["upstream_cluster"] ?? ""));
    if (!callee) return false;
    return !spans.some((s) => s.spanKind === "SERVER" && s.traceId === c.traceId && s.service === callee && s.parentSpanId === c.spanId);
  });
}

export function buildEvidence(args: {
  mode: FailureMode;
  caller: string | null;
  upstream: string | null;
  canary: boolean;
  pod: string | null;
  metrics: MetricSample[];
  logs: LogLine[];
  spans: TraceSpan[];
}): EvidenceBundle {
  const { mode, caller, upstream, metrics, logs, spans } = args;
  const out: EvidenceBundle = { metrics: [], logs: [], spans: [], orphanClientSpans: [] };

  const signalNames = MODE_METRICS[mode];
  for (const m of metrics) {
    const signal = signalNames.includes(m.name);
    const podMatch = !args.pod || !m.labels.pod || m.labels.pod === args.pod;
    if (signal && podMatch && (m.value > 0 || mode === "pool_overflow" || mode === "connect_failure")) {
      out.metrics.push({ kind: "metric", id: m.id, why: `${m.name} = ${m.value.toLocaleString("en-US")} (${FAILURE_SIGNAL_HINT[mode]})` });
    } else if (m.name === "http_requests_errors_total" && m.value > 0) {
      const scoped =
        (mode === "rate_limited" && m.labels.status === "429") ||
        (mode === "application_error" && args.canary && m.labels.rollout === "canary") ||
        // Not a canary: the failing service's own counter of its own 5xx answers is the metric behind an
        // application error (its handler failed; no upstream was involved).
        (mode === "application_error" && !args.canary && !!caller && m.labels.reporter === caller && /^5/.test(m.labels.status ?? "")) ||
        (mode === "upstream_error" && m.labels.reporter === upstream) ||
        (!["rate_limited", "application_error", "upstream_error"].includes(mode) && m.labels.reporter === "gateway-edge");
      if (scoped) out.metrics.push({ kind: "metric", id: m.id, why: `${m.labels.reporter} reports ${m.value.toLocaleString("en-US")} × ${m.labels.status}${m.labels.response_flags && m.labels.response_flags !== "-" ? " " + m.labels.response_flags : ""}` });
    }
  }

  const orphans = orphanClientSpans(spans);
  out.orphanClientSpans = orphans.map((s) => s.id);
  const failingTraces = new Set<string>();
  for (const s of spans) {
    const status = s.statusCode ?? 0;
    if (status < 500 && status !== 429) continue;
    failingTraces.add(s.traceId);
    const orphan = orphans.includes(s);
    const flags = s.attributes["envoy.response_flags"];
    out.spans.push({
      kind: "span",
      id: s.id,
      why: orphan
        ? `${s.service} CLIENT → ${s.attributes["peer.service"]} returned ${status}${flags ? " " + flags : ""}, and no ${s.attributes["peer.service"]} SERVER span exists: the call never reached it`
        : `${s.service} ${s.spanKind} span ${status}${flags && flags !== "-" ? " " + flags : ""}`,
    });
  }

  const pattern = MODE_LOG_PATTERNS[mode];
  for (const l of logs) {
    const onTrace = l.traceId !== undefined && failingTraces.has(l.traceId);
    const relevantService = !caller || l.service === caller || l.service === upstream || l.service === "kubelet" || l.service === "gateway-edge";
    const podHit = args.pod !== null && l.message.includes(args.pod);
    if (podHit || (pattern.test(l.message) && (onTrace || relevantService))) {
      out.logs.push({ kind: "log", id: l.id, why: `${l.service}: ${l.message.length > 140 ? l.message.slice(0, 137) + "…" : l.message}` });
    }
  }
  return out;
}

const FAILURE_SIGNAL_HINT: Record<FailureMode, string> = {
  pool_overflow: "pool/pending limit reached",
  host_ejection: "hosts ejected",
  deadline_exceeded: "deadline hit",
  retries_exhausted: "retry attempts",
  connect_failure: "pod / connection health",
  connection_termination: "connections reset",
  rate_limited: "requests shed by limiter",
  upstream_error: "attempts incl. retries",
  application_error: "canary traffic share",
  unclassified: "",
};

export function ruleOutAlternatives(args: {
  primary: FailureMode;
  classification: ModeClassification;
  rows: RequestObservation[];
  caller: string | null;
  upstream: string | null;
  facts: PlatformFacts;
  metrics: MetricSample[];
  calleeErrors: Set<string>;
  /** Orphan CLIENT span ids (only quoted when readiness facts are absent). */
  orphanSpanIds?: string[];
}): RuledOut[] {
  const { primary, classification, rows, caller, upstream, facts, metrics } = args;
  const out: RuledOut[] = [];
  const failing = classification.failingAttempts;
  const has = (m: FailureMode) => classification.modes.some((x) => x.mode === m && x.attempts > 0);

  if (upstream && primary !== "host_ejection" && primary !== "upstream_error") {
    const w = facts.workloads[upstream];
    const ejections = metrics.filter((m) => m.name === "outlier_detection_ejections_active" && normaliseServiceId(m.labels.cluster) === upstream);
    const ejected = ejections.reduce((s, m) => s + m.value, 0);
    // No readiness facts (the Appendix A fixture has no context block): read kube-state-metrics instead.
    const ready = w ? null : metrics.find((m) => m.name === "kube_deployment_status_replicas_ready" && normaliseServiceId(m.labels.deployment) === upstream);
    const desired = ready ? Number(ready.labels.desired) : NaN;
    if (w && w.ready === w.desired && ejected === 0) {
      out.push({ alternative: `${upstream} is down`, reason: `${w.ready}/${w.desired} replicas ready, ${w.restarts} restarts, ${ejections.length ? "0 hosts ejected" : "no ejections recorded"}` });
    } else if (ready && Number.isFinite(desired) && ready.value === desired && ejected === 0) {
      out.push({ alternative: `${upstream} is down`, reason: `${ready.value}/${desired} replicas ready (${ready.id}), ${ejections.length ? `0 hosts ejected (${ejections.map((m) => m.id).join(", ")})` : "no ejections recorded"}` });
    } else if (!w) {
      out.push({ alternative: `${upstream} is down`, reason: `cannot rule out: no readiness data for ${upstream}` });
    }
  }
  if (caller && primary !== "application_error") {
    const w = facts.workloads[caller];
    if (w && w.notReady.length === 0 && w.ready === w.desired) {
      out.push({ alternative: `${caller} itself is broken`, reason: `${w.ready}/${w.desired} pods ready, ${w.restarts} restarts; restarting or scaling it would not change a limit set elsewhere` });
    } else if (!w && upstream && (primary === "pool_overflow" || primary === "host_ejection")) {
      // No readiness facts: the mechanism itself exonerates the caller — its own sidecar refused the calls by a configured limit.
      const orphans = args.orphanSpanIds ?? [];
      out.push({
        alternative: `${caller} itself is broken`,
        reason: `no readiness data for ${caller}, but its failing calls to ${upstream} were refused in its own sidecar by a configured limit (${primary === "pool_overflow" ? "UO" : "UH"})${orphans.length ? `; ${orphans.join(", ")} shows the call never reached ${upstream}` : ""}; restarting or scaling ${caller} would not change a limit set elsewhere`,
      });
    }
  }
  if (primary !== "deadline_exceeded" && !has("deadline_exceeded")) {
    out.push({ alternative: "Requests timing out", reason: `no 504 / UT among ${failing.toLocaleString("en-US")} failing attempts` });
  }
  if (primary !== "rate_limited" && !has("rate_limited")) {
    out.push({ alternative: "Mesh rate limiting", reason: "no 429 / RL responses in the window" });
  }
  if (primary !== "upstream_error" && upstream && !args.calleeErrors.has(upstream)) {
    out.push({ alternative: `${upstream} returning genuine errors`, reason: `no ${upstream} SERVER span or counter reports a 5xx` });
  }
  if (primary !== "application_error" && !rows.some((r) => r.isCanary && r.outcome === "error")) {
    out.push({ alternative: "A failing canary", reason: "no failing requests on a canary route" });
  }
  return out;
}
