// R14 operator corrections: a human's correction on one incident is stored (port) and reused on later
// incidents with the same mechanism. Reuse is visible: every effect names the correction, who made it, on
// which incident, and what changed. A correction can re-rank candidates that fit the mechanism; it can never
// promote a change the evidence rules out (the evidence still decides what is possible).

import type { AttributionResult } from "../attribution/attribute";
import { attributedCauseFromCandidate } from "../attribution/attribute";
import type { RankedCandidate } from "../attribution/candidates";
import type { FailureMode } from "../attribution/modes";
import type { ExclusionReport } from "../slo/evaluate";

export type CorrectionKind = "attribution_corrected" | "candidate_rejected" | "exclusion_explained";

export interface CorrectionMatch {
  mode?: FailureMode;
  upstream?: string | null;
}

export interface OperatorCorrection {
  id: string;
  incidentId: string;
  kind: CorrectionKind;
  actor: { id: string; role: string };
  atMs: number;
  rationale: string;
  /** The service the incident was about (optional; lets a store answer "corrections for this service"). */
  service?: string;
  /** Where the correction applies on later incidents. */
  match: CorrectionMatch;
  /** attribution_corrected: the object the operator says is the cause for this mechanism. */
  correctCause?: { objectKind: string; objectName: string; field?: string };
  /** candidate_rejected: the object the operator says is NOT the cause for this mechanism. */
  rejected?: { objectKind: string; objectName: string; field?: string };
  /** exclusion_explained: an operator's note on an exclusion rule, shown with that rule. */
  exclusion?: { ruleId: string; note: string };
}

export interface CorrectionFilter {
  kind?: CorrectionKind;
  incidentId?: string;
  /** Corrections made on incidents about this service. */
  service?: string;
  /** Corrections naming this object (as the correct cause or as the rejected candidate). */
  object?: { objectKind?: string; objectName: string };
  /** Corrections whose match applies to this failure mode (or to any mode). */
  mode?: FailureMode;
}

/** Driven port: where corrections live (DB adapter in production; in-memory for tests and demos). Lists oldest first. */
export interface CorrectionStore {
  record(c: OperatorCorrection): Promise<OperatorCorrection>;
  list(filter?: CorrectionFilter): Promise<OperatorCorrection[]>;
}

/** The object a correction is about: its correct cause or its rejected candidate. */
export function correctionTarget(c: OperatorCorrection): { objectKind: string; objectName: string; field?: string } | undefined {
  return c.kind === "attribution_corrected" ? c.correctCause : c.kind === "candidate_rejected" ? c.rejected : undefined;
}

export function correctionMatchesFilter(c: OperatorCorrection, f: CorrectionFilter): boolean {
  const t = correctionTarget(c);
  return (
    (!f.kind || c.kind === f.kind) &&
    (!f.incidentId || c.incidentId === f.incidentId) &&
    (!f.service || c.service === f.service) &&
    (!f.mode || !c.match.mode || c.match.mode === f.mode) &&
    (!f.object || (!!t && t.objectName === f.object.objectName && (!f.object.objectKind || t.objectKind === f.object.objectKind)))
  );
}

export const CORRECTION_NEEDS_RATIONALE = "A correction needs a rationale (Section 20: recorded with person, role, time and rationale)";

export class InMemoryCorrectionStore implements CorrectionStore {
  private readonly items: OperatorCorrection[] = [];
  async record(c: OperatorCorrection): Promise<OperatorCorrection> {
    if (!c.rationale.trim()) throw new Error(CORRECTION_NEEDS_RATIONALE);
    const existing = this.items.findIndex((x) => x.id === c.id);
    if (existing >= 0) return this.items[existing]; // idempotent by id
    this.items.push({ ...c });
    return c;
  }
  async list(filter: CorrectionFilter = {}): Promise<OperatorCorrection[]> {
    return this.items.filter((c) => correctionMatchesFilter(c, filter)).sort((a, b) => a.atMs - b.atMs);
  }
}

export interface CorrectionApplication {
  correctionId: string;
  fromIncident: string;
  by: string;
  kind: CorrectionKind;
  effect: "promoted" | "demoted" | "cause_changed" | "explained" | "no_effect";
  target: string;
  before: { rank: number; cause: string | null } | null;
  after: { rank: number; cause: string | null } | null;
  explanation: string;
}

