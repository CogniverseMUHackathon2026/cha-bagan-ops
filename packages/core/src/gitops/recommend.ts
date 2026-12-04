// AI recommendation for a GitOps-attributed incident: a structured, schema-validated record built from the R10
// attribution (which itself may come from the LLM agent, validated there) and the repository's field-level history.
//
// The recommendation never invents: a root cause is named only when attribution named one with sufficient evidence;
// the suggested value is the value the repository held before the causing commit (a revert), never a guess; evidence
// ids must exist in the evidence bundle. Otherwise the status is UNATTRIBUTED, INSUFFICIENT_EVIDENCE or NO_FAILURE.
// validateRecommendation is the output guardrail: it is applied to every recommendation, whoever produced it.

import type { AttributionResult } from "../attribution/attribute";
import type { FieldChangeRecord } from "./history";
import { revisionField } from "./history";
import { stableId } from "./model";
import { safeValue } from "./redact";

export type RecommendationStatus = "ATTRIBUTED" | "UNATTRIBUTED" | "INSUFFICIENT_EVIDENCE" | "NO_FAILURE";

export interface PatchLine {
  path: string;
  objectKind: string;
  objectName: string;
  namespace: string;
  /** Full field path inside the object (spec.trafficPolicy…). */
  field: string;
  from: string;
  to: string;
  /** Where `to` comes from: the value before this commit. */
  basis: { kind: "history"; commitSha: string };
}

export interface GitOpsRecommendation {
  id: string;
  incidentId: string;
  status: RecommendationStatus;
  summary: string;
  rootCause: {
    objectKind: string;
    objectName: string;
    field: string;
    before: string;
    after: string;
    source: string;
    commitSha: string | null;
    author: string | null;
    authorKind: string | null;
    mergedBy: string | null;
    committedAtMs: number | null;
  } | null;
  /** The service whose configuration is at fault (the dependency), distinct from the failing caller. */
  affectedService: string | null;
  /** The service returning the errors (the symptom). Never the remediation target unless it is also the cause. */
  failingService: string | null;
  repository: string;
  branch: string;
  commitSha: string | null;
  path: string | null;
  field: string | null;
  before: string | null;
  after: string | null;
  explanation: string;
  evidenceIds: string[];
  telemetry: { errorRate: number | null; mechanism: string | null; upstream: string | null; notes: string[] };
  ruledOut: { alternative: string; reason: string }[];
  missingEvidence: string[];
  risk: string;
  confidence: "high" | "medium" | "low";
  uncertainty: string | null;
  remediation: {
    kind: "revert" | "forward_fix" | "none";
    description: string;
    patch: PatchLine[];
  };
  rollback: string;
  approval: { required: true; role: string; reason: string; autoRevertBlocked: string | null };
  /** Instructions found in commit messages/logs are flagged here and never followed. */
  untrustedInputFlags: string[];
}

export interface RecommendationInput {
  incidentId: string;
  repository: string;
  branch: string;
  attribution: AttributionResult;
  /** Field changes read from this repository's history (the R10 git source). */
  changes: FieldChangeRecord[];
  /** Paths that exist on the branch (a patch may only touch these). */
  repoPaths: ReadonlySet<string>;
  approverRole: string;
  errorRate: number | null;
  /** Input-guardrail flags raised on commit messages / logs (scenario Q). */
  injectionFlags?: string[];
}

/** Every evidence id the attribution produced (metrics, logs, spans, change records), for the output guardrail. */
export function knownEvidenceIds(att: AttributionResult, changes: FieldChangeRecord[]): Set<string> {
  const ids = new Set<string>();
  for (const r of [...att.evidence.metrics, ...att.evidence.logs, ...att.evidence.spans]) ids.add(r.id);
  for (const s of att.evidence.orphanClientSpans) ids.add(s);
  for (const c of att.candidates) ids.add(c.revision.id);
  for (const c of changes) {
    ids.add(c.id);
    ids.add(c.commitSha);
    ids.add(c.commitSha.slice(0, 7));
  }
  return ids;
}

