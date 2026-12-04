// R2 / R10: attribute a failure to a control-plane object, field, old and new value and the change event —
// or decline and say what is missing. The rules here decide; a language model may only explain or propose.

import type { ConfigRevision, LogLine, MetricSample, RequestObservation, ServiceInfo, TraceSpan } from "../types";
import type { PlatformFacts } from "./facts";
import { classifyFailureModes, calleesReportingErrors, type FailureMode, type ModeClassification, type ModeCount } from "./modes";
import { rankCandidates, type Principals, type RankedCandidate } from "./candidates";
import { buildEvidence, ruleOutAlternatives, type EvidenceBundle, type RuledOut } from "./evidence";
import { lookupService, normaliseServiceId, classifyPrincipal } from "./identity";
import { reporterSplit, saturationSignals, type Discriminator, type ReporterSplit, type SaturationSignal } from "./signals";
import { FAILURE_MODES } from "./modes";
import { analyseVariant, type MechanismVariant } from "./variants";
import { inferFailingPod, inferFailureSignals, type ModeInference, type PodInference } from "./inference";

/** One change source searched for candidates, with what it returned (K: "every source searched is listed"). */
export interface SourceSearch {
  source: string;
  name: string;
  reachable: boolean | null;
  returned: number;
  /** Candidates from this source that fit the mechanism (direct, possible or amplifier). */
  relevant: number;
  revisionIds: string[];
  note: string;
}

/** The upstream's own dependency that is failing (L: "upstream dependency named"). */
export interface ExternalDependency {
  service: string;
  resource: string;
  detail: string;
  evidenceIds: string[];
}

/** Calibrated statement of what the evidence does and does not support (P). */
export interface EvidenceAssessment {
  verdict: "sufficient" | "insufficient";
  have: string[];
  missing: string[];
}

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
  /** Part II: the observations that tell the competing mechanisms apart, named. */
  discriminators: Discriminator[];
  /** Part II: every change source searched and what it returned. */
  sourcesSearched: SourceSearch[];
  /** Part II: why the mechanism binds when it does (delayed effect, limit pinned at the new value). */
  mechanismNotes: string[];
  /** Part II: for kind = external, the upstream's own failing dependency. */
  externalDependency: ExternalDependency | null;
  /** Part II: reasons the mesh configuration is exonerated (kind = external). */
  meshExonerated: string[];
  /** Part II: leads worth a human's time that are NOT causes (e.g. live-vs-Git drift). */
  leads: string[];
  evidenceAssessment: EvidenceAssessment;
  /** R10 variants: data plane (sidecar / ambient waypoint), upstream protocol, binding breaker, ejection scope. */
  variant?: MechanismVariant | null;
  /** Appendix A rows carry no status / flag: how the mode was inferred from metrics, logs and spans (null when rows carry flags). */
  modeInference?: ModeInference | null;
  /** Appendix A rows carry no pod: how the failing pod was inferred (null when not needed or not found). */
  podInference?: PodInference | null;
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