const objOf = (c: { objectKind: string; objectName: string; field?: string }) => `${c.objectKind}/${c.objectName}${c.field ? ` ${c.field}` : ""}`;
const causeTxt = (att: AttributionResult) => (att.cause ? objOf(att.cause) : att.externalUpstream ? `upstream ${att.externalUpstream}` : null);

function matches(c: OperatorCorrection, att: AttributionResult): boolean {
  const m = att.mechanism;
  if (!m) return false;
  if (c.match.mode && c.match.mode !== m.mode) return false;
  if (c.match.upstream !== undefined && c.match.upstream !== null && c.match.upstream !== m.upstream) return false;
  return true;
}

function sameObject(cand: RankedCandidate, ref: { objectKind: string; objectName: string; field?: string }): boolean {
  const r = cand.revision;
  return r.objectKind === ref.objectKind && r.objectName === ref.objectName && (!ref.field || r.field === ref.field);
}

/**
 * Apply stored corrections to a fresh attribution. Returns a new result (the input is not mutated) and the
 * list of effects, each explained. Corrections are applied oldest first.
 */
export function applyCorrections(att: AttributionResult, corrections: OperatorCorrection[]): { attribution: AttributionResult; applied: CorrectionApplication[] } {
  let candidates = att.candidates.map((c) => ({ ...c }));
  let result: AttributionResult = { ...att, candidates, unknowns: [...att.unknowns], ruledOut: [...att.ruledOut] };
  const applied: CorrectionApplication[] = [];
  const ordered = [...corrections].sort((a, b) => a.atMs - b.atMs);
  const tag = (c: OperatorCorrection) => `operator correction ${c.id} by ${c.actor.id} (${c.actor.role}) on ${c.incidentId}`;

  for (const c of ordered) {
    if (c.kind === "exclusion_explained") continue; // handled by explainExclusionsWithCorrections
    if (!matches(c, result)) continue;
    const ref = c.kind === "attribution_corrected" ? c.correctCause : c.rejected;
    if (!ref) continue;
    const idx = candidates.findIndex((x) => sameObject(x, ref));
    if (idx < 0) {
      applied.push({ correctionId: c.id, fromIncident: c.incidentId, by: c.actor.id, kind: c.kind, effect: "no_effect", target: objOf(ref), before: null, after: null, explanation: `${tag(c)} names ${objOf(ref)}, which is not a candidate in this incident; no effect.` });
      continue;
    }
    const cand = candidates[idx];
    const beforeRank = cand.rank;
    const beforeCause = causeTxt(result);
    if (c.kind === "attribution_corrected") {
      if (cand.fit === "none") {
        applied.push({
          correctionId: c.id,
          fromIncident: c.incidentId,
          by: c.actor.id,
          kind: c.kind,
          effect: "no_effect",
          target: objOf(ref),
          before: { rank: beforeRank, cause: beforeCause },
          after: { rank: beforeRank, cause: beforeCause },
          explanation: `${tag(c)} names ${objOf(ref)}, but here it does not fit the ${result.mechanism?.mode.replace(/_/g, " ")} mechanism (${cand.fitReason}); a correction cannot override the evidence, so it is not promoted.`,
        });
        continue;
      }
      candidates = [cand, ...candidates.filter((_, i) => i !== idx)].map((x, i) => ({ ...x, rank: i + 1 }));
      const top = candidates[0];
      top.fitReason = `[${tag(c)}: "${c.rationale}"] ${top.fitReason}`;
      result = { ...result, candidates };
      let effect: CorrectionApplication["effect"] = beforeRank === 1 ? "no_effect" : "promoted";
      if (top.timing.beforeOnset && result.kind !== "external" && (result.cause === null || !(result.cause.objectKind === ref.objectKind && result.cause.objectName === ref.objectName))) {
        const prev = beforeCause;
        result = {
          ...result,
          kind: "attributed",
          status: "ATTRIBUTED",
          cause: attributedCauseFromCandidate(top),
          relatedChanges: [],
          summary: `${result.summary} Re-ranked by ${tag(c)}: cause is now ${objOf(ref)}${prev ? ` (rules alone chose ${prev})` : ""}; confirm.`,
        };
        result.unknowns.push(`Cause chosen by reusing ${tag(c)} ("${c.rationale}"): an operator must confirm it applies here.`);
        if (prev) result.ruledOut.push({ alternative: `${prev} (the rules' first choice)`, reason: `ranked below ${objOf(ref)} because of ${tag(c)}` });
        effect = "cause_changed";
      }
      applied.push({
        correctionId: c.id,
        fromIncident: c.incidentId,
        by: c.actor.id,
        kind: c.kind,
        effect,
        target: objOf(ref),
        before: { rank: beforeRank, cause: beforeCause },
        after: { rank: 1, cause: causeTxt(result) },
        explanation:
          effect === "no_effect"
            ? `${tag(c)} agrees with the rules: ${objOf(ref)} already ranked first.`
            : `${tag(c)} moved ${objOf(ref)} from rank ${beforeRank} to rank 1${effect === "cause_changed" ? ` and changed the cause from ${beforeCause ?? "none"} to ${causeTxt(result)}` : ""}. Rationale: "${c.rationale}".`,
      });
    } else {
      // candidate_rejected: demote to last; if it was the cause, fall back to the next direct candidate or decline.
      candidates = [...candidates.filter((_, i) => i !== idx), { ...cand, fitReason: `[rejected by ${tag(c)}: "${c.rationale}"] ${cand.fitReason}` }].map((x, i) => ({ ...x, rank: i + 1 }));
      result = { ...result, candidates };
      let effect: CorrectionApplication["effect"] = "demoted";
      if (result.cause && result.cause.objectKind === ref.objectKind && result.cause.objectName === ref.objectName) {
        const next = candidates.find((x) => x.fit === "direct" && x.timing.beforeOnset && !sameObject(x, ref));
        result = next
          ? { ...result, cause: attributedCauseFromCandidate(next), summary: `${result.summary} ${objOf(ref)} rejected by ${tag(c)}; next candidate ${objOf(next.revision)} named instead; confirm.` }
          : { ...result, kind: "declined", status: "NEEDS_REVIEW", cause: null, relatedChanges: [], summary: `${result.summary} ${objOf(ref)} rejected by ${tag(c)} and no other change fits: declining.`, missingEvidence: [...result.missingEvidence, `a cause other than ${objOf(ref)} (rejected by ${c.actor.id})`] };
        effect = "cause_changed";
      }
      applied.push({
        correctionId: c.id,
        fromIncident: c.incidentId,
        by: c.actor.id,
        kind: c.kind,
        effect,
        target: objOf(ref),
        before: { rank: beforeRank, cause: beforeCause },
        after: { rank: candidates.length, cause: causeTxt(result) },
        explanation: `${tag(c)} rejected ${objOf(ref)}: moved from rank ${beforeRank} to ${candidates.length}${effect === "cause_changed" ? `; cause ${beforeCause} → ${causeTxt(result) ?? "declined"}` : ""}. Rationale: "${c.rationale}".`,
      });
    }
  }
  return { attribution: result, applied };
}

