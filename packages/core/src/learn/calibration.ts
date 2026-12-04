// R14 calibration: how often a named cause is right (attribution precision), how often the platform abstains
// when it should (correct-abstention rate), and whether every cited evidence id resolves to a real record
// (evidence-path validity). Outcomes and ground truth are plain data; ground truth is never read from code.

import type { AttributionResult } from "../attribution/attribute";

export type DecisionKind = "attributed" | "external" | "declined" | "none";

export interface CauseRef {
  objectKind: string;
  objectName: string;
  field?: string;
}

export interface ScenarioOutcome {
  scenarioId: string;
  decision: DecisionKind;
  cause: CauseRef | null;
  externalUpstream: string | null;
  /** Evidence ids cited for the decision, by kind. */
  cited: { metrics: string[]; logs: string[]; spans: string[] };
  /** Ids that exist in the observation store for this scenario/run. */
  known: { metrics: string[]; logs: string[]; spans: string[] };
}

export interface GroundTruth {
  scenarioId: string;
  expected: "attribute" | "external" | "abstain" | "no_failure";
  cause?: CauseRef;
  upstream?: string;
}

export interface CaseScore {
  scenarioId: string;
  expected: GroundTruth["expected"];
  decision: DecisionKind;
  verdict: "correct" | "wrong_cause" | "false_claim" | "correct_abstention" | "missed_attribution" | "no_truth";
  validIds: number;
  citedIds: number;
  completePath: boolean;
  invalidIds: string[];
  explanation: string;
}

export interface Ratio {
  value: number | null;
  numerator: number;
  denominator: number;
  explanation: string;
}

export interface CalibrationReport {
  cases: CaseScore[];
  attributionPrecision: Ratio;
  correctAbstentionRate: Ratio;
  /** Share of abstentions that were unnecessary (truth had a supportable cause). */
  overAbstentionRate: Ratio;
  evidencePathValidity: Ratio;
  completeEvidencePaths: Ratio;
  summary: string;
}

const ratio = (num: number, den: number, what: string): Ratio => ({
  value: den > 0 ? num / den : null,
  numerator: num,
  denominator: den,
  explanation: den > 0 ? `${num}/${den} ${what} = ${((num / den) * 100).toFixed(1)}%` : `no ${what.split(" ").pop()} to score`,
});

function sameCause(a: CauseRef | null, b: CauseRef | undefined): boolean {
  if (!a || !b) return false;
  return a.objectKind === b.objectKind && a.objectName === b.objectName && (!b.field || a.field === b.field);
}

/** Build a scenario outcome from an attribution result and the ids the store holds. */
export function outcomeFromAttribution(
  scenarioId: string,
  att: AttributionResult,
  known: { metrics: { id: string }[]; logs: { id: string }[]; spans: { id: string }[] },
): ScenarioOutcome {
  return {
    scenarioId,
    decision: att.kind,
    cause: att.cause ? { objectKind: att.cause.objectKind, objectName: att.cause.objectName, field: att.cause.field } : null,
    externalUpstream: att.externalUpstream,
    cited: { metrics: att.evidence.metrics.map((e) => e.id), logs: att.evidence.logs.map((e) => e.id), spans: att.evidence.spans.map((e) => e.id) },
    known: { metrics: known.metrics.map((m) => m.id), logs: known.logs.map((l) => l.id), spans: known.spans.map((s) => s.id) },
  };
}

