// R11 "Revert conflict resolved as a field-level change". Reverting the causing commit is only safe when no later
// commit touched the same lines. When one did (same field, or a neighbouring field in the same YAML block, which
// lands in the same diff hunk), `git revert` conflicts — and resolving that conflict by hand is exactly the blind
// step the platform must not take. Instead it proposes a FORWARD-FIX: a new commit on top of HEAD that sets only
// the causing field(s) back, keeps every later change, and goes through approval and CI like any other PR.
// Pure: works on change events (ConfigRevision) and, optionally, a dry-run answer from the Git adapter.

import type { ConfigRevision } from "../types";
import type { SagaStep, StepResult } from "./saga";
import { LADDER, type ProposedAction } from "./types";

export interface CausingField {
  revisionId: string;
  field: string;
  /** Value the causing commit introduced. */
  badValue: string;
  /** Value before the causing commit: what the fix restores. */
  restoreTo: string;
}

export interface LaterCommit {
  commitSha: string;
  revisionIds: string[];
  fields: { field: string; from: string; to: string }[];
  author: string;
  committedAtMs: number;
  message: string;
}

export type ConflictKind = "same_field" | "same_block";

export interface RevertConflict {
  kind: ConflictKind;
  causingField: string;
  laterCommitSha: string;
  laterRevisionId: string;
  laterField: string;
  laterFrom: string;
  laterTo: string;
  reason: string;
}

export interface ForwardFixChange {
  field: string;
  /** Value at Git HEAD now. */
  from: string;
  to: string;
}

export interface ForwardFixPatch {
  repository: string;
  path: string;
  objectKind: string;
  objectName: string;
  /** The commit the patch is based on (newest commit touching the file), not the causing commit. */
  baseCommit: string;
  forwardFixOf: string;
  changes: ForwardFixChange[];
  /** Later changes the patch deliberately keeps. */
  preserved: { field: string; value: string; commitSha: string }[];
  /** Fields the causing commit changed that are NOT causes and are left alone (a whole-commit revert would undo them). */
  untouched: { field: string; value: string }[];
  title: string;
  body: string;
}

export interface RevertAnalysis {
  causeCommit: string;
  repository: string;
  path: string;
  objectRef: string;
  causingFields: CausingField[];
  laterCommits: LaterCommit[];
  conflicts: RevertConflict[];
  /** Would `git revert <cause>` apply cleanly? */
  revertApplies: boolean;
  /** commit_revert: no later change in the way; field_forward_fix: revert conflicts, patch only the causing field(s). */
  strategy: "commit_revert" | "field_forward_fix";
  /** Git HEAD value of every field of the object the history shows. */
  headValues: Record<string, string>;
  patch: ForwardFixPatch;
  /** Points a human must decide before approving (e.g. a later commit changed the causing field itself). */
  decisions: string[];
  explanation: string[];
  /** Field-level and forward-fix PRs always need a named human (Section 20: every R11 Git remediation is L1). */
  requiresApproval: true;
}

export interface RevertAnalysisInput {
  /** The attributed cause revision. */
  cause: ConfigRevision;
  /** Other fields of the same commit that fit the same mechanism (AttributionResult.relatedChanges). */
  relatedCauseIds?: string[];
  /** Every change event known for the window (any source; only Git/GitOps history of the same file is used). */
  revisions: ConfigRevision[];
}

const parent = (field: string) => field.split(".").slice(0, -1).join(".");
const gitLike = (r: ConfigRevision) => r.source === "git" || r.source === "gitops";
const when = (r: ConfigRevision) => r.mergedAtMs ?? r.committedAtMs;

