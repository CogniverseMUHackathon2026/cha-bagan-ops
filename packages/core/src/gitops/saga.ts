// GitOps remediation (R11) as a durable state machine over the Saga steps:
//   recommendation → safety validation → fix/revert PR → human approval → CI → merge → GitOps sync → runtime verification.
// Each transition is explicit; a failure stops the saga, runs the compensation (close the PR) where one applies, and
// escalates instead of retrying (no loops). Conflict detection keeps the platform from fighting the GitOps controller
// or an automated writer: field-level conflicts at the base branch, a bot re-applying the value, live flapping under
// self-heal, and a silent regression after sync all stop the saga with a recorded reason.

import type { ConfigRevision } from "../types";
import { runSafetyChain } from "../safety/chain";
import type { ApprovalGrant, ChangeRecordRef, GateDecision, GitOpsOwnership, SafetyPolicy } from "../safety/types";
import type { AutonomyLevel } from "../safety/types";
import { digestOf, type ProposedAction } from "../remediation/types";
import type { FieldChangeRecord } from "./history";
import { revisionField } from "./history";
import type { GitOpsRecommendation, PatchLine } from "./recommend";

export type GitOpsPrState =
  | "safety_refused"
  | "pr_open"
  | "changes_requested"
  | "rejected"
  | "approved"
  | "ci_failed"
  | "ci_passed"
  | "merged"
  | "sync_failed"
  | "synced"
  | "verified"
  | "not_recovered"
  | "escalated"
  | "closed";

const T: Record<GitOpsPrState, GitOpsPrState[]> = {
  safety_refused: [],
  pr_open: ["approved", "rejected", "changes_requested", "ci_failed", "escalated", "closed"],
  changes_requested: ["pr_open", "rejected", "closed", "escalated"],
  rejected: [],
  approved: ["ci_passed", "ci_failed", "escalated", "closed", "rejected"],
  ci_failed: ["escalated", "closed"],
  ci_passed: ["merged", "escalated", "closed", "ci_failed"],
  merged: ["synced", "sync_failed", "escalated"],
  sync_failed: ["escalated"],
  synced: ["verified", "not_recovered", "escalated"],
  verified: [],
  not_recovered: ["escalated"],
  escalated: [],
  closed: [],
};

export const TERMINAL_STATES: ReadonlySet<GitOpsPrState> = new Set(Object.entries(T).filter(([, v]) => v.length === 0).map(([k]) => k as GitOpsPrState));
export const canTransition = (from: GitOpsPrState, to: GitOpsPrState) => T[from].includes(to);

export class GitOpsTransitionError extends Error {
  constructor(
    readonly from: GitOpsPrState,
    readonly to: GitOpsPrState,
  ) {
    super(`A remediation in state ${from} cannot move to ${to}`);
  }
}
export function transition(from: GitOpsPrState, to: GitOpsPrState): GitOpsPrState {
  if (!canTransition(from, to)) throw new GitOpsTransitionError(from, to);
  return to;
}

/** The exact change, as an action the safety chain can gate (channel git_pr: the controller syncs it, never fought). */
export function gitopsAction(rec: GitOpsRecommendation, repository: string): ProposedAction {
  const p = rec.remediation.patch[0];
  const args: Record<string, string> = {};
  for (const x of rec.remediation.patch) args[`${x.path}#${x.objectKind}/${x.objectName}:${x.field}`] = `${x.from}→${x.to}`;
  return {
    id: `GITOPS-${rec.id}`,
    level: "roll_back",
    ladderIndex: 4,
    title: `Revert ${p ? `${p.objectKind}/${p.objectName}` : "configuration"} through a pull request`,
    description: rec.remediation.description,
    target: p ? { kind: p.objectKind, name: p.objectName, field: revisionField(p.objectKind, p.field), repository, path: p.path } : undefined,
    args,
    idempotency: "idempotent",
    reversible: true,
    reversibility: rec.rollback,
    blastRadius: {
      scope: "single_object",
      objects: [...new Set(rec.remediation.patch.map((x) => `${x.objectKind}/${x.objectName}`))],
      services: rec.affectedService ? [rec.affectedService] : [],
      description: `${rec.remediation.patch.length} field(s) in ${new Set(rec.remediation.patch.map((x) => x.path)).size} file(s)`,
    },
    channel: "git_pr",
    allowlisted: false,
    revertsRevisionId: undefined,
    rationale: rec.summary,
  };
}

export const patchDigest = (patch: PatchLine[]) => digestOf(patch.map((p) => [p.path, p.objectKind, p.objectName, p.field, p.from, p.to]));

export interface GitOpsSafetyInput {
  rec: GitOpsRecommendation;
  repository: string;
  /** The causing revision (R10 form), so the human-recency and emergency guards see who changed it and when. */
  revision: ConfigRevision | null;
  gitops: GitOpsOwnership | null;
  changeRecords: ChangeRecordRef[];
  autonomy: AutonomyLevel;
  killSwitch: boolean;
  approval: ApprovalGrant | null;
  executedActionsLastHour: number;
  nowMs: number;
  policy: SafetyPolicy;
}

