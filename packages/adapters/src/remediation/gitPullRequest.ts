// Remediation adapter 2/2: Git pull requests (R11). Opens a revert PR as a row with branch and diff, then a
// simulated forge runs CI, merges, and the GitOps controller syncs the merged revision into the (simulated)
// cluster. The whole thing runs as the core's gitRevertSaga, so on failure the completed steps are compensated
// in reverse (close the PR, re-apply the previous revision). With a CI delay the CI/merge/sync steps are left
// to the worker, which continues the saga from the outbox.
//
// R11 revert conflicts: given the caller's RevertAnalysis (core analyseRevert), the adapter first runs the core's
// conflict-aware saga (safety_check → revert_conflict_check, with a simulated `git revert --no-commit` dry-run).
// A revert that conflicts with a later commit is never forced: unless the approved action IS the field-level
// forward-fix, nothing is opened and `lastCheck` says why. An approved forward-fix runs the conflict-aware saga to
// the end (forward-fix PR on HEAD → approval and CI → sync → verify). A clean revert keeps the plain revert saga
// (same steps and log as before).

import { randomBytes } from "node:crypto";
import {
  conflictAwareGitSaga,
  gitRevertSaga,
  runSaga,
  type ConfigRevision,
  type ConflictAwareContext,
  type ConflictAwareGitPorts,
  type ForwardFixPatch,
  type GitRemediationPorts,
  type Remediation,
  type RemediationAction,
  type RemediationResult,
  type RevertAnalysis,
  type SagaResult,
  type SagaStep,
  type StepResult,
} from "@ops/core";
import type { Sql } from "../db/client";
import { atomically, objectRefOf, type SimulatedCluster } from "./simulatedCluster";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface PullRequestDiffLine {
  field: string;
  from: string;
  to: string;
}

export interface PullRequestRecord {
  number: number;
  runId: string;
  incidentId: string;
  actionId: string;
  idempotencyKey: string;
  repository: string;
  path: string;
  branch: string;
  title: string;
  body: string;
  revertsCommit: string;
  /** revert: `git revert <commit>`; forward_fix: a new commit on HEAD setting only the causing field(s) back (R11). */
  kind: "revert" | "forward_fix";
  objectRef: string;
  diff: PullRequestDiffLine[];
  status: "open" | "ci_passed" | "ci_failed" | "merged" | "synced" | "closed" | "reverted";
  ciLog: { check: string; ok: boolean; detail: string }[];
  mergeSha: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

function toPr(r: any): PullRequestRecord {
  return {
    number: r.number,
    runId: r.run_id,
    incidentId: r.incident_id,
    actionId: r.action_id,
    idempotencyKey: r.idempotency_key,
    repository: r.repository,
    path: r.path,
    branch: r.branch,
    title: r.title,
    body: r.body,
    revertsCommit: r.reverts_commit,
    kind: String(r.branch ?? "").startsWith("forward-fix/") ? "forward_fix" : "revert",
    objectRef: (r.diff?.[0]?.objectRef as string) ?? "",
    diff: (r.diff ?? []).map((d: any) => ({ field: d.field, from: d.from, to: d.to })),
    status: r.status,
    ciLog: r.ci_log ?? [],
    mergeSha: r.merge_sha,
    createdAtMs: r.created_at.getTime(),
    updatedAtMs: r.updated_at.getTime(),
  };
}

export interface GitPrOptions {
  /** A pool or a transaction (the worker passes its transaction). */
  sql: Sql | any;
  cluster: SimulatedCluster;
  incidentId: string;
  /** Revisions of the run: the PR reverts the commit that introduced the target field's current value. */
  revisions?: ConfigRevision[];
  controller?: string;
  /** Simulated CI + merge + sync delay. 0 = inline; > 0 = the worker continues the saga after the delay. */
  ciDelayMs?: number;
  /** Make the simulated CI fail (to exercise compensation). */
  ciFail?: boolean;
  /** Who approved the exact action (recorded on the incident); the PR review is that approval. */
  approvedBy?: string;
  /** The safety gate's verdict, already computed by the caller (the gate is code outside this adapter). */
  safetyCheck?: () => Promise<StepResult>;
  clock?: () => number;
  /**
   * R11: what reverting the action's commit does to the file's later history (core analyseRevert). When given, the
   * revert is conflict-checked first and a conflicting revert is never forced.
   */
  analysis?: RevertAnalysis;
  /** The strategy the human approved: the plain revert (default) or the field-level forward-fix. */
  approvedStrategy?: RevertAnalysis["strategy"];
}

/** The outcome of the R11 conflict check (conflict-aware saga steps safety_check → revert_conflict_check). */
export interface RevertCheck {
  saga: SagaResult;
  /** The strategy Git allows now (null when the check itself failed). */
  chosen: RevertAnalysis["strategy"] | null;
  /** The approved strategy cannot run as approved (a conflicting revert, or a failed check). Nothing was opened. */
  blocked: boolean;
  /** The `git revert --no-commit` dry-run answer on the simulated forge. */
  dryRun: { clean: boolean; detail: string };
  analysis: RevertAnalysis;
}

export class GitPullRequestStore {
  constructor(private sql: Sql | any) {}

