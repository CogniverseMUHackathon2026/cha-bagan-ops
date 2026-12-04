// Failure-mode classifier (Appendix B, Part II errata #2, #7, #8). Every failing attempt is classified by
// its Envoy response flag and status; 5xx with no flag is resolved by asking whether the callee ALSO
// reported the error (genuine upstream error) or only the caller did (application error).

import type { MetricSample, RequestObservation, TraceSpan } from "../types";

export type FailureMode =
  | "pool_overflow"
  | "host_ejection"
  | "deadline_exceeded"
  | "retries_exhausted"
  | "connect_failure"
  | "connection_termination"
  | "rate_limited"
  | "upstream_error"
  | "application_error"
  | "unclassified";

export interface FailureModeInfo {
  label: string;
  /** The signal that tells this mode apart from the others that also look like a 503. */
  signal: string;
  /** True when the failure comes from a limit or policy we configured, not from the upstream breaking. */
  configuredLimit: boolean;
  /** Whether restarting the reporting service could plausibly fix it. */
  restartHelps: boolean;
}

export const FAILURE_MODES: Record<FailureMode, FailureModeInfo> = {
  pool_overflow: {
    label: "Upstream connection-pool / pending-request overflow",
    signal: "response flag UO; upstream_rq_pending_overflow counts the 503s (upstream_cx_overflow fires first and only queues)",
    configuredLimit: true,
    restartHelps: false,
  },
  host_ejection: {
    label: "No healthy upstream: hosts ejected by outlier detection",
    signal: "response flag UH; outlier_detection_ejections_active",
    configuredLimit: true,
    restartHelps: false,
  },
  deadline_exceeded: {
    label: "Deadline exceeded",
    signal: "504 with response flag UT",
    configuredLimit: true,
    restartHelps: false,
  },
  retries_exhausted: {
    label: "Retries exhausted",
    signal: "response flag URX; upstream_rq_retry",
    configuredLimit: true,
    restartHelps: false,
  },
  connect_failure: {
    label: "Upstream connection failure",
    signal: "response flag UF",
    configuredLimit: false,
    restartHelps: false,
  },
  connection_termination: {
    label: "Upstream connection terminated",
    signal: "response flag UC",
    configuredLimit: false,
    restartHelps: false,
  },
  rate_limited: {
    label: "Shed by the mesh local rate limiter",
    signal: "429 with response flag RL; envoy_http_local_rate_limited",
    configuredLimit: true,
    restartHelps: false,
  },
  upstream_error: {
    label: "Genuine upstream error",
    signal: "5xx with no response flag, reported by both the caller and the callee",
    configuredLimit: false,
    restartHelps: false,
  },
  application_error: {
    label: "Application error in the reporting service",
    signal: "5xx from the service's own handler; no failing upstream call",
    configuredLimit: false,
    restartHelps: false,
  },
  unclassified: {
    label: "Unclassified failure",
    signal: "no response flag and no corroborating callee evidence",
    configuredLimit: false,
    restartHelps: false,
  },
};

export interface ModeCount extends FailureModeInfo {
  mode: FailureMode;
  /** Failing attempts in this mode. */
  attempts: number;
  /** Failing user requests whose FINAL attempt is in this mode. */
  userVisible: number;
  canaryAttempts: number;
  statusCodes: number[];
  flags: string[];
  services: string[];
  sampleIds: string[];
}

export interface ModeClassification {
  failingAttempts: number;
  modes: ModeCount[];
  /** The mode that explains the failures (retries_exhausted defers to the mode underneath it). */
  primary: ModeCount | null;
}

function flagTokens(r: RequestObservation): string[] {
  const f = (r.responseFlags ?? "-").trim();
  return f === "-" || f === "" ? [] : f.split(/[,\s]+/).filter(Boolean);
}

function flaggedMode(r: RequestObservation): FailureMode | null {
  const flags = flagTokens(r);
  if (r.meshRejected || r.statusCode === 429 || flags.includes("RL")) return "rate_limited";
  if (flags.includes("UO")) return "pool_overflow";
  if (flags.includes("UH")) return "host_ejection";
  if (flags.includes("UT") || r.statusCode === 504) return "deadline_exceeded";
  if (flags.includes("URX")) return "retries_exhausted";
  if (flags.includes("UF")) return "connect_failure";
  if (flags.includes("UC")) return "connection_termination";
  return null;
}

/** Services that themselves reported 5xx (callee-side evidence), from SERVER spans under a CLIENT call or callee-reported counters. */
export function calleesReportingErrors(spans: TraceSpan[], metrics: MetricSample[]): Set<string> {
  const out = new Set<string>();
  const bySpan = new Map(spans.map((s) => [s.spanId, s]));
  for (const s of spans) {
    if (s.spanKind !== "SERVER" || (s.statusCode ?? 0) < 500 || !s.parentSpanId) continue;
    const parent = bySpan.get(s.parentSpanId);
    if (parent && parent.spanKind === "CLIENT" && parent.service !== s.service) out.add(s.service);
  }
  for (const m of metrics) {
    if (m.name !== "http_requests_errors_total" || m.value <= 0) continue;
    const reporter = m.labels.reporter;
    if (reporter && reporter !== "gateway-edge" && reporter === m.labels.service && /^5/.test(m.labels.status ?? "")) out.add(reporter);
  }
  return out;
}

export function classifyFailureModes(
  rows: RequestObservation[],
  spans: TraceSpan[],
  metrics: MetricSample[],
): ModeClassification {
  const lastAttempt = new Map<string, number>();
  for (const r of rows) {
    const key = r.requestId ?? r.id;
    lastAttempt.set(key, Math.max(lastAttempt.get(key) ?? 0, r.attemptNumber));
  }
  const errorCallees = calleesReportingErrors(spans, metrics);
  const counts = new Map<FailureMode, ModeCount>();
  let failing = 0;

  for (const r of rows) {
    if (r.outcome !== "error") continue;
    failing++;
    let mode = flaggedMode(r);
    if (!mode) {
      if ((r.statusCode ?? 500) >= 500) {
        // Callee corroboration: some service other than the reporter also saw the error.
        const others = [...errorCallees].filter((s) => s !== r.service);
        mode = others.length > 0 ? "upstream_error" : "application_error";
      } else mode = "unclassified";
    }
    let c = counts.get(mode);
    if (!c) {
      c = { mode, ...FAILURE_MODES[mode], attempts: 0, userVisible: 0, canaryAttempts: 0, statusCodes: [], flags: [], services: [], sampleIds: [] };
      counts.set(mode, c);
    }
    c.attempts++;
    if (r.attemptNumber === lastAttempt.get(r.requestId ?? r.id)) c.userVisible++;
    if (r.isCanary) c.canaryAttempts++;
    if (r.statusCode !== undefined && !c.statusCodes.includes(r.statusCode)) c.statusCodes.push(r.statusCode);
    for (const f of flagTokens(r)) if (!c.flags.includes(f)) c.flags.push(f);
    if (!c.services.includes(r.service)) c.services.push(r.service);
    if (c.sampleIds.length < 5) c.sampleIds.push(r.id);
  }

  const modes = [...counts.values()].sort((a, b) => b.attempts - a.attempts);
  const underlying = modes.filter((m) => m.mode !== "retries_exhausted" && m.mode !== "unclassified");
  const primary = underlying[0] ?? modes[0] ?? null;
  return { failingAttempts: failing, modes, primary };
}