export function analyseRevert(input: RevertAnalysisInput): RevertAnalysis {
  const { cause } = input;
  const sameFile = input.revisions.filter((r) => gitLike(r) && r.repository === cause.repository && r.path === cause.path);
  const causeCommit = sameFile.filter((r) => r.commitSha === cause.commitSha);
  const related = new Set([cause.id, ...(input.relatedCauseIds ?? [])]);
  const causing: CausingField[] = causeCommit
    .filter((r) => related.has(r.id))
    .map((r) => ({ revisionId: r.id, field: r.field, badValue: r.currentValue, restoreTo: r.previousValue }));
  const nonCausing = causeCommit.filter((r) => !related.has(r.id));

  // HEAD of the file: newest Git value of every field.
  const head: Record<string, { value: string; sha: string; at: number }> = {};
  for (const r of [...sameFile].sort((a, b) => when(a) - when(b))) head[r.field] = { value: r.currentValue, sha: r.commitSha, at: when(r) };
  const headValues = Object.fromEntries(Object.entries(head).map(([f, v]) => [f, v.value]));

  const causeAt = when(cause);
  const laterRevs = sameFile.filter((r) => r.commitSha !== cause.commitSha && when(r) > causeAt).sort((a, b) => when(a) - when(b));
  const laterCommits: LaterCommit[] = [];
  for (const r of laterRevs) {
    let c = laterCommits.find((x) => x.commitSha === r.commitSha);
    if (!c) {
      c = { commitSha: r.commitSha, revisionIds: [], fields: [], author: r.author, committedAtMs: r.committedAtMs, message: r.message };
      laterCommits.push(c);
    }
    c.revisionIds.push(r.id);
    c.fields.push({ field: r.field, from: r.previousValue, to: r.currentValue });
  }

  // A revert touches every line the causing commit changed (causing or not); a later edit on the same line or in
  // the same YAML block lands in that hunk and makes the revert conflict.
  const revertedFields = causeCommit.map((r) => r.field);
  const conflicts: RevertConflict[] = [];
  for (const r of laterRevs) {
    for (const f of revertedFields) {
      const kind: ConflictKind | null = r.field === f ? "same_field" : parent(r.field) === parent(f) && parent(f) !== "" ? "same_block" : null;
      if (!kind) continue;
      conflicts.push({
        kind,
        causingField: f,
        laterCommitSha: r.commitSha,
        laterRevisionId: r.id,
        laterField: r.field,
        laterFrom: r.previousValue,
        laterTo: r.currentValue,
        reason:
          kind === "same_field"
            ? `${r.commitSha} (${r.author}) changed ${f} itself afterwards (${r.previousValue} → ${r.currentValue}): reverting ${cause.commitSha} would try to restore a line that no longer reads ${cause.currentValue}`
            : `${r.commitSha} (${r.author}) changed ${r.field} (${r.previousValue} → ${r.currentValue}), next to ${f} in the same ${parent(f)} block: the revert hunk no longer applies`,
      });
    }
  }
  const revertApplies = conflicts.length === 0;
  const strategy: RevertAnalysis["strategy"] = revertApplies ? "commit_revert" : "field_forward_fix";

  const decisions: string[] = [];
  const changes: ForwardFixChange[] = causing.map((c) => {
    const now = head[c.field]?.value ?? c.badValue;
    if (now !== c.badValue) {
      const by = head[c.field]?.sha ?? "a later commit";
      decisions.push(
        `${c.field} is ${now} at HEAD (set by ${by} after ${cause.commitSha} set ${c.badValue}). Restoring ${c.restoreTo} overrides that later change: confirm it was not a deliberate follow-up.`,
      );
    }
    return { field: c.field, from: now, to: c.restoreTo };
  }).filter((c) => c.from !== c.to);
  const causingSet = new Set(causing.map((c) => c.field));
  const preserved = Object.entries(head)
    .filter(([f, v]) => !causingSet.has(f) && v.sha !== cause.commitSha && v.at > causeAt)
    .map(([field, v]) => ({ field, value: v.value, commitSha: v.sha }));
  const untouched = nonCausing.map((r) => ({ field: r.field, value: head[r.field]?.value ?? r.currentValue }));
  const baseCommit = Object.values(head).sort((a, b) => b.at - a.at)[0]?.sha ?? cause.commitSha;
  const objectRef = `${cause.objectKind}/${cause.objectName}`;

  const title = revertApplies
    ? `Revert ${cause.commitSha}: restore ${causing.map((c) => `${c.field.split(".").pop()} ${c.restoreTo}`).join(", ")}`
    : `Forward-fix ${objectRef}: restore ${changes.map((c) => `${c.field.split(".").pop()} ${c.to}`).join(", ")} (revert of ${cause.commitSha} conflicts)`;
  const body = [
    `Causing change: ${cause.commitSha} by ${cause.author} — ${cause.message}`,
    ...causing.map((c) => `- ${c.field}: ${c.restoreTo} → ${c.badValue} (cause, ${c.revisionId})`),
    revertApplies
      ? "No later commit touches these lines: the commit revert applies cleanly."
      : `git revert ${cause.commitSha} conflicts:\n${conflicts.map((c) => `  - ${c.reason}`).join("\n")}\nThis PR does not resolve the conflict by hand. It is a new commit on ${baseCommit} that changes only the causing field(s):`,
    ...(!revertApplies ? changes.map((c) => `  - ${c.field}: ${c.from} → ${c.to}`) : []),
    ...(preserved.length ? [`Kept (later changes): ${preserved.map((p) => `${p.field} = ${p.value} (${p.commitSha})`).join("; ")}`] : []),
    ...(untouched.length ? [`Left alone (changed by ${cause.commitSha} but not a cause): ${untouched.map((u) => `${u.field} = ${u.value}`).join("; ")}`] : []),
    ...(decisions.length ? ["Needs a human decision:", ...decisions.map((d) => `  - ${d}`)] : []),
    "Requires approval by a named human and a green CI before merge.",
  ].join("\n");

  const explanation: string[] = [];
  explanation.push(
    laterCommits.length === 0
      ? `No commit touched ${cause.repository}/${cause.path} after ${cause.commitSha}.`
      : `${laterCommits.length} later commit(s) touched ${cause.repository}/${cause.path}: ${laterCommits.map((c) => `${c.commitSha} (${c.fields.map((f) => f.field.split(".").pop()).join(", ")})`).join("; ")}.`,
  );
  explanation.push(
    revertApplies
      ? `Reverting ${cause.commitSha} applies cleanly${laterCommits.length ? " (the later changes are in other blocks)" : ""}.`
      : `Reverting ${cause.commitSha} conflicts (${conflicts.map((c) => c.kind.replace("_", " ")).join(", ")}): the platform will not resolve a conflict blindly. It proposes a forward-fix of only ${changes.map((c) => c.field).join(", ")}, keeping ${preserved.length} later change(s).`,
  );
  if (untouched.length) explanation.push(`${untouched.length} non-causing field(s) from ${cause.commitSha} are left as they are; a whole-commit revert would have undone them.`);

  return {
    causeCommit: cause.commitSha,
    repository: cause.repository,
    path: cause.path,
    objectRef,
    causingFields: causing,
    laterCommits,
    conflicts,
    revertApplies,
    strategy,
    headValues,
    patch: {
      repository: cause.repository,
      path: cause.path,
      objectKind: cause.objectKind,
      objectName: cause.objectName,
      baseCommit,
      forwardFixOf: cause.commitSha,
      changes: revertApplies ? causing.map((c) => ({ field: c.field, from: c.badValue, to: c.restoreTo })) : changes,
      preserved,
      untouched,
      title,
      body,
    },
    decisions,
    explanation,
    requiresApproval: true,
  };
}