  async byKey(key: string): Promise<PullRequestRecord | null> {
    const [r] = await this.sql`SELECT * FROM git_pull_requests WHERE idempotency_key = ${key}`;
    return r ? toPr(r) : null;
  }

  async byNumber(n: number): Promise<PullRequestRecord | null> {
    const [r] = await this.sql`SELECT * FROM git_pull_requests WHERE number = ${n}`;
    return r ? toPr(r) : null;
  }

  async forIncident(incidentId: string): Promise<PullRequestRecord[]> {
    const rows = await this.sql`SELECT * FROM git_pull_requests WHERE incident_id = ${incidentId} ORDER BY number`;
    return rows.map(toPr);
  }

  async setStatus(n: number, status: PullRequestRecord["status"], extra: { ciLog?: PullRequestRecord["ciLog"]; mergeSha?: string } = {}) {
    await this.sql`
      UPDATE git_pull_requests SET status = ${status},
        ci_log = COALESCE(${extra.ciLog ? JSON.stringify(extra.ciLog) : null}::jsonb, ci_log),
        merge_sha = COALESCE(${extra.mergeSha ?? null}::text, merge_sha),
        updated_at = now()
      WHERE number = ${n}`;
  }
}

/**
 * Simulated `git revert --no-commit <cause>` on the forge: it conflicts when a later commit to the same file changed a
 * line the revert must restore (same field) or its neighbour in the same YAML block (same hunk).
 */
export function gitRevertDryRun(an: RevertAnalysis): { clean: boolean; detail: string } {
  if (an.conflicts.length === 0) return { clean: true, detail: `git revert ${an.causeCommit} applies cleanly to ${an.path}` };
  const by = [...new Set(an.conflicts.map((c) => c.laterCommitSha))].join(", ");
  return { clean: false, detail: `CONFLICT (content): Merge conflict in ${an.path} (later commit ${by})` };
}

export class GitPullRequestRemediation implements Remediation {
  readonly prs: GitPullRequestStore;
  /** The last saga run by apply() or continueQueued(), for the incident record. */
  lastSaga?: SagaResult;
  lastPr?: PullRequestRecord;
  /** The last R11 conflict check (only with an analysis). */
  lastCheck?: RevertCheck;

  constructor(private o: GitPrOptions) {
    this.prs = new GitPullRequestStore(o.sql);
  }

  private get clock() {
    return this.o.clock ?? (() => Date.now());
  }

  /** The commit to revert and every field it changed in that file (a revert restores all of them). */
  private revertFor(action: RemediationAction): { head: ConfigRevision; lines: ConfigRevision[] } {
    const revs = this.o.revisions ?? [];
    const head = revs
      .filter((r) => objectRefOf(r) === action.target && (!action.field || r.field === action.field))
      .sort((a, b) => b.committedAtMs - a.committedAtMs)[0];
    if (!head) throw new Error(`No revision of ${action.target}${action.field ? ` ${action.field}` : ""} to revert`);
    const lines = revs.filter((r) => r.commitSha === head.commitSha && r.path === head.path);
    return { head, lines };
  }