/** The safety chain (Figure 10) over the PR action. Opening a PR needs no approval; merging it does (the chain decides). */
export function gitopsSafety(i: GitOpsSafetyInput): { action: ProposedAction; digest: string; gate: GateDecision } {
  const action = gitopsAction(i.rec, i.repository);
  const digest = patchDigest(i.rec.remediation.patch);
  const gate = runSafetyChain({
    action,
    argsDigest: digest,
    targetRevision: i.revision ?? undefined,
    changeRecords: i.changeRecords,
    gitops: i.gitops,
    autonomy: i.autonomy,
    killSwitch: i.killSwitch,
    approval: i.approval,
    executedActionsLastHour: i.executedActionsLastHour,
    nowMs: i.nowMs,
    policy: i.policy,
  });
  return { action, digest, gate };
}

export interface GitConflict {
  kind: "field_moved_at_base" | "already_restored" | "automated_rewriter" | "self_heal_flapping" | "silent_regression" | "duplicate_remediation";
  /** Stop the saga (true) or proceed with a note (false: already_restored is a no-op, not a failure). */
  blocking: boolean;
  detail: string;
  owner?: string;
}

export interface ConflictInput {
  patch: PatchLine[];
  /** Field values on the base branch HEAD now (field path → value), per path#object. */
  baseValues: Record<string, string | null>;
  /** Field history (newest first) for the patched fields. */
  history: FieldChangeRecord[];
  /** Live value history for the patched fields, oldest first (from a live adapter or the simulated cluster). */
  liveHistory?: { atMs: number; value: string; by: string }[];
  controller?: { name: string; selfHeal: boolean } | null;
  /** Other open remediations on the same fields. */
  openRemediations?: { id: string; fields: string[] }[];
}

export const patchKey = (p: Pick<PatchLine, "path" | "objectKind" | "objectName" | "field">) => `${p.path}#${p.objectKind}/${p.objectName}:${p.field}`;

/** Conflicts that must stop (or no-op) a Git remediation before a PR is opened or merged. */
export function detectGitConflicts(i: ConflictInput): GitConflict[] {
  const out: GitConflict[] = [];
  for (const p of i.patch) {
    const key = patchKey(p);
    const base = i.baseValues[key];
    if (base === p.to) out.push({ kind: "already_restored", blocking: false, detail: `${p.field} is already ${p.to} on the base branch; nothing to change.` });
    else if (base !== undefined && base !== p.from) {
      out.push({
        kind: "field_moved_at_base",
        blocking: true,
        detail: `${p.field} is ${base ?? "absent"} on the base branch, not ${p.from} as the recommendation assumed: a later change touched it. Re-run the analysis; never overwrite it blindly.`,
      });
    }
    // An automated principal that has set the bad value more than once is a writer that will re-apply it.
    const setsBad = i.history.filter((h) => patchKey(h) === key && h.after === p.from && h.authorKind !== "human");
    const writers = new Map<string, number>();
    for (const h of setsBad) writers.set(h.author, (writers.get(h.author) ?? 0) + 1);
    for (const [who, n] of writers) {
      if (n >= 2) {
        out.push({
          kind: "automated_rewriter",
          blocking: true,
          owner: who,
          detail: `${who} has written ${p.field} = ${p.from} ${n} times: a revert would be re-applied. A human must stop or reconfigure ${who} first.`,
        });
      }
    }
    // Live flapping: the value alternates between two settings (an out-of-band patch reverted by self-heal).
    const lh = i.liveHistory ?? [];
    let flips = 0;
    for (let k = 2; k < lh.length; k++) if (lh[k].value === lh[k - 2].value && lh[k].value !== lh[k - 1].value) flips++;
    if (flips >= 1 && i.controller?.selfHeal) {
      out.push({
        kind: "self_heal_flapping",
        blocking: false,
        owner: i.controller.name,
        detail: `${p.objectKind}/${p.objectName} ${p.field} flapped ${flips + 1}× in the live cluster: out-of-band patches are being reverted by ${i.controller.name} (self-heal). Only a Git change sticks; no live patch will be attempted.`,
      });
    }
  }
  for (const o of i.openRemediations ?? []) {
    if (o.fields.some((f) => i.patch.some((p) => patchKey(p) === f))) {
      out.push({ kind: "duplicate_remediation", blocking: true, detail: `Remediation ${o.id} already targets these fields; it is reused, not repeated.` });
    }
  }
  return out;
}

/** After sync: did something put the bad value back (a bot commit, a revert of our revert)? */
export function detectSilentRegression(patch: PatchLine[], headValues: Record<string, string | null>, history: FieldChangeRecord[], mergedAtMs: number): GitConflict | null {
  for (const p of patch) {
    const now = headValues[patchKey(p)];
    if (now !== undefined && now !== p.to) {
      const culprit = history.find((h) => patchKey(h) === patchKey(p) && h.committedAtMs > mergedAtMs);
      return {
        kind: "silent_regression",
        blocking: true,
        owner: culprit?.author,
        detail: `${p.field} is ${now ?? "absent"} again on the base branch${culprit ? `, set by ${culprit.author} in ${culprit.commitSha.slice(0, 7)}` : ""} after the fix merged. Stopping: a second revert would start a loop. A human must resolve the writer.`,
      };
    }
  }
  return null;
}