/** The attributed cause a ranked candidate stands for (used by attribute() and by operator-correction reuse). */
export function attributedCauseFromCandidate(c: RankedCandidate): AttributedCause {
  return causeFromRevision(c);
}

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
    discriminators: [] as Discriminator[],
    sourcesSearched: [] as SourceSearch[],
    mechanismNotes: [] as string[],
    externalDependency: null as ExternalDependency | null,
    meshExonerated: [] as string[],
    leads: [] as string[],
    evidenceAssessment: { verdict: "sufficient", have: [], missing: [] } as EvidenceAssessment,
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

  // Appendix A rows carry no status / response flag: infer them from metrics, logs and spans (no-op otherwise).
  const inferred = inferFailureSignals({ requests: input.requests, metrics: input.metrics, logs: input.logs, spans: input.spans });
  const rows = inferred.requests;
  const modeInference = inferred.inference.rowsLackFlags ? inferred.inference : null;
  const classification: ModeClassification = classifyFailureModes(rows, input.spans, input.metrics);
  let primary = classification.primary!;
  // Blind spot: when the access log records no response flags, a bare 503 cannot be told apart from UO/UH/UT,
  // so "application error" would be a guess. Report it as unclassified instead.
  const flagsUnavailable = /without.*RESPONSE_FLAGS|no.*response.?flags/i.test(input.facts.telemetry?.accessLogFormat ?? "");
  if (flagsUnavailable && primary.mode === "application_error") {
    primary = { ...primary, ...FAILURE_MODES.unclassified, mode: "unclassified", signal: "5xx with no response flag recorded (flags not in the access log format) and no callee evidence" };
  }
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
  const notReady = caller ? [...(input.facts.workloads[caller]?.notReady ?? [])] : [];
  let crashedPod = podDom.value && podDom.share >= 0.9 && notReady.some((p) => p.name === podDom.value) ? podDom.value : null;
  // Appendix A rows carry no pod: join readiness, spans and logs to the one not-ready replica (transport-level modes only).
  const podInference =
    !crashedPod && failingPods.length === 0 && !FAILURE_MODES[primary.mode].configuredLimit && primary.mode !== "upstream_error"
      ? inferFailingPod({ caller, requests: rows, metrics: input.metrics, logs: input.logs, spans: input.spans, facts: input.facts })
      : null;
  if (podInference) {
    crashedPod = podInference.pod;
    if (!notReady.some((p) => p.name === crashedPod)) notReady.push(podInference.notReady);
  }
  const segment: Mechanism["segment"] = crashedPod ? "pod" : canaryShare >= 0.9 ? "canary" : "all";

  const mechanism: Mechanism = { ...primary, caller, upstream, segment, pod: crashedPod };
  const split = reporterSplit(input.metrics, upstream);
  const saturation = saturationSignals(input.metrics, upstream);
  const variant = analyseVariant({ mode: primary.mode, caller, upstream, metrics: input.metrics, logs: input.logs, revisions: input.revisions, facts: input.facts, classification, split });
  const candidates = rankCandidates(input.revisions, {
    mode: primary.mode,
    caller,
    upstream,
    canary: segment === "canary",
    onsetMs,
    split,
    saturation,
    services: input.services,
    variant,
  });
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
  addDiscriminatingEvidence(evidence, input.metrics, primary.mode, split, saturation);
  addVariantEvidence(evidence, input.metrics, variant);
  const calleeErrors = calleesReportingErrors(input.spans, input.metrics);
  if (split && split.destination > 0 && upstream) calleeErrors.add(upstream);
  const ruledOut = ruleOutAlternatives({
    primary: primary.mode,
    classification,
    rows,
    caller,
    upstream,
    facts: input.facts,
    metrics: input.metrics,
    calleeErrors,
    orphanSpanIds: evidence.orphanClientSpans,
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

  // ---- Part II: discriminators, sources, blind spots, delayed effect, external dependency ----
  const discriminators = [...nameDiscriminators(primary.mode, upstream, split, evidence, input.spans), ...variant.discriminators];
  const sourcesSearched = listSourcesSearched(input.revisions, candidates, input.facts);
  const causeCandidate = causeRev ? candidates.find((c) => c.revision.id === causeRev.id) ?? null : null;
  ruledOut.push(...ruleOutCandidates(candidates, causeCandidate, input.evaluationMs, split));
  const mechanismNotes = [
    ...(modeInference?.note ? [modeInference.note] : []),
    ...(podInference ? [podInference.note] : []),
    ...(causeCandidate ? explainBinding(causeCandidate, input.metrics, onsetMs) : []),
    ...variant.notes,
  ];
  const { blindSpots, leads } = findBlindSpots(input, primary.mode, onsetMs, flagsUnavailable, failing.length);
  if (kind === "declined" && blindSpots.length > 0) {
    // Specific blind spots replace the generic lines they explain.
    const generic = new Set(missingEvidence);
    if (blindSpots.some((b) => b.startsWith("trace spans"))) generic.delete("no trace span for a failing request (traces may be sampled out)");
    missingEvidence.splice(0, missingEvidence.length, ...blindSpots, ...[...generic].filter((g) => !g.startsWith("no change event")));
    unknowns.push("Insufficient evidence: the platform will not name a cause it cannot support; a human must review the leads.");
  }
  let externalDependency: ExternalDependency | null = null;
  const meshExonerated: string[] = [];
  if (kind === "external" && externalUpstream) {
    externalDependency = describeDependency(externalUpstream, saturation, input.logs);
    const flagged = classification.modes.filter((m) => FAILURE_MODES[m.mode].configuredLimit && m.mode !== "retries_exhausted" && m.attempts > 0);
    if (flagged.length === 0) meshExonerated.push(`no mesh response flag (UO/UH/UT/RL) on any of ${classification.failingAttempts.toLocaleString("en-US")} failing attempts`);
    if (split) meshExonerated.push(`503 at both reporters (reporter=source ${split.source.toLocaleString("en-US")}, reporter=destination ${split.destination.toLocaleString("en-US")}): ${externalUpstream} itself answered`);
    for (const c of candidates) if (c.fit === "none") meshExonerated.push(`${c.revision.objectKind}/${c.revision.objectName} ${c.revision.field}: ${c.fitReason}`);
    const ej = variant.ejection;
    if (ej?.scope === "partial" && ej.failingHosts.length > 0) {
      unknowns.push(`Why ${ej.failingHosts.length} ${externalUpstream} host(s) answer 503 (${ej.failingHosts.join(", ")}): needs ${externalUpstream}'s owner; outlier detection has ejected ${ej.ejected} of ${ej.hosts} hosts.`);
    }
    if (externalDependency) unknowns.push(`Failing dependency inside ${externalUpstream}: ${externalDependency.resource} (${externalDependency.detail}).`);
  }
  const have = [
    `${evidence.metrics.length} metric series`,
    `${evidence.logs.length} log line(s)`,
    `${evidence.spans.length} trace span(s)`,
    `${input.revisions.length} change event(s) from ${sourcesSearched.filter((s) => s.returned > 0).length} source(s)`,
  ];
  const evidenceAssessment: EvidenceAssessment = {
    verdict: kind === "declined" ? "insufficient" : "sufficient",
    have,
    missing: kind === "declined" ? [...missingEvidence] : [],
  };

  const amplifiers = candidates.filter((c) => c.fit === "amplifier");
  let summary = summarise(kind, mechanism, cause, externalUpstream, amplifiers, missingEvidence);
  if (kind === "external" && externalDependency) summary += ` Upstream dependency: ${externalDependency.resource} in ${externalDependency.service} (${externalDependency.detail}).`;
  if (variant.labels.length > 0 && kind !== "declined") {
    const b = variant.bindingLimit;
    const dp = variant.dataPlane;
    summary += ` Variant: ${variant.labels.join(", ")}${b ? ` — binding limit ${b.fieldPath} (${b.envoyThreshold})` : ""}${dp?.mode === "ambient" ? ` — enforced at ${dp.enforcedAt}` : ""}.`;
  }
  if (kind === "declined" && blindSpots.length > 0) summary = `Insufficient evidence to attribute ${mechanism.attempts.toLocaleString("en-US")} failing attempts. Missing: ${blindSpots.join("; ")}.${leads.length ? ` Leads (not causes): ${leads.join("; ")}.` : ""} Requesting human review.`;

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
    discriminators,
    sourcesSearched,
    mechanismNotes,
    externalDependency,
    meshExonerated,
    leads,
    evidenceAssessment,
    variant,
    modeInference,
    podInference,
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
    const ce = cause.changeEvent;
    const ev = ce.kind === "revision" ? (ce.source === "git" || ce.source === "gitops" ? `commit ${ce.commitSha}` : `${ce.source.replace(/_/g, " ")} event ${ce.commitSha} in ${ce.repository}, outside Git`) : ce.description;
    return `${n} failing attempts are ${m.label.toLowerCase()} (${m.signal.split(";")[0]}). Cause: ${cause.objectKind}/${cause.objectName} ${cause.field} ${cause.previousValue} → ${cause.currentValue} (${ev}).${m.caller ? ` ${m.caller} is the symptom, not the cause.` : ""}`;
  }
  if (kind === "external" && upstream) {
    const amp = amplifiers.length ? ` ${amplifiers[0].revision.objectKind}/${amplifiers[0].revision.objectName} ${amplifiers[0].revision.field} amplifies it.` : "";
    return `${n} failing attempts are genuine errors from ${upstream}, reported by both caller and callee. No mesh configuration change explains them.${amp} Needs ${upstream}'s owner.`;
  }
  return `Cannot attribute ${n} failing attempts (${m.label.toLowerCase()}): ${missing.join("; ") || "evidence insufficient"}. Requesting human review.`;
}