  async dryRun(action: RemediationAction): Promise<RemediationResult> {
    const an = this.o.analysis;
    if (an && (this.o.approvedStrategy === "field_forward_fix" || !an.revertApplies)) {
      const changes = an.patch.changes;
      const kept = an.patch.preserved.map((p) => `${p.field}=${p.value} (${p.commitSha})`).join(", ") || "nothing else";
      return {
        applied: false,
        dryRun: true,
        before: changes.map((c) => `${c.field}=${c.from}`).join(", "),
        after: changes.map((c) => `${c.field}=${c.to}`).join(", "),
        note:
          this.o.approvedStrategy === "field_forward_fix"
            ? `Would open a forward-fix PR in ${an.repository} on ${an.patch.baseCommit} (${an.path}): ${changes.map((c) => `${c.field} ${c.from} → ${c.to}`).join("; ")}; keeps ${kept}`
            : `Would NOT open the revert PR: ${gitRevertDryRun(an).detail}. ${an.conflicts.map((c) => c.reason).join("; ")}. The platform proposes a forward-fix instead (${changes.map((c) => `${c.field} ${c.from} → ${c.to}`).join("; ")} on ${an.patch.baseCommit}, keeps ${kept}); it needs its own approval.`,
      };
    }
    const { head, lines } = this.revertFor(action);
    return {
      applied: false,
      dryRun: true,
      before: head.currentValue,
      after: head.previousValue,
      note: `Would open a PR in ${head.repository} reverting ${head.commitSha} (${head.path}): ${lines.map((l) => `${l.field} ${l.currentValue} → ${l.previousValue}`).join("; ")}`,
    };
  }

  /** Opens (or finds, for the same key) the revert PR. */
  async openRevertPr(action: RemediationAction, key: string): Promise<PullRequestRecord> {
    const existing = await this.prs.byKey(key);
    if (existing) return existing;
    const { head, lines } = this.revertFor(action);
    const objectRef = objectRefOf(head);
    const branch = `revert/${head.commitSha}-${this.o.incidentId.toLowerCase()}`;
    const diff = lines.map((l) => ({ objectRef, field: l.field, from: l.currentValue, to: l.previousValue }));
    const [r] = await this.o.sql`
      INSERT INTO git_pull_requests (run_id, incident_id, action_id, idempotency_key, repository, path, branch, title, body, reverts_commit, diff, status)
      VALUES (${this.o.cluster.runId}, ${this.o.incidentId}, ${action.actionId}, ${key}, ${head.repository}, ${head.path}, ${branch},
              ${`Revert ${head.commitSha}: restore ${objectRef} (${this.o.incidentId})`},
              ${`Reverts ${head.commitSha} ("${head.message}") for ${this.o.incidentId}. Opened by CHA-BAGAN OPS AI after a human approved action ${action.actionId}.`},
              ${head.commitSha}, ${this.o.sql.json(diff as any)}, 'open')
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING *`;
    return r ? toPr(r) : (await this.prs.byKey(key))!;
  }

  /** Opens (or finds, for the same key) the field-level forward-fix PR: a new commit on HEAD, not a revert. */
  async openForwardFixPr(action: RemediationAction, key: string, patch: ForwardFixPatch): Promise<PullRequestRecord> {
    const existing = await this.prs.byKey(key);
    if (existing) return existing;
    const objectRef = `${patch.objectKind}/${patch.objectName}`;
    const branch = `forward-fix/${patch.forwardFixOf}-${this.o.incidentId.toLowerCase()}`;
    const diff = patch.changes.map((c) => ({ objectRef, field: c.field, from: c.from, to: c.to }));
    const body = `${patch.body}\n\nFor ${this.o.incidentId}. Opened by CHA-BAGAN OPS AI after a human approved action ${action.actionId}.`;
    const [r] = await this.o.sql`
      INSERT INTO git_pull_requests (run_id, incident_id, action_id, idempotency_key, repository, path, branch, title, body, reverts_commit, diff, status)
      VALUES (${this.o.cluster.runId}, ${this.o.incidentId}, ${action.actionId}, ${key}, ${patch.repository}, ${patch.path}, ${branch},
              ${`${patch.title} (${this.o.incidentId})`}, ${body}, ${patch.forwardFixOf}, ${this.o.sql.json(diff as any)}, 'open')
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING *`;
    return r ? toPr(r) : (await this.prs.byKey(key))!;
  }

