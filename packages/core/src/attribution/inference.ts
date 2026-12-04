// Spec-column tolerance (Appendix A.2). The official request observation carries eight columns —
// timestamp, route, service, outcome, attempt_number, is_canary, mesh_rejected, latency_ms — and no
// status code, response flag or pod. When the failing rows lack those, the failure mode and the failing
// pod are inferred from the evidence the spec does ship, joined the way the spec allows:
//   metrics — http_requests_errors_total labelled {status, response_flags}, joined to rows by service,
//             rollout (canary) and metric window, with its value as the count; Envoy counters
//             (upstream_rq_pending_overflow, upstream_cx_overflow, outlier_detection_ejections_active,
//             upstream_rq_timeout) when no series is labelled with a flag;
//   logs    — Envoy access-log lines ("METHOD path HTTP/x" <status> <flags>), JSON/logfmt response_flags
//             fields, and Envoy reset / no-healthy-upstream / timeout wording;
//   spans   — envoy.response_flags and http.response.status_code on failing spans, orphan CLIENT spans.
// Rows that already carry a status code or response flag are never touched, so a fixture with the
// extra columns classifies exactly as before. Pure functions: no IO.

import type { LogLine, MetricSample, RequestObservation, TraceSpan } from "../types";
import type { NotReadyPod, PlatformFacts } from "./facts";
import type { FailureMode } from "./modes";
import { normaliseServiceId } from "./identity";

export type EvidencePath = "metrics" | "logs" | "spans";

/** One observation that names a response flag (and status) for failing calls. */
export interface FlagVote {
  flag: string;
  status: number | null;
  path: EvidencePath;
  /** direct = the record carries the flag itself; indirect = an Envoy counter / wording that implies it. */
  strength: "direct" | "indirect";
  evidenceId: string;
  /** Counted failures (metric value) or null when the record is a single sample (log line, span). */
  count: number | null;
  windowStartMs?: number;
  windowEndMs?: number;
  service?: string;
  rollout?: string;
}

export interface ModeAssignment {
  flag: string;
  status: number | null;
  mode: FailureMode;
  rows: number;
  /** How the rows were chosen: per-window metric counts, or every remaining failing row. */
  basis: "metric_count" | "final_retry_attempts" | "all_failing";
  evidenceIds: string[];
}

export interface ModeInference {
  /** True when the failing rows carry neither status_code nor response_flags (Appendix A columns only). */
  rowsLackFlags: boolean;
  /** True when at least one failing row was given an inferred flag. */
  applied: boolean;
  /** Evidence paths that named a flag for the failing calls. */
  paths: EvidencePath[];
  assignments: ModeAssignment[];
  /** Failing rows left without a flag (classified by callee corroboration as before). */
  unassigned: number;
  /** Flags seen in the evidence but not used, with why. */
  conflicts: string[];
  evidenceIds: string[];
  note: string;
}

export interface PodInference {
  pod: string;
  notReady: NotReadyPod;
  paths: EvidencePath[];
  evidenceIds: string[];
  note: string;
}

const FLAG_MODE: Record<string, FailureMode> = {
  UO: "pool_overflow",
  UH: "host_ejection",
  UT: "deadline_exceeded",
  URX: "retries_exhausted",
  UF: "connect_failure",
  UC: "connection_termination",
  RL: "rate_limited",
};
/** Flags that name a primary mechanism (URX defers to the mode underneath; RL rows carry mesh_rejected). */
const PRIMARY_FLAGS = ["UO", "UH", "UT", "UF", "UC"];
const DEFAULT_STATUS: Record<string, number> = { UO: 503, UH: 503, UT: 504, URX: 503, UF: 503, UC: 503, RL: 429 };

const n0 = (x: number) => x.toLocaleString("en-US");

function flagTokens(raw: unknown): string[] {
  const f = String(raw ?? "-").trim();
  if (f === "-" || f === "") return [];
  return f.split(/[,\s]+/).filter((t) => t in FLAG_MODE);
}