export interface ExplainedExclusion extends ExclusionReport {
  operatorNotes: string[];
}

/** Attach operators' notes to the exclusion rules they explained on earlier incidents. */
export function explainExclusionsWithCorrections(exclusions: ExclusionReport[], corrections: OperatorCorrection[]): { exclusions: ExplainedExclusion[]; applied: CorrectionApplication[] } {
  const applied: CorrectionApplication[] = [];
  const out = exclusions.map((e) => {
    const notes = corrections.filter((c) => c.kind === "exclusion_explained" && c.exclusion?.ruleId === e.ruleId);
    for (const c of notes) {
      applied.push({
        correctionId: c.id,
        fromIncident: c.incidentId,
        by: c.actor.id,
        kind: c.kind,
        effect: "explained",
        target: `exclusion ${e.ruleId}`,
        before: null,
        after: null,
        explanation: `Exclusion "${e.label}" (removed ${e.removed.toLocaleString("en-US")}) now carries the note from operator correction ${c.id} by ${c.actor.id} on ${c.incidentId}: "${c.exclusion!.note}".`,
      });
    }
    return { ...e, operatorNotes: notes.map((c) => `${c.exclusion!.note} — ${c.actor.id} (${c.actor.role}) on ${c.incidentId}`) };
  });
  return { exclusions: out, applied };
}