  private async runCi(pr: PullRequestRecord): Promise<StepResult> {
    if (pr.status !== "open") return { ok: pr.status !== "ci_failed", detail: `CI already ${pr.status === "ci_failed" ? "failed" : "passed"} on PR #${pr.number}` };
    const log = [
      { check: "yaml-lint", ok: true, detail: `${pr.path} parses` },
      { check: "mesh-policy", ok: !this.o.ciFail, detail: this.o.ciFail ? "policy check failed (simulated)" : "values within policy bounds" },
      { check: "server-side-dry-run", ok: !this.o.ciFail, detail: this.o.ciFail ? "skipped after failure" : `${pr.objectRef} applies cleanly` },
    ];
    const ok = log.every((l) => l.ok);
    await this.prs.setStatus(pr.number, ok ? "ci_passed" : "ci_failed", { ciLog: log });
    return { ok, detail: ok ? `PR #${pr.number}: ${this.o.approvedBy ? `approved by ${this.o.approvedBy}, ` : ""}CI green (${log.map((l) => l.check).join(", ")})` : `PR #${pr.number}: CI failed: ${log.find((l) => !l.ok)!.detail}` };
  }

  private async mergeAndSync(pr: PullRequestRecord): Promise<StepResult> {
    let cur = (await this.prs.byNumber(pr.number))!;
    if (cur.status === "ci_passed") {
      const sha = randomBytes(4).toString("hex").slice(0, 7);
      await this.prs.setStatus(pr.number, "merged", { mergeSha: sha });
      cur = (await this.prs.byNumber(pr.number))!;
    }
    if (cur.status !== "merged" && cur.status !== "synced") return { ok: false, detail: `PR #${pr.number} is ${cur.status}; nothing to sync` };
    const controller = this.o.controller ?? "gitops-controller";
    const applied: string[] = [];
    // One merge is one sync: every field of the diff and the PR's "synced" mark commit together. An executor killed
    // half-way (R17 kill drill) leaves the PR merged and the cluster untouched, so the retry that takes its lease
    // over passes the precondition and finishes the sync, instead of finding half a revert and escalating.
    await atomically(this.o.sql, async (tx) => {
      const cluster = this.o.cluster.withSql(tx);
      for (const d of cur.diff) {
        const r = await cluster.set(cur.objectRef || pr.objectRef, d.field, d.to, pr.idempotencyKey, "gitops_sync", controller);
        applied.push(`${d.field} ${r.before ?? "?"} → ${r.after}`);
      }
      await new GitPullRequestStore(tx).setStatus(pr.number, "synced");
    });
    return { ok: true, detail: `${controller} synced merge ${cur.mergeSha ?? ""} of PR #${pr.number}: ${applied.join("; ")}`, data: { applied } };
  }

  private ports(action: RemediationAction, key: string): GitRemediationPorts & { pr: () => PullRequestRecord | undefined } {
    let pr: PullRequestRecord | undefined;
    return {
      pr: () => pr,
      safetyCheck: this.o.safetyCheck ?? (async () => ({ ok: true, detail: "safety gate passed (checked by the caller)" })),
      openRevertPr: async () => {
        pr = await this.openRevertPr(action, key);
        return { ok: true, detail: `PR #${pr.number} opened on ${pr.branch} in ${pr.repository}: ${pr.diff.map((d) => `${d.field} ${d.from} → ${d.to}`).join("; ")}`, data: { number: pr.number } };
      },
      closeRevertPr: async () => {
        if (!pr) return { ok: true, detail: "no PR to close" };
        await this.prs.setStatus(pr.number, "closed");
        return { ok: true, detail: `PR #${pr.number} closed without merging` };
      },
      awaitApprovalAndCi: async () => this.runCi(pr!),
      confirmSync: async () => this.mergeAndSync(pr!),
      reapplyPreviousRevision: async () => {
        const restored = await this.o.cluster.undo(key, this.o.controller ?? "gitops-controller");
        if (pr) await this.prs.setStatus(pr.number, "reverted");
        return { ok: true, detail: `re-applied the previous revision (${restored.map((r) => `${r.field}=${r.restored}`).join(", ") || "nothing synced"}); auto-sync re-enabled` };
      },
      verify: async () => ({ ok: true, detail: "recovery is verified separately against the indicator (POST /verification, R12)" }),
    };
  }

