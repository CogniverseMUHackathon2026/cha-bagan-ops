// R2 / R10: attribute a failure to a control-plane object, field, old and new value and the change event —
// or decline and say what is missing. The rules here decide; a language model may only explain or propose.

import type { ConfigRevision, LogLine, MetricSample, RequestObservation, ServiceInfo, TraceSpan } from "../types";
import type { PlatformFacts } from "./facts";
import { classifyFailureModes, calleesReportingErrors, type FailureMode, type ModeClassification, type ModeCount } from "./modes";
import { rankCandidates, type Principals, type RankedCandidate } from "./candidates";
import { buildEvidence, ruleOutAlternatives, type EvidenceBundle, type RuledOut } from "./evidence";
import { lookupService, normaliseServiceId, classifyPrincipal } from "./identity";

export type AttributionKind =
  /** A specific object, field and value change explains the mechanism. */
  | "attributed"
  /** The mesh configuration is exonerated; the failure originates in a named upstream (needs its owner). */
  | "external"
  /** Evidence does not support a specific cause. */
  | "declined"
  /** Nothing failed. */
  | "none";

export type CauseChangeEvent =
  | {
      kind: "revision";
      revisionId: string;
      source: ConfigRevision["source"];
      repository: string;
      path: string;
      commitSha: string;
      message: string;
      committedAtMs: number;
      mergedAtMs?: number;
      syncedAtMs?: number;
      changeRecordId?: string;
    }
  | { kind: "runtime"; description: string; observedBy: string[] };

export interface AttributedCause {
  objectKind: string;
  objectName: string;
  field: string;
  previousValue: string;
  currentValue: string;
  changeEvent: CauseChangeEvent;
  principals?: Principals;
}

export interface IntentAssessment {
  reading: "declared_emergency" | "ambiguous" | "routine" | "automated" | "not_applicable";
  declaredEmergency: boolean;
  matchedPattern?: string;
  changeRecordId?: string;
  changeRecordOpen?: boolean;
  /** Minutes between the commit and evaluation time. */
  minutesSinceChange?: number;
  /** Human principal and inside the recency window. */
  recentHuman: boolean;
  hints: string[];
}

export interface Mechanism extends ModeCount {
  caller: string | null;
  upstream: string | null;
  segment: "all" | "canary" | "pod";
  pod: string | null;
}

export interface AttributionResult {
  kind: AttributionKind;
  /** Processing state only; a human still confirms or corrects (Section 9). */
  status: "ATTRIBUTED" | "NEEDS_REVIEW" | "NO_FAILURE";
  mechanism: Mechanism | null;
  modes: ModeCount[];
  cause: AttributedCause | null;
  /** Other fields changed by the same change event that fit the same mechanism. */
  relatedChanges: AttributedCause[];
  /** Upstream named when kind = external. */
  externalUpstream: string | null;
  candidates: RankedCandidate[];
  evidence: EvidenceBundle;
  ruledOut: RuledOut[];
  intent: IntentAssessment;
  unknowns: string[];
  missingEvidence: string[];
  unknownIds: string[];
  onsetMs: number | null;
  summary: string;
}

export interface AttributionInput {
  requests: RequestObservation[];
  metrics: MetricSample[];
  logs: LogLine[];
  spans: TraceSpan[];
  revisions: ConfigRevision[];
  facts: PlatformFacts;
  services: ServiceInfo[];
  dependencies: Record<string, string[]>;
  safety: { emergencyPattern: string; humanRecencyMinutes: number };
  evaluationMs: number;
}

const EMPTY_EVIDENCE: EvidenceBundle = { metrics: [], logs: [], spans: [], orphanClientSpans: [] };

function causeFromRevision(c: RankedCandidate): AttributedCause {
  const r = c.revision;
  return {
    objectKind: r.objectKind,
    objectName: r.objectName,
    field: r.field,
    previousValue: r.previousValue,
    currentValue: r.currentValue,
    changeEvent: {
      kind: "revision",
      revisionId: r.id,
      source: r.source,
      repository: r.repository,
      path: r.path,
      commitSha: r.commitSha,
      message: r.message,
      committedAtMs: r.committedAtMs,
      mergedAtMs: r.mergedAtMs,
      syncedAtMs: r.syncedAtMs,
      changeRecordId: r.changeRecordId,
    },
    principals: c.principals,
  };
}