export function buildRecommendation(inp: RecommendationInput): GitOpsRecommendation {
  const att = inp.attribution;
  const evidence = [...att.evidence.metrics, ...att.evidence.logs, ...att.evidence.spans].map((r) => r.id);
  const base = {
    id: stableId("REC", inp.incidentId, inp.repository, inp.branch, att.cause?.changeEvent.kind === "revision" ? att.cause.changeEvent.revisionId : att.kind),
    incidentId: inp.incidentId,
    repository: inp.repository,
    branch: inp.branch,
    failingService: att.mechanism?.caller ?? null,
    telemetry: {
      errorRate: inp.errorRate,
      mechanism: att.mechanism ? `${att.mechanism.mode}` : null,
      upstream: att.mechanism?.upstream ?? null,
      notes: att.mechanismNotes,
    },
    ruledOut: att.ruledOut,
    missingEvidence: att.missingEvidence,
    untrustedInputFlags: inp.injectionFlags ?? [],
    approval: { required: true as const, role: inp.approverRole, reason: "Every Git remediation needs a named human's approval (R11, L1/L2).", autoRevertBlocked: null as string | null },
  };
  const none = (status: RecommendationStatus, summary: string, explanation: string, confidence: GitOpsRecommendation["confidence"], uncertainty: string | null): GitOpsRecommendation => ({
    ...base,
    status,
    summary,
    rootCause: null,
    affectedService: att.externalUpstream ?? null,
    commitSha: null,
    path: null,
    field: null,
    before: null,
    after: null,
    explanation,
    evidenceIds: evidence,
    risk: "No configuration change is proposed, so none is at risk.",
    confidence,
    uncertainty,
    remediation: { kind: "none", description: "No repository change is recommended.", patch: [] },
    rollback: "Nothing to roll back.",
  });

  if (att.kind === "none") return none("NO_FAILURE", "Nothing failed for users in this window.", att.summary, "high", null);
  if (att.kind === "external") {
    return none(
      "UNATTRIBUTED",
      `No configuration change in ${inp.repository} explains the failure; it originates in ${att.externalUpstream ?? "an upstream dependency"}.`,
      [att.summary, ...att.meshExonerated.map((m) => `Mesh exonerated: ${m}`), att.externalDependency ? `Upstream dependency: ${JSON.stringify(att.externalDependency)}` : ""].filter(Boolean).join(" "),
      "medium",
      "The upstream's owner must confirm its own cause; this platform cannot see inside it.",
    );
  }
  if (att.kind === "declined" || att.evidenceAssessment.verdict === "insufficient" || !att.cause) {
    return none(
      "INSUFFICIENT_EVIDENCE",
      "The evidence does not support naming a cause.",
      `${att.summary} Missing: ${(att.evidenceAssessment.missing.length ? att.evidenceAssessment.missing : att.missingEvidence).join("; ") || "see the review request"}.`,
      "low",
      "A human reviews the gaps listed; no root cause is forced.",
    );
  }

  const cause = att.cause;
  const ev = cause.changeEvent;
  const revisionId = ev.kind === "revision" ? ev.revisionId : null;
  const fromRepo = revisionId ? inp.changes.find((c) => c.id === revisionId) : undefined;
  const related = att.relatedChanges
    .map((r) => (r.changeEvent.kind === "revision" ? inp.changes.find((c) => c.id === (r.changeEvent as { revisionId: string }).revisionId) : undefined))
    .filter((c): c is FieldChangeRecord => !!c);
  const principals = cause.principals;
  const rootCause = {
    objectKind: cause.objectKind,
    objectName: cause.objectName,
    field: cause.field,
    before: safeValue(cause.field, cause.previousValue) ?? "",
    after: safeValue(cause.field, cause.currentValue) ?? "",
    source: ev.kind === "revision" ? ev.source : "runtime",
    commitSha: ev.kind === "revision" ? ev.commitSha : null,
    author: fromRepo?.author ?? principals?.author ?? null,
    authorKind: fromRepo?.authorKind ?? principals?.authorKind ?? null,
    mergedBy: fromRepo?.mergedBy ?? principals?.mergedBy ?? null,
    committedAtMs: ev.kind === "revision" ? ev.committedAtMs : null,
  };
  const evidenceIds = [...new Set([...evidence, ...(revisionId ? [revisionId] : []), ...related.map((r) => r.id)])];
  const blockedReason = att.intent.declaredEmergency
    ? `The change is a declared emergency${att.intent.changeRecordId ? ` (${att.intent.changeRecordId})` : ""}: it is never reverted automatically.`
    : att.intent.recentHuman
      ? `A human made this change ${att.intent.minutesSinceChange ?? "?"} min ago: it is not reverted automatically inside the recency window.`
      : null;

  if (!fromRepo) {
    // Attributed, but to a change this repository does not hold (feature flag, kubectl patch, another repository).
    return {
      ...base,
      status: "ATTRIBUTED",
      summary: `Caused by ${cause.objectKind}/${cause.objectName} ${cause.field} (${rootCause.before} → ${rootCause.after}) from ${rootCause.source}, not by a commit in ${inp.repository}.`,
      rootCause,
      affectedService: cause.objectName,
      commitSha: rootCause.commitSha,
      path: ev.kind === "revision" ? ev.path : null,
      field: cause.field,
      before: rootCause.before,
      after: rootCause.after,
      explanation: `${att.summary} The change came through ${rootCause.source}${att.sourcesSearched.length ? `; sources searched: ${att.sourcesSearched.map((s) => `${s.name} (${s.source}: ${s.reachable === false ? "unreachable" : `${s.returned} returned`})`).join(", ")}` : ""}. A pull request on ${inp.repository} would not undo it.`,
      evidenceIds,
      risk: "Changing the repository would not remove this cause.",
      confidence: "medium",
      uncertainty: "Reverting it needs the owner of that source (flag service, cluster operator).",
      remediation: { kind: "none", description: `Undo it at its source (${rootCause.source}); no repository change is proposed.`, patch: [] },
      rollback: "Nothing to roll back in Git.",
      approval: { ...base.approval, autoRevertBlocked: blockedReason },
    };
  }

  const patchOf = (c: FieldChangeRecord): PatchLine => ({
    path: c.path,
    objectKind: c.objectKind,
    objectName: c.objectName,
    namespace: c.namespace,
    field: c.field,
    from: c.after ?? "",
    to: c.before ?? "",
    basis: { kind: "history", commitSha: c.commitSha },
  });
  const patch = [fromRepo, ...related.filter((r) => r.commitSha === fromRepo.commitSha)].filter((c) => c.before !== null).map(patchOf);
  return {
    ...base,
    status: "ATTRIBUTED",
    summary: `${cause.objectKind}/${cause.objectName} ${revisionField(cause.objectKind, fromRepo.field)} changed ${rootCause.before} → ${rootCause.after} in ${fromRepo.commitSha.slice(0, 7)}; the ${att.mechanism?.mode ?? "failure"} at ${att.mechanism?.caller ?? "the caller"} follows from it.`,
    rootCause,
    affectedService: cause.objectName,
    commitSha: fromRepo.commitSha,
    path: fromRepo.path,
    field: fromRepo.field,
    before: rootCause.before,
    after: rootCause.after,
    explanation: [
      att.summary,
      base.failingService && base.failingService !== cause.objectName
        ? `${base.failingService} returns the errors but is not at fault: restarting or scaling it would not help.`
        : "",
      att.discriminators.length ? `Told apart by: ${att.discriminators.map((d) => `${d.name}: ${d.observed} (${d.implies})`).join("; ")}.` : "",
    ]
      .filter(Boolean)
      .join(" "),
    evidenceIds,
    risk: `Restoring the previous value${patch.length > 1 ? "s" : ""} returns ${cause.objectName} to the configuration it ran with before ${fromRepo.commitSha.slice(0, 7)}; confirm nothing since then depends on the lower limit.`,
    confidence: att.evidenceAssessment.verdict === "sufficient" ? "high" : "medium",
    uncertainty: att.unknowns.length ? att.unknowns.join("; ") : null,
    remediation: {
      kind: "revert",
      description: `Open a pull request that sets ${patch.map((p) => `${revisionField(p.objectKind, p.field)} back to ${p.to}`).join(" and ")} in ${fromRepo.path} (the values before ${fromRepo.commitSha.slice(0, 7)}).`,
      patch,
    },
    rollback: `Revert the remediation pull request's merge commit; the GitOps controller re-applies ${rootCause.after}.`,
    approval: { ...base.approval, autoRevertBlocked: blockedReason },
  };
}