// ---------------------------------------------------------------------------------------------------------
// Part II helpers (Section 21 I–P). Each returns words a reviewer can check against the cited records.

const n0 = (x: number) => x.toLocaleString("en-US");
const minutesTxt = (m: number) => (Math.abs(m) >= 120 ? `${(m / 60).toFixed(1)} h` : `${Math.round(m)} min`);

/** Add the reporter-split and saturation series to the evidence bundle (ids that exist in the inputs only). */
function addDiscriminatingEvidence(ev: EvidenceBundle, metrics: MetricSample[], mode: FailureMode, split: ReporterSplit | null, saturation: SaturationSignal[]) {
  const have = new Set(ev.metrics.map((m) => m.id));
  const byId = new Map(metrics.map((m) => [m.id, m]));
  if (split && ["pool_overflow", "upstream_error", "host_ejection", "deadline_exceeded", "retries_exhausted"].includes(mode)) {
    for (const id of split.metricIds) {
      const m = byId.get(id);
      if (!m || have.has(id)) continue;
      have.add(id);
      ev.metrics.push({ kind: "metric", id, why: `reporter=${m.labels.reporter} counts ${n0(m.value)} × ${m.labels.response_code ?? m.labels.status}${m.labels.response_flags && m.labels.response_flags !== "-" ? " " + m.labels.response_flags : " (no flag)"} to ${m.labels.destination_workload ?? "upstream"}` });
    }
  }
  if (mode === "upstream_error") {
    for (const s of saturation) {
      if (have.has(s.metricId)) continue;
      have.add(s.metricId);
      ev.metrics.push({ kind: "metric", id: s.metricId, why: s.text });
    }
  }
}