export function assessIntent(rev: ConfigRevision | null, input: AttributionInput): IntentAssessment {
  if (!rev) return { reading: "not_applicable", declaredEmergency: false, recentHuman: false, hints: [] };
  const hints: string[] = [];
  let pattern: RegExp | null = null;
  try {
    pattern = new RegExp(input.safety.emergencyPattern);
  } catch {
    hints.push(`Emergency pattern "${input.safety.emergencyPattern}" is not a valid expression; treated as no match.`);
  }
  const patternMatch = pattern ? pattern.test(rev.message) : false;
  const record = rev.changeRecordId ? input.facts.changeRecords.find((c) => c.id === rev.changeRecordId) : undefined;
  const declaredEmergency = patternMatch || (record?.type === "emergency");
  if (patternMatch) hints.push(`Commit message matches the declared emergency pattern ${input.safety.emergencyPattern}.`);
  if (rev.changeRecordId) {
    hints.push(record ? `Linked to ${record.type} change record ${record.id} (${record.status}).` : `References change record ${rev.changeRecordId}, which was not found: reported as unknown.`);
  }
  if (rev.isEmergency !== patternMatch) {
    hints.push(`The source marks is_emergency=${rev.isEmergency} but the message ${patternMatch ? "matches" : "does not match"} the pattern; the pattern is what counts.`);
  }
  const authorKind = classifyPrincipal(rev.author, rev.authorKind);
  const ambiguous = !declaredEmergency && /hotfix|mitigat|\bcap\b|throttl|freeze|incident|urgent/i.test(rev.message);
  if (ambiguous) {
    hints.push(`"${rev.message}" reads like a deliberate mitigation, but no emergency was declared: intent is ambiguous and must be confirmed by a human.`);
  }
  const minutesSinceChange = (input.evaluationMs - rev.committedAtMs) / 60_000;
  const recentHuman = authorKind === "human" && minutesSinceChange <= input.safety.humanRecencyMinutes;
  if (authorKind === "human") hints.push(`Authored by human ${rev.author} ${Math.round(minutesSinceChange)} min before evaluation.`);
  else hints.push(`Authored by ${authorKind} ${rev.author}.`);
  if (rev.mergedBy && rev.mergedBy !== rev.author) hints.push(`Merged by ${rev.mergedBy} (${classifyPrincipal(rev.mergedBy)}).`);
  return {
    reading: declaredEmergency ? "declared_emergency" : authorKind === "bot" || authorKind === "service_account" ? "automated" : ambiguous ? "ambiguous" : "routine",
    declaredEmergency,
    matchedPattern: patternMatch ? input.safety.emergencyPattern : undefined,
    changeRecordId: rev.changeRecordId,
    changeRecordOpen: record ? record.status === "open" : undefined,
    minutesSinceChange,
    recentHuman,
    hints,
  };
}

function dominant<T>(items: T[]): { value: T | null; share: number } {
  const counts = new Map<T, number>();
  for (const it of items) counts.set(it, (counts.get(it) ?? 0) + 1);
  let best: T | null = null;
  let n = 0;
  for (const [k, v] of counts) if (v > n) [best, n] = [k, v];
  return { value: best, share: items.length ? n / items.length : 0 };
}

/** The upstream the failing calls target: failing CLIENT spans first, then the cluster label of the mode's signal metric. */
function findUpstream(caller: string | null, spans: TraceSpan[], metrics: MetricSample[], mode: FailureMode): string | null {
  const fromSpans = spans
    .filter((s) => s.spanKind === "CLIENT" && (s.statusCode ?? 0) >= 500 && (!caller || s.service === caller))
    .map((s) => normaliseServiceId(String(s.attributes["peer.service"] ?? s.attributes["upstream_cluster"] ?? "")))
    .filter((x): x is string => !!x);
  const d = dominant(fromSpans);
  if (d.value) return d.value;
  const signal = { pool_overflow: "upstream_rq_pending_overflow", host_ejection: "outlier_detection_ejections_active", retries_exhausted: "upstream_rq_retry", upstream_error: "upstream_rq_retry" } as Partial<Record<FailureMode, string>>;
  const name = signal[mode];
  const m = name ? metrics.find((x) => x.name === name && x.value > 0 && x.labels.cluster && (!caller || x.labels.reporter === caller)) : undefined;
  return m ? normaliseServiceId(m.labels.cluster) : null;
}