  /** Ports of the core's conflict-aware saga: the plain ones plus the dry-run and the forward-fix PR. */
  private conflictPorts(action: RemediationAction, key: string, an: RevertAnalysis): ConflictAwareGitPorts & { pr: () => PullRequestRecord | undefined } {
    const base = this.ports(action, key);
    let ff: PullRequestRecord | undefined;
    const opened = () => ff ?? base.pr();
    return {
      pr: opened,
      safetyCheck: base.safetyCheck,
      dryRunRevert: async () => gitRevertDryRun(an),
      openRevertPr: base.openRevertPr,
      openForwardFixPr: async (patch) => {
        ff = await this.openForwardFixPr(action, key, patch);
        return {
          ok: true,
          detail: `Forward-fix PR #${ff.number} opened on ${ff.branch} (base ${patch.baseCommit}) in ${ff.repository}: ${ff.diff.map((d) => `${d.field} ${d.from} → ${d.to}`).join("; ")}; keeps ${patch.preserved.map((p) => `${p.field}=${p.value}`).join(", ") || "no later change"}`,
          data: { number: ff.number },
        };
      },
      closePr: async () => {
        const cur = opened();
        if (!cur) return { ok: true, detail: "no PR to close" };
        await this.prs.setStatus(cur.number, "closed");
        return { ok: true, detail: `PR #${cur.number} closed without merging` };
      },
      awaitApprovalAndCi: async () => this.runCi(opened()!),
      confirmSync: async () => this.mergeAndSync(opened()!),
      reapplyPreviousRevision: async () => {
        const restored = await this.o.cluster.undo(key, this.o.controller ?? "gitops-controller");
        const cur = opened();
        if (cur) await this.prs.setStatus(cur.number, "reverted");
        return { ok: true, detail: `re-applied the previous revision (${restored.map((r) => `${r.field}=${r.restored}`).join(", ") || "nothing synced"}); auto-sync re-enabled` };
      },
      verify: base.verify,
    };
  }

  /**
   * R11: run the conflict-aware saga's first steps (safety_check → revert_conflict_check). Opens nothing. `blocked`
   * when the approved strategy cannot run as approved: a conflicting revert is never forced.
   */
  async checkRevert(action: RemediationAction, key = `check:${action.actionId}`): Promise<RevertCheck> {
    const an = this.o.analysis;
    if (!an) throw new Error("checkRevert needs the revert analysis (GitPrOptions.analysis)");
    const ctx: ConflictAwareContext = { analysis: an };
    const saga = await runSaga(conflictAwareGitSaga(this.conflictPorts(action, key, an)).slice(0, 2), ctx, this.clock);
    const chosen = saga.status === "completed" ? (ctx.chosen ?? null) : null;
    const check: RevertCheck = { saga, chosen, blocked: chosen !== (this.o.approvedStrategy ?? "commit_revert"), dryRun: gitRevertDryRun(an), analysis: an };
    this.lastCheck = check;
    return check;
  }