/** Add the series the variant readings rest on (breaker gauges, waypoint reports, ejection counts). */
function addVariantEvidence(ev: EvidenceBundle, metrics: MetricSample[], v: MechanismVariant) {
  const have = new Set(ev.metrics.map((m) => m.id));
  const byId = new Map(metrics.map((m) => [m.id, m]));
  for (const id of v.evidenceIds) {
    const m = byId.get(id);
    if (!m || have.has(id)) continue;
    have.add(id);
    const labels = ["reporter", "response_flags", "destination_pod"].map((k) => (m.labels[k] ? `${k}=${m.labels[k]}` : "")).filter(Boolean).join(" ");
    ev.metrics.push({ kind: "metric", id, why: `${m.name} = ${n0(m.value)}${labels ? ` (${labels})` : ""}: ${v.labels.join(", ") || "variant"} reading` });
  }
}

function nameDiscriminators(mode: FailureMode, upstream: string | null, split: ReporterSplit | null, ev: EvidenceBundle, spans: TraceSpan[]): Discriminator[] {
  const out: Discriminator[] = [];
  const up = upstream ?? "the upstream";
  if (split) {
    const observed = `${n0(split.source)} × 503${split.sourceFlags.length ? " " + split.sourceFlags.join("/") : " (no flag)"} at reporter=source vs ${n0(split.destination)} × 503 at reporter=destination`;
    if (split.source > 0 && split.destination === 0) {
      out.push({
        name: "503s by reporter (source vs destination sidecar)",
        observed,
        implies: `the caller's sidecar refused the calls before they reached ${up} — a configured limit (${split.sourceFlags.join("/") || "flagged"}), not an application regression in ${up}, which would show 503 at BOTH reporters`,
        evidenceIds: split.metricIds,
      });
    } else if (mode === "host_ejection" && split.destination > 0 && split.source > split.destination) {
      out.push({
        name: "503s by reporter (source vs destination sidecar)",
        observed,
        implies: `only ${n0(split.destination)} 503s were answered by ${up} itself (the burst that tripped outlier detection); the other ${n0(split.source - split.destination)} were refused in the caller's sidecar with no healthy host to send to — the ejection, not ${up}, failed them`,
        evidenceIds: split.metricIds,
      });
    } else if (split.destination > 0) {
      out.push({
        name: "503s by reporter (source vs destination sidecar)",
        observed,
        implies: `${up} itself answered 503 (seen by its own sidecar): a genuine upstream error, not a mesh limit in the caller`,
        evidenceIds: split.metricIds,
      });
    }
  }
  if (ev.orphanClientSpans.length > 0 && mode === "pool_overflow") {
    out.push({
      name: "CLIENT span without a SERVER span",
      observed: `${ev.orphanClientSpans.length} failing CLIENT span(s) to ${up} with no ${up} SERVER span`,
      implies: `the call never reached ${up}: rejected locally by the pool limit`,
      evidenceIds: ev.orphanClientSpans,
    });
  }
  const serverErr = spans.filter((s) => s.spanKind === "SERVER" && s.service === upstream && (s.statusCode ?? 0) >= 500);
  if (serverErr.length > 0 && mode === "upstream_error") {
    out.push({
      name: "SERVER span status at the upstream",
      observed: `${serverErr.length} ${up} SERVER span(s) with status ${serverErr[0].statusCode}`,
      implies: `${up} produced the error itself`,
      evidenceIds: serverErr.map((s) => s.id),
    });
  }
  return out;
}