const isErrorStatus = (s: number | null) => s === null || s >= 500 || s === 429;

/** Rows the inference may enrich: failing, not shed by the limiter, with no status or flag of their own. */
function eligible(r: RequestObservation): boolean {
  return r.outcome === "error" && !r.meshRejected && r.statusCode === undefined && r.responseFlags === undefined;
}

/** Every flag the metric, log and span paths name for failing calls. */
export function collectFlagVotes(metrics: MetricSample[], logs: LogLine[], spans: TraceSpan[]): FlagVote[] {
  const votes: FlagVote[] = [];

  // Metrics, direct: error counters labelled with a response flag.
  for (const m of metrics) {
    if (!/errors?_total$/.test(m.name) || m.value <= 0) continue;
    const status = m.labels.status ?? m.labels.response_code;
    const code = status !== undefined && /^\d{3}$/.test(status) ? Number(status) : null;
    for (const flag of flagTokens(m.labels.response_flags)) {
      votes.push({
        flag, status: code, path: "metrics", strength: "direct", evidenceId: m.id, count: m.value,
        windowStartMs: m.windowStartMs, windowEndMs: m.windowEndMs,
        service: normaliseServiceId(m.labels.service ?? (m.labels.reporter !== "gateway-edge" ? m.labels.reporter : undefined)) ?? undefined,
        rollout: m.labels.rollout,
      });
    }
  }
  // Metrics, indirect: Envoy cluster counters that are the distinguishing signal of a mode (Appendix B).
  const totalByCluster = new Map<string, number>();
  for (const m of metrics) if (m.name === "upstream_rq_total" && m.labels.cluster) totalByCluster.set(m.labels.cluster, (totalByCluster.get(m.labels.cluster) ?? 0) + m.value);
  for (const m of metrics) {
    if (m.value <= 0) continue;
    const base = { path: "metrics" as const, strength: "indirect" as const, evidenceId: m.id, count: null, windowStartMs: m.windowStartMs, windowEndMs: m.windowEndMs };
    if (m.name === "upstream_rq_pending_overflow" || m.name === "upstream_cx_overflow") votes.push({ ...base, flag: "UO", status: 503 });
    else if (m.name === "upstream_rq_timeout") votes.push({ ...base, flag: "UT", status: 504 });
    else if (m.name === "outlier_detection_ejections_active" && m.labels.cluster && totalByCluster.get(m.labels.cluster) === 0) {
      // Hosts ejected AND nothing reached the cluster: no healthy upstream to send to.
      votes.push({ ...base, flag: "UH", status: 503 });
    }
  }

  // Logs: Envoy access-log format, structured response_flags fields, then Envoy's own wording.
  for (const l of logs) {
    const access = /"[A-Z]+ \S+ HTTP\/[\d.]+" (\d{3}) (\S+)/.exec(l.message);
    const field = /response_flags["']?\s*[:=]\s*["']?([A-Z,]+)/.exec(l.message);
    const flags = access ? flagTokens(access[2]) : field ? flagTokens(field[1]) : [];
    const status = access ? Number(access[1]) : null;
    if (flags.length > 0) {
      for (const flag of flags) votes.push({ flag, status, path: "logs", strength: "direct", evidenceId: l.id, count: null, windowStartMs: l.tsMs, windowEndMs: l.tsMs, service: l.service });
      continue;
    }
    const wording: [RegExp, string][] = [
      [/reset reason: overflow|upstream_reset_before_response_started\{overflow\}|pending.?overflow/i, "UO"],
      [/no_healthy_upstream|no healthy upstream/i, "UH"],
      [/upstream request timeout|upstream_rq_timeout/i, "UT"],
      [/reset reason: connection failure|upstream connect error.*connection refused/i, "UF"],
      [/reset reason: connection termination/i, "UC"],
    ];
    for (const [re, flag] of wording) {
      if (re.test(l.message)) {
        votes.push({ flag, status: DEFAULT_STATUS[flag], path: "logs", strength: "indirect", evidenceId: l.id, count: null, windowStartMs: l.tsMs, windowEndMs: l.tsMs, service: l.service });
        break;
      }
    }
  }

  // Spans: the Envoy flag recorded on a failing span.
  for (const s of spans) {
    const raw = s.attributes["http.response.status_code"] ?? s.attributes["http.status_code"] ?? s.statusCode;
    const status = raw !== undefined && Number.isFinite(Number(raw)) ? Number(raw) : null;
    if (status !== null && status < 500 && status !== 429) continue;
    for (const flag of flagTokens(s.attributes["envoy.response_flags"] ?? s.attributes["response_flags"])) {
      votes.push({ flag, status: status ?? DEFAULT_STATUS[flag], path: "spans", strength: "direct", evidenceId: s.id, count: null, service: s.service });
    }
  }
  return votes.filter((v) => isErrorStatus(v.status));
}

function inWindow(r: RequestObservation, v: FlagVote): boolean {
  if (v.windowStartMs === undefined || v.windowEndMs === undefined) return true;
  if (v.windowEndMs <= v.windowStartMs) return r.tsMs >= v.windowStartMs;
  return r.tsMs >= v.windowStartMs && r.tsMs < v.windowEndMs;
}

function scoped(r: RequestObservation, v: FlagVote): boolean {
  if (v.service && v.service !== normaliseServiceId(r.service)) return false;
  if (v.rollout === "canary" && !r.isCanary) return false;
  if (v.rollout === "stable" && r.isCanary) return false;
  return true;
}

/**
 * Fill in status code and response flag on failing rows that lack them, from metrics, logs and spans.
 * Returns the rows to classify (new objects only where a value was inferred) and the record of how.
 */
export function inferFailureSignals(input: {
  requests: RequestObservation[];
  metrics: MetricSample[];
  logs: LogLine[];
  spans: TraceSpan[];
}): { requests: RequestObservation[]; inference: ModeInference } {
  const failing = input.requests.filter((r) => r.outcome === "error" && !r.meshRejected);
  const rowsLackFlags = failing.length > 0 && failing.every((r) => r.statusCode === undefined && r.responseFlags === undefined);
  const empty: ModeInference = { rowsLackFlags, applied: false, paths: [], assignments: [], unassigned: failing.length, conflicts: [], evidenceIds: [], note: "" };
  if (!rowsLackFlags) return { requests: input.requests, inference: empty };

  const votes = collectFlagVotes(input.metrics, input.logs, input.spans).filter((v) => v.flag !== "RL");
  if (votes.length === 0) {
    return { requests: input.requests, inference: { ...empty, note: "Request rows carry no response flags and no metric, log or span names one; failing attempts are classified by callee corroboration only." } };
  }

  const assigned = new Map<string, { flag: string; status: number | null }>();
  const assignments: ModeAssignment[] = [];
  const conflicts: string[] = [];
  const rows = input.requests.filter(eligible).sort((a, b) => a.tsMs - b.tsMs);
  const record = (flag: string, status: number | null, picked: RequestObservation[], basis: ModeAssignment["basis"], ids: string[]) => {
    if (picked.length === 0) return;
    for (const r of picked) assigned.set(r.id, { flag, status: status ?? DEFAULT_STATUS[flag] });
    const prev = assignments.find((a) => a.flag === flag && a.basis === basis);
    if (prev) {
      prev.rows += picked.length;
      for (const id of ids) if (!prev.evidenceIds.includes(id)) prev.evidenceIds.push(id);
    } else assignments.push({ flag, status: status ?? DEFAULT_STATUS[flag], mode: FLAG_MODE[flag], rows: picked.length, basis, evidenceIds: [...ids] });
  };
  const corroborating = (flag: string) => votes.filter((v) => v.flag === flag).map((v) => v.evidenceId);

  // Final attempt of a retried request: the attempt that carries URX.
  const lastAttempt = new Map<string, number>();
  for (const r of input.requests) {
    const key = r.requestId ?? r.id;
    lastAttempt.set(key, Math.max(lastAttempt.get(key) ?? 0, r.attemptNumber));
  }
  const isFinalRetry = (r: RequestObservation) => r.attemptNumber > 1 && lastAttempt.get(r.requestId ?? r.id) === r.attemptNumber;

  const counted = votes.filter((v) => v.strength === "direct" && v.count !== null);
  if (counted.length > 0) {
    // Counts per flag per window: the metric path names how many failures carry each flag.
    const order = [...counted].sort((a, b) => (a.flag === "URX" ? -1 : 0) - (b.flag === "URX" ? -1 : 0));
    for (const v of order) {
      const pool = rows.filter((r) => !assigned.has(r.id) && scoped(r, v) && inWindow(r, v));
      const preferred = v.flag === "URX" ? pool.filter(isFinalRetry) : pool;
      const picked = preferred.slice(0, v.count!);
      record(v.flag, v.status, picked, v.flag === "URX" ? "final_retry_attempts" : "metric_count", [v.evidenceId, ...corroborating(v.flag).filter((id) => id !== v.evidenceId)]);
    }
  } else {
    // No counted series: logs and spans name the flag. Use it only when the evidence agrees on one mechanism.
    const direct = votes.filter((v) => v.strength === "direct");
    const pool = direct.length > 0 ? direct : votes;
    const primary = [...new Set(pool.map((v) => v.flag).filter((f) => PRIMARY_FLAGS.includes(f)))];
    if (primary.length === 1) {
      const flag = primary[0];
      const status = pool.find((v) => v.flag === flag && v.status !== null)?.status ?? DEFAULT_STATUS[flag];
      const ids = corroborating(flag);
      if (pool.some((v) => v.flag === "URX")) record("URX", status, rows.filter(isFinalRetry), "final_retry_attempts", corroborating("URX"));
      record(flag, status, rows.filter((r) => !assigned.has(r.id)), "all_failing", ids);
    } else if (primary.length > 1) {
      conflicts.push(`evidence names ${primary.join(" and ")} with no counted series to apportion them; left unassigned rather than guessed`);
    }
  }

  const usedFlags = new Set(assignments.map((a) => a.flag));
  for (const f of new Set(votes.map((v) => v.flag))) {
    if (!usedFlags.has(f) && !conflicts.some((c) => c.includes(f))) conflicts.push(`${f} named by ${[...new Set(votes.filter((v) => v.flag === f).map((v) => v.evidenceId))].join(", ")} but no failing row in its scope and window was left to carry it`);
  }

  const out = assigned.size === 0
    ? input.requests
    : input.requests.map((r) => {
        const a = assigned.get(r.id);
        return a ? { ...r, statusCode: a.status ?? undefined, responseFlags: a.flag } : r;
      });
  const usedVotes = votes.filter((v) => usedFlags.has(v.flag));
  const paths = (["metrics", "logs", "spans"] as EvidencePath[]).filter((p) => usedVotes.some((v) => v.path === p));
  const evidenceIds = [...new Set(usedVotes.map((v) => v.evidenceId))];
  const unassigned = failing.length - assigned.size;
  const note = assigned.size === 0
    ? `Request rows carry no response flags; the evidence (${conflicts.join("; ")}) does not settle a mode, so failing attempts are classified by callee corroboration only.`
    : `Mode inferred from ${paths.join("+")}; request rows carry no response flags (Appendix A columns only). ` +
      assignments.map((a) => `${a.flag} (${a.status ?? "5xx"}) on ${n0(a.rows)} failing attempt(s) — ${a.basis === "metric_count" ? "counted by" : a.basis === "final_retry_attempts" ? "final retry attempts, per" : "named by"} ${a.evidenceIds.slice(0, 4).join(", ")}`).join("; ") +
      (unassigned > 0 ? `; ${n0(unassigned)} failing attempt(s) carry no flag in any evidence and are classified by callee corroboration` : "") +
      ".";
  return { requests: out, inference: { rowsLackFlags, applied: assigned.size > 0, paths, assignments, unassigned, conflicts, evidenceIds, note } };
}

const POD_ATTRS = ["k8s.pod.name", "net.peer.name", "server.address", "peer.pod", "destination_pod"];

/**
 * When the failing rows carry no pod, name the one not-ready replica of the failing service that the
 * evidence ties to the failures: readiness from facts or kube_pod_status_ready, joined to a failing span
 * that addresses that pod (or a log line naming it). Returns null unless exactly one pod qualifies.
 */
export function inferFailingPod(input: {
  caller: string | null;
  requests: RequestObservation[];
  metrics: MetricSample[];
  logs: LogLine[];
  spans: TraceSpan[];
  facts: PlatformFacts;
}): PodInference | null {
  const { caller } = input;
  if (!caller) return null;
  const failing = input.requests.filter((r) => r.outcome === "error" && !r.meshRejected);
  if (failing.length === 0 || failing.some((r) => r.pod)) return null;

  const w = input.facts.workloads[caller];
  const belongs = (pod: string) => (w?.names.includes(pod) ?? false) || pod.startsWith(`${caller}-`);
  const notReady = new Map<string, { declared?: NotReadyPod; metricIds: string[] }>();
  for (const p of w?.notReady ?? []) notReady.set(p.name, { declared: p, metricIds: [] });
  for (const m of input.metrics) {
    const pod = m.labels.pod;
    if (m.name !== "kube_pod_status_ready" || !pod || m.value !== 0 || !belongs(pod)) continue;
    const e = notReady.get(pod) ?? { metricIds: [] };
    e.metricIds.push(m.id);
    notReady.set(pod, e);
  }
  if (notReady.size !== 1) return null;
  const [pod, info] = [...notReady.entries()][0];

  const spanHits = input.spans.filter((s) => {
    const status = Number(s.attributes["http.response.status_code"] ?? s.statusCode ?? 0);
    const flagged = flagTokens(s.attributes["envoy.response_flags"]).length > 0;
    return (status >= 500 || flagged) && POD_ATTRS.some((k) => String(s.attributes[k] ?? "") === pod);
  });
  const logHits = input.logs.filter((l) => l.message.includes(pod));
  if (spanHits.length === 0 && logHits.length === 0) return null;

  const restarts = input.metrics.filter((m) => m.name === "kube_pod_container_status_restarts_total" && m.labels.pod === pod && m.value > 0);
  let declared = info.declared;
  if (!declared) {
    const text = logHits.map((l) => l.message).join(" ");
    const reason = /\b(CrashLoopBackOff|ImagePullBackOff|ErrImagePull|CreateContainerError|OOMKilled|Evicted)\b/.exec(text)?.[1] ?? (restarts.length ? "Restarting" : "NotReady");
    const lastTermination = /reason:\s*(\w+)/i.exec(text)?.[1] ?? (/\bOOMKilled\b/.test(text) && reason !== "OOMKilled" ? "OOMKilled" : undefined);
    declared = { name: pod, reason, lastTermination };
  }
  const paths: EvidencePath[] = [];
  if (info.metricIds.length || restarts.length) paths.push("metrics");
  if (logHits.length) paths.push("logs");
  if (spanHits.length) paths.push("spans");
  const evidenceIds = [...info.metricIds, ...restarts.map((m) => m.id), ...logHits.map((l) => l.id), ...spanHits.map((s) => s.id)];
  return {
    pod,
    notReady: declared,
    paths,
    evidenceIds,
    note: `Failing pod inferred from ${paths.join("+")}; request rows carry no pod column. ${pod} is the only not-ready ${caller} replica${spanHits.length ? ` and failing span ${spanHits.map((s) => s.id).join(", ")} addresses it` : ""}${logHits.length ? `; ${logHits.map((l) => l.id).join(", ")} names it` : ""}.`,
  };
}
