// Remediation adapter 2/2: Git pull requests (R11). Opens a revert PR as a row with branch and diff, then a
// simulated forge runs CI, merges, and the GitOps controller syncs the merged revision into the (simulated)
// cluster. The whole thing runs as the core's gitRevertSaga, so on failure the completed steps are compensated
// in reverse (close the PR, re-apply the previous revision). With a CI delay the CI/merge/sync steps are left
// to the worker, which continues the saga from the outbox.

import { randomBytes } from "node:crypto";
import {
  gitRevertSaga,
  runSaga,
  type ConfigRevision,
  type GitRemediationPorts,
  type Remediation,
  type RemediationAction,
  type RemediationResult,
  type SagaResult,
  type SagaStep,
  type StepResult,
} from "@ops/core";
import type { Sql } from "../db/client";
import { objectRefOf, type SimulatedCluster } from "./simulatedCluster";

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

export class GitPullRequestRemediation implements Remediation {
  readonly prs: GitPullRequestStore;
  /** The last saga run by apply() or continueQueued(), for the incident record. */
  lastSaga?: SagaResult;
  lastPr?: PullRequestRecord;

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
    for (const d of cur.diff) {
      const r = await this.o.cluster.set(cur.objectRef || pr.objectRef, d.field, d.to, pr.idempotencyKey, "gitops_sync", controller);
      applied.push(`${d.field} ${r.before ?? "?"} → ${r.after}`);
    }
    await this.prs.setStatus(pr.number, "synced");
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

  /**
   * The Remediation port. Inline (no delay): the full saga. With a CI delay: safety check + open PR now,
   * and `queued: true` in the note for the caller to put the continuation on the outbox.
   */
  async apply(action: RemediationAction, idempotencyKey: string): Promise<RemediationResult> {
    const p = this.ports(action, idempotencyKey);
    const all = gitRevertSaga(p);
    const delayed = (this.o.ciDelayMs ?? 0) > 0;
    const steps: SagaStep<void>[] = delayed ? all.slice(0, 2) : all;
    const saga = await runSaga(steps, undefined, this.clock);
    this.lastSaga = saga;
    this.lastPr = p.pr() ? ((await this.prs.byNumber(p.pr()!.number)) ?? undefined) : undefined;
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
        : `${saga.log.filter((l) => l.step !== "safety_check" && l.step !== "verify").map((l) => l.detail).join(" | ")}`,
    };
  }

  /** Worker side: continue a queued saga (CI → merge → sync), compensating in reverse on failure. */
  async continueQueued(prNumber: number): Promise<{ saga: SagaResult; pr: PullRequestRecord }> {
    const pr = await this.prs.byNumber(prNumber);
    if (!pr) throw new Error(`PR #${prNumber} not found`);
    const action: RemediationAction = { actionId: pr.actionId, kind: "roll_back", target: pr.objectRef };
    const p = this.ports(action, pr.idempotencyKey);
    const all = gitRevertSaga(p);
    // The PR already exists: its step re-finds it (idempotent by key), so its compensation still closes it.
    const saga = await runSaga([all[1], all[2], all[3], all[4]], undefined, this.clock);
    this.lastSaga = saga;
    return { saga, pr: (await this.prs.byNumber(prNumber))! };
  }
}