/** The remediation action for the analysis: a Git PR (revert or field-level forward-fix), never allowlisted. */
export function revertResolutionAction(a: RevertAnalysis, newId: () => string, constrainedService?: string): ProposedAction {
  const fields = a.patch.changes.map((c) => c.field);
  const forward = a.strategy === "field_forward_fix";
  const action: ProposedAction = {
    id: newId(),
    level: "roll_back",
    ladderIndex: LADDER.indexOf("roll_back"),
    title: a.patch.title,
    description: forward
      ? `Open a forward-fix pull request in ${a.repository} on ${a.patch.baseCommit} that sets only ${fields.join(", ")} back; reverting ${a.causeCommit} conflicts with later commits`
      : `Open a pull request in ${a.repository} reverting ${a.causeCommit}`,
    target: { kind: a.patch.objectKind, name: a.patch.objectName, field: fields[0], repository: a.repository, path: a.path },
    args: {
      object: a.objectRef,
      field: fields.join(","),
      from: a.patch.changes.map((c) => c.from).join(","),
      to: a.patch.changes.map((c) => c.to).join(","),
      ...(forward ? { forward_fix_of: a.causeCommit, base: a.patch.baseCommit } : { revert_of: a.causeCommit }),
    },
    idempotency: "idempotent",
    reversible: true,
    reversibility: forward ? "revert the forward-fix commit; the later changes stay in history" : "revert the revert; Git keeps the full history",
    blastRadius: { scope: "single_object", objects: [a.objectRef], services: [constrainedService ?? a.patch.objectName], description: `${fields.length} field(s) of ${a.objectRef}` },
    channel: "git_pr",
    allowlisted: false,
    revertsRevisionId: a.causingFields[0]?.revisionId,
    rationale: a.explanation.join(" "),
  };
  return action;
}