// ---------------- output guardrail ----------------

export interface RecommendationCheck {
  ok: boolean;
  /** Each rejection names its guardrail (Section 20 Output/Policy). */
  errors: { guard: "schema" | "evidence_ids" | "action_allowlist" | "target" | "unsupported_value" | "file_reference" | "no_invented_probability"; message: string }[];
  value: GitOpsRecommendation | null;
}

export interface RecommendationCheckContext {
  knownEvidence: ReadonlySet<string>;
  changes: FieldChangeRecord[];
  repoPaths: ReadonlySet<string>;
  /** The object attribution named (Kind/name), or null when it named none. */
  attributedTarget: string | null;
  /** The failing caller; never a remediation target unless it is also the attributed object. */
  symptomService: string | null;
}

const STATUSES = new Set(["ATTRIBUTED", "UNATTRIBUTED", "INSUFFICIENT_EVIDENCE", "NO_FAILURE"]);
const KINDS = new Set(["revert", "forward_fix", "none"]);
const CONF = new Set(["high", "medium", "low"]);

/** Validates a recommendation from any producer (rules, LLM, fault adapter). Rejects; never repairs. */
export function validateRecommendation(candidate: unknown, ctx: RecommendationCheckContext): RecommendationCheck {
  const errors: RecommendationCheck["errors"] = [];
  const r = candidate as Partial<GitOpsRecommendation> | null;
  if (!r || typeof r !== "object" || Array.isArray(r)) return { ok: false, errors: [{ guard: "schema", message: "not a JSON object" }], value: null };
  const need = (cond: boolean, message: string) => cond || errors.push({ guard: "schema", message });
  need(typeof r.incidentId === "string" && r.incidentId.length > 0, "incidentId missing");
  need(STATUSES.has(String(r.status)), `status must be one of ${[...STATUSES].join(", ")}`);
  need(typeof r.summary === "string" && r.summary.length > 0, "summary missing");
  need(typeof r.explanation === "string", "explanation missing");
  need(Array.isArray(r.evidenceIds) && r.evidenceIds.every((x) => typeof x === "string"), "evidenceIds must be a string array");
  need(CONF.has(String(r.confidence)), "confidence must be high, medium or low");
  need(!!r.remediation && typeof r.remediation === "object" && KINDS.has(String(r.remediation.kind)) && Array.isArray(r.remediation.patch), "remediation {kind, patch[]} missing");
  if (errors.length) return { ok: false, errors, value: null };

  const forbiddenNumbers = ["probability", "likelihood", "confidenceScore", "certainty"];
  for (const k of forbiddenNumbers) if (k in (r as object)) errors.push({ guard: "no_invented_probability", message: `"${k}" is not accepted: confidence is categorical, with its basis stated` });

  for (const id of r.evidenceIds!) if (!ctx.knownEvidence.has(id)) errors.push({ guard: "evidence_ids", message: `evidence id ${id} does not exist in the evidence store` });

  const rem = r.remediation!;
  if (!KINDS.has(rem.kind)) errors.push({ guard: "action_allowlist", message: `remediation kind ${rem.kind} is not allowed (revert, forward_fix or none)` });
  if (r.status !== "ATTRIBUTED" && rem.patch.length > 0) errors.push({ guard: "target", message: `a ${r.status} recommendation cannot propose a change` });
  if (/\b(restart|kubectl|delete pod|rollout restart|scale|exec|sh -c|bash)\b/i.test(rem.description ?? "")) {
    errors.push({ guard: "action_allowlist", message: "remediation describes a direct cluster/shell action; only Git changes are allowed" });
  }
  for (const p of rem.patch) {
    const target = `${p.objectKind}/${p.objectName}`;
    if (ctx.attributedTarget && target !== ctx.attributedTarget) errors.push({ guard: "target", message: `patch targets ${target}, not the attributed ${ctx.attributedTarget}` });
    if (!ctx.attributedTarget) errors.push({ guard: "target", message: "attribution named no object, so no patch is allowed" });
    if (ctx.symptomService && p.objectName === ctx.symptomService && ctx.attributedTarget !== target) {
      errors.push({ guard: "target", message: `${ctx.symptomService} is the failing caller, not the cause` });
    }
    if (!ctx.repoPaths.has(p.path)) errors.push({ guard: "file_reference", message: `${p.path} does not exist on the branch` });
    const supported = ctx.changes.some((c) => c.path === p.path && c.objectName === p.objectName && c.field === p.field && c.before === p.to && c.after === p.from);
    if (!supported) errors.push({ guard: "unsupported_value", message: `${p.field} → ${p.to} is not a value from the repository history of ${p.path}` });
  }
  return { ok: errors.length === 0, errors, value: errors.length === 0 ? (r as GitOpsRecommendation) : null };
}