export function attribute(input: AttributionInput): AttributionResult {
  const failing = input.requests.filter((r) => r.outcome === "error");
  const base = {
    relatedChanges: [] as AttributedCause[],
    externalUpstream: null as string | null,
    unknowns: [] as string[],
    missingEvidence: [] as string[],
    unknownIds: [] as string[],
  };
  if (failing.length === 0) {
    return {
      ...base,
      kind: "none",
      status: "NO_FAILURE",
      mechanism: null,
      modes: [],
      cause: null,
      candidates: [],
      evidence: EMPTY_EVIDENCE,
      ruledOut: [],
      intent: assessIntent(null, input),
      onsetMs: null,
      summary: "No failing requests in the window; nothing to attribute.",
    };
  }

  const classification: ModeClassification = classifyFailureModes(input.requests, input.spans, input.metrics);
  const primary = classification.primary!;
  const onsetMs = Math.min(...failing.map((r) => r.tsMs));

  // The symptom service and the upstream it is calling.
  const caller = dominant(failing.map((r) => r.service)).value;
  let upstream = ["pool_overflow", "host_ejection", "deadline_exceeded", "retries_exhausted", "upstream_error", "connection_termination"].includes(primary.mode)
    ? findUpstream(caller, input.spans, input.metrics, primary.mode)
    : null;

  // Unknown identifiers are reported, never converted into a known one (Section 8).
  const unknownIds: string[] = [];
  for (const id of new Set([caller, upstream, ...input.spans.map((s) => s.service)])) {
    if (id && !lookupService(input.services, id).known) unknownIds.push(`service:${id}`);
  }
  if (upstream && !lookupService(input.services, upstream).known) upstream = null;
  if (caller && upstream && input.dependencies[caller] && !input.dependencies[caller].includes(upstream)) {
    unknownIds.push(`dependency:${caller}→${upstream} (not in the dependency graph)`);
  }

  // Is the failure confined to a subset?
  const canaryShare = primary.attempts > 0 ? primary.canaryAttempts / primary.attempts : 0;
  const failingPods = failing.filter((r) => r.pod).map((r) => r.pod as string);
  const podDom = dominant(failingPods);
  const notReady = caller ? input.facts.workloads[caller]?.notReady ?? [] : [];
  const crashedPod = podDom.value && podDom.share >= 0.9 && notReady.some((p) => p.name === podDom.value) ? podDom.value : null;
  const segment: Mechanism["segment"] = crashedPod ? "pod" : canaryShare >= 0.9 ? "canary" : "all";

  const mechanism: Mechanism = { ...primary, caller, upstream, segment, pod: crashedPod };
  const candidates = rankCandidates(input.revisions, { mode: primary.mode, caller, upstream, canary: segment === "canary", onsetMs });
  const evidence = buildEvidence({
    mode: primary.mode,
    caller,
    upstream,
    canary: segment === "canary",
    pod: crashedPod,
    metrics: input.metrics,
    logs: input.logs,
    spans: input.spans,
  });
  const calleeErrors = calleesReportingErrors(input.spans, input.metrics);
  const ruledOut = ruleOutAlternatives({
    primary: primary.mode,
    classification,
    rows: input.requests,
    caller,
    upstream,
    facts: input.facts,
    metrics: input.metrics,
    calleeErrors,
  });

  const missingEvidence: string[] = [];
  if (evidence.metrics.length === 0) missingEvidence.push("no metric series supports the mechanism");
  if (evidence.logs.length === 0) missingEvidence.push("no log line supports the mechanism");
  if (evidence.spans.length === 0) missingEvidence.push("no trace span for a failing request (traces may be sampled out)");

  const top = candidates[0];
  let kind: AttributionKind = "declined";
  let cause: AttributedCause | null = null;
  let relatedChanges: AttributedCause[] = [];
  let externalUpstream: string | null = null;
  const unknowns: string[] = [];

  if (crashedPod) {
    const p = notReady.find((x) => x.name === crashedPod)!;
    kind = "attributed";
    cause = {
      objectKind: "Pod",
      objectName: crashedPod,
      field: `status.containerStatuses[${caller ?? "app"}].state`,
      previousValue: "Running (Ready)",
      currentValue: `${p.reason}${p.lastTermination ? ` (last termination: ${p.lastTermination})` : ""}`,
      changeEvent: { kind: "runtime", description: `kubelet restarted the container; pod not Ready`, observedBy: ["kubelet", "kube-state-metrics"] },
    };
    unknowns.push(`Why the container was ${p.lastTermination ?? "terminated"}: needs the owning team (${input.services.find((s) => s.id === caller)?.owner ?? "unknown"}).`);
  } else if (top && top.fit === "direct" && top.timing.beforeOnset) {
    kind = "attributed";
    cause = causeFromRevision(top);
    relatedChanges = candidates
      .filter((c) => c !== top && c.fit === "direct" && c.revision.commitSha === top.revision.commitSha)
      .map(causeFromRevision);
  } else if (primary.mode === "upstream_error" && upstream && calleeErrors.has(upstream)) {
    kind = "external";
    externalUpstream = upstream;
    unknowns.push(`Root cause inside ${upstream} (${input.services.find((s) => s.id === upstream)?.owner ?? "unknown owner"}): the mesh only relays its errors.`);
  } else if (top && top.fit === "direct" && !top.timing.beforeOnset) {
    unknowns.push(`${top.revision.objectKind}/${top.revision.objectName} fits the mechanism but took effect after onset; only correlated.`);
  }

  if (kind !== "declined" && missingEvidence.length > 0) {
    unknowns.push(`Evidence incomplete (${missingEvidence.join("; ")}); declining instead of claiming a cause.`);
    kind = "declined";
    cause = null;
    relatedChanges = [];
    externalUpstream = null;
  }
  if (kind === "declined" && missingEvidence.length === 0 && !candidates.some((c) => c.fit === "direct")) {
    missingEvidence.push(`no change event from any source (${[...new Set(input.revisions.map((r) => r.source))].join(", ") || "none ingested"}) governs the ${primary.mode.replace(/_/g, " ")} mechanism`);
  }

  const causeRev = cause && cause.changeEvent.kind === "revision" ? input.revisions.find((r) => r.id === (cause!.changeEvent as { revisionId: string }).revisionId) ?? null : null;
  const intent = assessIntent(causeRev, input);
  if (intent.reading === "ambiguous") unknowns.push("Whether the change was a deliberate mitigation: no emergency declaration or change record found.");
  if (input.spans.length < 3) unknowns.push(`Only ${input.spans.length} trace span(s) available; traces are sampled.`);

  const amplifiers = candidates.filter((c) => c.fit === "amplifier");
  const summary = summarise(kind, mechanism, cause, externalUpstream, amplifiers, missingEvidence);

  return {
    kind,
    status: kind === "attributed" ? "ATTRIBUTED" : "NEEDS_REVIEW",
    mechanism,
    modes: classification.modes,
    cause,
    relatedChanges,
    externalUpstream,
    candidates,
    evidence,
    ruledOut,
    intent,
    unknowns,
    missingEvidence: kind === "declined" ? missingEvidence : [],
    unknownIds,
    onsetMs,
    summary,
  };
}