const STANDARD_SOURCES = ["git", "gitops", "k8s_audit", "feature_flag"];

function listSourcesSearched(revisions: ConfigRevision[], candidates: RankedCandidate[], facts: PlatformFacts): SourceSearch[] {
  const fitOf = new Map(candidates.map((c) => [c.revision.id, c.fit]));
  const claimed = new Set<string>();
  const entry = (source: string, name: string, reachable: boolean | null, revs: ConfigRevision[]): SourceSearch => {
    for (const r of revs) claimed.add(r.id);
    const relevant = revs.filter((r) => (fitOf.get(r.id) ?? "none") !== "none").length;
    return {
      source,
      name,
      reachable,
      returned: revs.length,
      relevant,
      revisionIds: revs.map((r) => r.id),
      note:
        reachable === false
          ? `${name} (${source}) was unreachable: changes there are unknown, not absent`
          : revs.length === 0
            ? `searched ${name} (${source}): no change in the window`
            : `searched ${name} (${source}): ${revs.length} change(s), ${relevant} fit the mechanism`,
    };
  };
  const out: SourceSearch[] = [];
  if (facts.changeSources && facts.changeSources.length > 0) {
    for (const src of facts.changeSources) {
      const revs = revisions.filter((r) => r.source === src.source && (src.source !== "git" || r.repository === src.name) && !claimed.has(r.id));
      out.push(entry(src.source, src.name, src.reachable, revs));
    }
  } else {
    for (const source of STANDARD_SOURCES) out.push(entry(source, `${source.replace(/_/g, " ")} (change-event port)`, null, revisions.filter((r) => r.source === source)));
  }
  const rest = revisions.filter((r) => !claimed.has(r.id));
  for (const source of [...new Set(rest.map((r) => r.source))]) {
    const revs = rest.filter((r) => r.source === source);
    const e = entry(source, [...new Set(revs.map((r) => r.repository))].join(", "), null, revs);
    e.note += " (not in the declared source inventory)";
    out.push(e);
  }
  return out;
}