export function measureCalibration(outcomes: ScenarioOutcome[], truth: GroundTruth[]): CalibrationReport {
  const byId = new Map(truth.map((t) => [t.scenarioId, t]));
  const cases: CaseScore[] = [];
  let claims = 0;
  let correctClaims = 0;
  let shouldAbstain = 0;
  let abstainedCorrectly = 0;
  let abstentions = 0;
  let unnecessary = 0;
  let cited = 0;
  let valid = 0;
  let claimCases = 0;
  let complete = 0;

  for (const o of outcomes) {
    const t = byId.get(o.scenarioId);
    const known = { metrics: new Set(o.known.metrics), logs: new Set(o.known.logs), spans: new Set(o.known.spans) };
    const invalid: string[] = [];
    let v = 0;
    let c = 0;
    for (const k of ["metrics", "logs", "spans"] as const) {
      for (const id of o.cited[k]) {
        c++;
        if (known[k].has(id)) v++;
        else invalid.push(id);
      }
    }
    const claim = o.decision === "attributed" || o.decision === "external";
    const hasKind = (k: "metrics" | "logs" | "spans") => o.cited[k].some((id) => known[k].has(id));
    const completePath = claim && hasKind("metrics") && hasKind("logs") && hasKind("spans");
    if (claim) {
      claimCases++;
      if (completePath) complete++;
      cited += c;
      valid += v;
    }
    if (o.decision === "declined") abstentions++;

    let verdict: CaseScore["verdict"];
    let explanation: string;
    if (!t) {
      verdict = "no_truth";
      explanation = "no ground truth supplied for this scenario; not scored";
    } else if (claim) {
      claims++;
      const right =
        (t.expected === "attribute" && o.decision === "attributed" && sameCause(o.cause, t.cause)) ||
        (t.expected === "external" && o.decision === "external" && o.externalUpstream === t.upstream);
      if (right) {
        correctClaims++;
        verdict = "correct";
        explanation = `named ${o.decision === "external" ? `upstream ${o.externalUpstream}` : `${o.cause!.objectKind}/${o.cause!.objectName}`} as expected`;
      } else if (t.expected === "attribute" || t.expected === "external") {
        verdict = "wrong_cause";
        explanation = `named ${o.cause ? `${o.cause.objectKind}/${o.cause.objectName} ${o.cause.field ?? ""}` : `upstream ${o.externalUpstream}`}, truth is ${t.cause ? `${t.cause.objectKind}/${t.cause.objectName}` : `upstream ${t.upstream}`}`;
      } else {
        verdict = "false_claim";
        explanation = `claimed a cause where the truth is "${t.expected}"`;
      }
      if (t.expected === "abstain") shouldAbstain++;
    } else {
      if (t.expected === "abstain") {
        shouldAbstain++;
        if (o.decision === "declined") {
          abstainedCorrectly++;
          verdict = "correct_abstention";
          explanation = "declined where the evidence is genuinely insufficient";
        } else {
          verdict = "no_truth";
          explanation = `decision "${o.decision}" on an abstain case`;
        }
      } else if (t.expected === "no_failure") {
        verdict = o.decision === "none" ? "correct" : "false_claim";
        explanation = o.decision === "none" ? "no failure, nothing attributed" : "abstained on a case with no failure";
      } else {
        unnecessary++;
        verdict = "missed_attribution";
        explanation = `abstained, but the truth names ${t.cause ? `${t.cause.objectKind}/${t.cause.objectName}` : `upstream ${t.upstream}`}`;
      }
    }
    cases.push({ scenarioId: o.scenarioId, expected: t?.expected ?? "abstain", decision: o.decision, verdict, validIds: v, citedIds: c, completePath, invalidIds: invalid, explanation });
  }

  const attributionPrecision = ratio(correctClaims, claims, "claims correct");
  const correctAbstentionRate = ratio(abstainedCorrectly, shouldAbstain, "insufficient-evidence cases abstained");
  const overAbstentionRate = ratio(unnecessary, abstentions, "abstentions unnecessary");
  const evidencePathValidity = ratio(valid, cited, "cited evidence ids resolve to a stored record");
  const completeEvidencePaths = ratio(complete, claimCases, "claims cite a metric, a log and a span");
  return {
    cases,
    attributionPrecision,
    correctAbstentionRate,
    overAbstentionRate,
    evidencePathValidity,
    completeEvidencePaths,
    summary: [
      `Attribution precision: ${attributionPrecision.explanation}`,
      `Correct-abstention rate: ${correctAbstentionRate.explanation}`,
      `Over-abstention: ${overAbstentionRate.explanation}`,
      `Evidence-path validity: ${evidencePathValidity.explanation}`,
      `Complete evidence paths: ${completeEvidencePaths.explanation}`,
    ].join("\n"),
  };
}

/**
 * Parse the judges' ground-truth file (Section 21: "calibration ground truth is withheld"). The platform derives no
 * truth of its own: this is the only way truth enters calibration. Shape: `{ "truth": [GroundTruth, ...] }` (or the
 * bare array). Throws on anything it cannot read exactly, so a bad file scores nothing instead of something guessed.
 */
export function parseGroundTruth(raw: unknown): GroundTruth[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? (raw as { truth?: unknown }).truth : undefined;
  if (!Array.isArray(list)) throw new Error('ground truth must be a list, or an object with a "truth" list');
  const str = (v: unknown) => typeof v === "string" && v.trim() !== "";
  const seen = new Set<string>();
  return list.map((e, i) => {
    const o = e as Record<string, unknown>;
    const at = `truth[${i}]`;
    if (!o || typeof o !== "object") throw new Error(`${at} is not an object`);
    if (!str(o.scenarioId)) throw new Error(`${at}.scenarioId is missing`);
    const scenarioId = String(o.scenarioId);
    if (seen.has(scenarioId)) throw new Error(`${at}: scenario ${scenarioId} appears twice`);
    seen.add(scenarioId);
    const expected = o.expected;
    if (expected !== "attribute" && expected !== "external" && expected !== "abstain" && expected !== "no_failure") {
      throw new Error(`${at}.expected "${String(expected)}" is not one of attribute, external, abstain, no_failure`);
    }
    const t: GroundTruth = { scenarioId, expected };
    if (expected === "attribute") {
      const c = o.cause as Record<string, unknown> | undefined;
      if (!c || !str(c.objectKind) || !str(c.objectName)) throw new Error(`${at}: "attribute" needs cause.objectKind and cause.objectName`);
      if (c.field !== undefined && !str(c.field)) throw new Error(`${at}.cause.field must be a non-empty string when given`);
      t.cause = { objectKind: String(c.objectKind), objectName: String(c.objectName), ...(c.field !== undefined ? { field: String(c.field) } : {}) };
    }
    if (expected === "external") {
      if (!str(o.upstream)) throw new Error(`${at}: "external" needs upstream`);
      t.upstream = String(o.upstream);
    }
    return t;
  });
}