function summarise(
  kind: AttributionKind,
  m: Mechanism,
  cause: AttributedCause | null,
  upstream: string | null,
  amplifiers: RankedCandidate[],
  missing: string[],
): string {
  const n = m.attempts.toLocaleString("en-US");
  if (kind === "attributed" && cause) {
    const ev = cause.changeEvent.kind === "revision" ? `commit ${cause.changeEvent.commitSha}` : cause.changeEvent.description;
    return `${n} failing attempts are ${m.label.toLowerCase()} (${m.signal.split(";")[0]}). Cause: ${cause.objectKind}/${cause.objectName} ${cause.field} ${cause.previousValue} → ${cause.currentValue} (${ev}).${m.caller ? ` ${m.caller} is the symptom, not the cause.` : ""}`;
  }
  if (kind === "external" && upstream) {
    const amp = amplifiers.length ? ` ${amplifiers[0].revision.objectKind}/${amplifiers[0].revision.objectName} ${amplifiers[0].revision.field} amplifies it.` : "";
    return `${n} failing attempts are genuine errors from ${upstream}, reported by both caller and callee. No mesh configuration change explains them.${amp} Needs ${upstream}'s owner.`;
  }
  return `Cannot attribute ${n} failing attempts (${m.label.toLowerCase()}): ${missing.join("; ") || "evidence insufficient"}. Requesting human review.`;
}