function ruleOutCandidates(candidates: RankedCandidate[], cause: RankedCandidate | null, evaluationMs: number, split: ReporterSplit | null): RuledOut[] {
  const out: RuledOut[] = [];
  const latest = Math.max(...candidates.map((c) => c.revision.committedAtMs));
  for (const c of candidates) {
    if (c === cause || c.fit === "direct") continue;
    const r = c.revision;
    const ago = (evaluationMs - r.committedAtMs) / 60_000;
    const recent = r.committedAtMs === latest && candidates.length > 1;
    const moreRecentThanCause = cause && r.committedAtMs > cause.revision.committedAtMs;
    if (c.fit === "none") {
      out.push({
        alternative: `${r.objectKind}/${r.objectName} ${r.field} ${r.previousValue} → ${r.currentValue} (${r.source}, ${minutesTxt(ago)} before evaluation${recent ? ", the most recent change" : ""})`,
        reason: `${c.fitReason}${moreRecentThanCause ? ". Being more recent than the cause does not make it the cause: attribution is by mechanism, not recency" : ""}`,
      });
    } else if (c.fit === "possible" && cause) {
      out.push({
        alternative: `${r.objectKind}/${r.objectName} ${r.field} (${r.source}) as the cause`,
        reason: `ranked #${c.rank}, below ${cause.revision.objectKind}/${cause.revision.objectName}: ${c.fitReason}`,
      });
    }
  }
  void split;
  return out;
}

/** Why the limit binds when it does: pinned at the new value; delayed until load rose (scenario J). */
function explainBinding(c: RankedCandidate, metrics: MetricSample[], onsetMs: number): string[] {
  const notes: string[] = [];
  const r = c.revision;
  const newVal = Number(r.currentValue);
  if (Number.isFinite(newVal) && /connectionPool|maxConnections|pool/i.test(r.field)) {
    const pinned = metrics.find((m) => /cx_active|connections_active|active_connections/.test(m.name) && m.value === newVal);
    if (pinned) notes.push(`${pinned.name} peaks at ${n0(pinned.value)} = the new ${r.field.split(".").pop()} (${pinned.id}): the limit is binding.`);
  }
  const delay = c.timing.minutesBeforeOnset;
  if (delay >= 30) {
    notes.push(`Delayed effect: the change took effect ${minutesTxt(delay)} before the first failure; attribution follows the mechanism, not the most recent commit.`);
    const quiet = metrics.filter((m) => /pending_overflow|cx_overflow/.test(m.name) && m.value === 0 && m.windowEndMs <= onsetMs && m.windowStartMs >= c.timing.effectiveAtMs - 60_000);
    for (const q of quiet) notes.push(`${q.name} was 0 from ${new Date(q.windowStartMs).toISOString()} to ${new Date(q.windowEndMs).toISOString()} (${q.id}): the new limit did not bind at the lower load of that period.`);
    const rates = metrics
      .filter((m) => /rq_rate|request_rate|requests_per_second/.test(m.name) && m.windowEndMs <= onsetMs + 60_000)
      .sort((a, b) => a.windowStartMs - b.windowStartMs);
    if (rates.length >= 2) notes.push(`Load to the upstream rose ${rates.map((m) => n0(m.value)).join(" → ")} ${rates[0].labels.unit ?? ""} toward the peak (${rates.map((m) => m.id).join(", ")}): the limit binds only once load exceeds it.`.replace("  ", " "));
  }
  return notes;
}