// ---------------------------------------------------------------------------------------------------------
// Saga: safety check → revert dry-run (conflict check) → open revert OR forward-fix PR → approval and CI → sync → verify.

export interface ConflictAwareGitPorts {
  safetyCheck(): Promise<StepResult>;
  /** Optional: ask Git whether the revert applies (adapter dry-run). The analysis is used when absent. */
  dryRunRevert?(): Promise<{ clean: boolean; detail: string }>;
  openRevertPr(): Promise<StepResult>;
  openForwardFixPr(patch: ForwardFixPatch): Promise<StepResult>;
  closePr(): Promise<StepResult>;
  awaitApprovalAndCi(): Promise<StepResult>;
  confirmSync(): Promise<StepResult>;
  reapplyPreviousRevision(): Promise<StepResult>;
  verify(): Promise<StepResult>;
}

export const CONFLICT_AWARE_SAGA_STEPS = ["safety_check", "revert_conflict_check", "open_pr", "human_approval_and_ci", "sync_confirmed", "verify"] as const;

export interface ConflictAwareContext {
  analysis: RevertAnalysis;
  /** Set by revert_conflict_check. */
  chosen?: "commit_revert" | "field_forward_fix";
}

export function conflictAwareGitSaga(p: ConflictAwareGitPorts): SagaStep<ConflictAwareContext>[] {
  return [
    { name: "safety_check", run: () => p.safetyCheck() },
    {
      name: "revert_conflict_check",
      run: async (ctx) => {
        const a = ctx.analysis;
        let clean = a.revertApplies;
        let detail = a.explanation.join(" ");
        if (p.dryRunRevert) {
          const d = await p.dryRunRevert();
          if (!d.clean) {
            clean = false;
            detail = `git revert ${a.causeCommit} dry-run: ${d.detail}`;
          }
        }
        if (clean) {
          ctx.chosen = "commit_revert";
          return { ok: true, detail: `Revert of ${a.causeCommit} applies cleanly. ${detail}` };
        }
        if (a.patch.changes.length === 0) {
          return { ok: false, detail: `Revert of ${a.causeCommit} conflicts and no field-level change remains to make (HEAD already has the old value): a human must look.` };
        }
        ctx.chosen = "field_forward_fix";
        return { ok: true, detail: `Revert conflicts; switching to a field-level forward-fix of ${a.patch.changes.map((c) => c.field).join(", ")}. ${detail}` };
      },
    },
    {
      name: "open_pr",
      run: (ctx) => (ctx.chosen === "field_forward_fix" ? p.openForwardFixPr(ctx.analysis.patch) : p.openRevertPr()),
      compensate: () => p.closePr(),
    },
    { name: "human_approval_and_ci", run: () => p.awaitApprovalAndCi() },
    { name: "sync_confirmed", run: () => p.confirmSync(), compensate: () => p.reapplyPreviousRevision() },
    { name: "verify", run: () => p.verify() },
  ];
}