  /** With an analysis: check first. Blocked → nothing opened. Forward-fix → the conflict-aware saga to the end. Clean revert → null (plain saga). */
  private async applyConflictAware(action: RemediationAction, key: string): Promise<RemediationResult | null> {
    const an = this.o.analysis!;
    const check = await this.checkRevert(action, key);
    if (check.blocked) {
      this.lastSaga = check.saga;
      this.lastPr = undefined;
      const why =
        check.chosen === "field_forward_fix"
          ? `git revert ${an.causeCommit} conflicts; not forced (${check.dryRun.detail}). Proposed instead: ${an.patch.title}, which needs its own approval`
          : check.chosen === "commit_revert"
            ? `git revert ${an.causeCommit} applies cleanly now; the approved forward-fix is no longer the change to make. Re-plan`
            : `revert conflict check failed: ${check.saga.log.at(-1)?.detail ?? "unknown"}`;
      return { applied: false, dryRun: false, note: why };
    }
    if (check.chosen === "commit_revert") return null;
    const p = this.conflictPorts(action, key, an);
    const all = conflictAwareGitSaga(p);
    const ctx: ConflictAwareContext = { analysis: an, chosen: "field_forward_fix" };
    const delayed = (this.o.ciDelayMs ?? 0) > 0;
    const tail = await runSaga(delayed ? all.slice(2, 3) : all.slice(2), ctx, this.clock);
    const saga: SagaResult = { ...tail, log: [...check.saga.log, ...tail.log] };
    this.lastSaga = saga;
    this.lastPr = p.pr() ? ((await this.prs.byNumber(p.pr()!.number)) ?? undefined) : undefined;
    return this.resultOf(saga, delayed);
  }

  private resultOf(saga: SagaResult, delayed: boolean): RemediationResult {
    const before = this.lastPr?.diff.map((d) => `${d.field}=${d.from}`).join(", ");
    const after = this.lastPr?.diff.map((d) => `${d.field}=${d.to}`).join(", ");
    if (saga.status !== "completed") {
      return { applied: false, dryRun: false, before, after, note: `Saga ${saga.status} at ${saga.failedStep}: ${saga.log.map((l) => `${l.phase}:${l.step}:${l.ok ? "ok" : "fail"}`).join(" → ")}` };
    }
    return {
      applied: true,
      dryRun: false,
      before,
      after: delayed ? `pending sync (${after})` : after,
      note: delayed
        ? `PR #${this.lastPr?.number} opened; CI, merge and sync queued for the worker in ${Math.round((this.o.ciDelayMs ?? 0) / 1000)} s`
        : `${saga.log.filter((l) => !["safety_check", "revert_conflict_check", "verify"].includes(l.step)).map((l) => l.detail).join(" | ")}`,
    };
  }

  /**
   * The Remediation port. Inline (no delay): the full saga. With a CI delay: safety check + open PR now,
   * and `queued: true` in the note for the caller to put the continuation on the outbox.
   */
  async apply(action: RemediationAction, idempotencyKey: string): Promise<RemediationResult> {
    if (this.o.analysis) {
      const r = await this.applyConflictAware(action, idempotencyKey);
      if (r) return r;
    }
    const p = this.ports(action, idempotencyKey);
    const all = gitRevertSaga(p);
    const delayed = (this.o.ciDelayMs ?? 0) > 0;
    const steps: SagaStep<void>[] = delayed ? all.slice(0, 2) : all;
    const saga = await runSaga(steps, undefined, this.clock);
    this.lastSaga = saga;
    this.lastPr = p.pr() ? ((await this.prs.byNumber(p.pr()!.number)) ?? undefined) : undefined;
    return this.resultOf(saga, delayed);
  }

  /** Worker side: continue a queued saga (CI → merge → sync), compensating in reverse on failure. */
  async continueQueued(prNumber: number): Promise<{ saga: SagaResult; pr: PullRequestRecord }> {
    const pr = await this.prs.byNumber(prNumber);
    if (!pr) throw new Error(`PR #${prNumber} not found`);
    const action: RemediationAction = { actionId: pr.actionId, kind: "roll_back", target: pr.objectRef };
    const p = this.ports(action, pr.idempotencyKey);
    const all = gitRevertSaga(p);
    // The PR (revert or forward-fix) already exists: its step re-finds it by key, so its compensation still closes it.
    const saga = await runSaga([all[1], all[2], all[3], all[4]], undefined, this.clock);
    this.lastSaga = saga;
    return { saga, pr: (await this.prs.byNumber(prNumber))! };
  }
}