function findBlindSpots(
  input: AttributionInput,
  mode: FailureMode,
  onsetMs: number,
  flagsUnavailable: boolean,
  failing: number,
): { blindSpots: string[]; leads: string[] } {
  const blind: string[] = [];
  const leads: string[] = [];
  const t = input.facts.telemetry;
  if (input.spans.length === 0) {
    const why = t
      ? ` — head sampling at ${t.traceSamplingRate !== undefined ? `${t.traceSamplingRate * 100}%` : "an unknown rate"}, ${t.errorTracesKept ?? "unknown"} error trace(s) kept${t.tailSampling === false ? ", no tail sampling" : ""}`
      : " (sampled out or not exported)";
    blind.push(`trace spans: none for any failing request${why}`);
  }
  if (flagsUnavailable) {
    blind.push(`response flags: the access log format (${t?.accessLogFormat}) records no %RESPONSE_FLAGS%, so ${n0(failing)} bare 503s cannot be told apart as UO / UH / UT / genuine`);
  }
  const hasOverflow = input.metrics.some((m) => /upstream_rq_pending_overflow|upstream_cx_overflow/.test(m.name));
  if (!hasOverflow && (t?.envoyClusterStats !== undefined || mode === "pool_overflow")) {
    blind.push(`pending-overflow counters (upstream_rq_pending_overflow, upstream_cx_overflow): not exported${t?.envoyClusterStats ? ` — Envoy cluster stats ${t.envoyClusterStats}` : ""}`);
  }
  const gaps = [...(input.facts.scrapeGaps ?? [])];
  for (const m of input.metrics) if (m.name === "up" && m.value === 0) gaps.push({ job: m.labels.job ?? "scrape", fromMs: m.windowStartMs, toMs: m.windowEndMs });
  const seen = new Set<string>();
  for (const g of gaps) {
    const key = `${g.job}-${g.fromMs}-${g.toMs}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (g.toMs >= onsetMs - 30 * 60_000 && g.fromMs <= onsetMs + 5 * 60_000) {
      blind.push(`metrics: scrape gap on ${g.job} from ${new Date(g.fromMs).toISOString()} to ${new Date(g.toMs).toISOString()} covers the change window and the onset — no samples, not zero`);
    }
  }
  const gh = input.facts.gitHistory;
  if (gh?.forcePushDetected) {
    blind.push(`the change commit: ${gh.repository}${gh.ref ? ` ${gh.ref}` : ""} was force-pushed${gh.forcePushAtMs ? ` at ${new Date(gh.forcePushAtMs).toISOString()}` : ""}; ${gh.unreachableCommits ?? "some"} commit(s) unreachable, so the change that set the live value cannot be read from Git`);
  }
  for (const live of input.facts.liveState ?? []) {
    const [kind, name] = live.object.split("/");
    const revs = input.revisions.filter((r) => r.objectKind === kind && r.objectName === name && r.field === live.field).sort((a, b) => b.committedAtMs - a.committedAtMs);
    const gitVal = revs[0]?.currentValue;
    if (gitVal !== undefined && gitVal !== live.value) {
      leads.push(`live ${live.object} ${live.field} = ${live.value} but Git's latest revision (${revs[0].id}) says ${gitVal}: drift changed outside Git or in a rewritten commit — a lead to confirm, not a cause`);
    }
  }
  return { blindSpots: blind, leads };
}

function describeDependency(service: string, saturation: SaturationSignal[], logs: LogLine[]): ExternalDependency | null {
  const own = saturation.filter((s) => s.service === service);
  const log = logs.find((l) => l.service === service && /pool|connection is not available|exhausted|queue full/i.test(l.message));
  if (own.length === 0 && !log) return null;
  const names = own.map((s) => s.name).join(" ");
  const resource = /db_|database|hikari/i.test(names + (log?.message ?? ""))
    ? "database connection pool"
    : /queue/i.test(names + (log?.message ?? ""))
      ? "worker queue"
      : "connection pool";
  return {
    service,
    resource,
    detail: [...own.map((s) => s.text.replace(`${service}: `, "")), ...(log ? [`log ${log.id}: ${log.message.length > 100 ? log.message.slice(0, 97) + "…" : log.message}`] : [])].join("; "),
    evidenceIds: [...own.map((s) => s.metricId), ...(log ? [log.id] : [])],
  };
}
