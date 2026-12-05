// GitOps remediation sub-aggregate (R11 chain: revert PR → human approval + CI → sync confirmed → verify).
// Functional core: decideGitOpsStep(record, observation, policy) → next record + effects + transition events.
// No I/O. The driver (adapters/gitops/driver.ts) executes effects and feeds their results back as observations.
import type { CheckResult, GitFile, OpenPullRequestInput, PullRequestRef, PullRequestState } from "./provider";
import type { ControllerStatus, ControllerSyncReport } from "./sync";
import { diffDigestOf, invertChanges, patchMeshObject, quoteUntrusted, type FieldChange } from "./patch";
import { confirmSync, detectRegression, findConfirmation } from "./sync";
import { remediationBranchName } from "./connection";
import { digestOf } from "../remediation/types";

export type GitOpsState =
  | "opening"
  | "awaiting_approval_and_ci"
  | "merge_ready"
  | "merging"
  | "awaiting_sync"
  | "synced"
  | "verified"
  | "regressed"
  | "verification_failed"
  | "rejected"
  | "ci_failed"
  | "conflict"
  | "merge_blocked"
  | "closed_externally"
  | "approval_timeout"
  | "sync_timeout"
  | "cancelled"
  | "open_failed"
  | "compensating"
  | "compensated"
  | "compensation_failed";

export const GITOPS_TERMINAL: readonly GitOpsState[] = [
  "verified",
  "verification_failed",
  "rejected",
  "ci_failed",
  "conflict",
  "merge_blocked",
  "closed_externally",
  "cancelled",
  "open_failed",
  "compensated",
  "compensation_failed",
];

export interface GitOpsApproval {
  decision: "approved" | "rejected";
  by: string;
  role: string;
  actorKind: "human" | "agent" | "system";
  headSha: string;
  diffDigest: string;
  atMs: number;
  reason?: string;
}

export interface GitOpsCi {
  status: "pending" | "running" | "passed" | "failed" | "missing";
  checks: CheckResult[];
  decidedAtMs?: number;
}

export interface GitOpsPolicy {
  approvalTimeoutMs: number;
  ciTimeoutMs: number;
  ciMissingAfterMs: number;
  syncTimeoutMs: number;
  syncWarnAfterMs: number;
  controllerStaleAfterMs: number;
  maxAttempts: number;
  backoffMs: readonly number[];
  requiredChecks: string[];
  approverRole: string;
  mergeMode: "platform" | "forge_human";
}

export interface GitOpsRemediationRecord {
  id: string;
  incidentId: string;
  runId: string;
  planId: string;
  actionId: string;
  connectionId: string;
  repositoryId: string;
  targetBranch: string;
  controller: string;
  strategy: "commit_revert" | "field_forward_fix" | "compensating";
  compensates: string | null;
  causeCommit: string | null;
  baseSha: string;
  path: string;
  objectRef: string;
  changes: FieldChange[];
  argsDigest: string;
  diffDigest: string;
  branch: string;
  title: string;
  body: string;
  pr: PullRequestRef | null;
  state: GitOpsState;
  stateSinceMs: number;
  ci: GitOpsCi;
  approval: GitOpsApproval | null;
  merge: { sha: string; atMs: number; by: string | null; byKind: "human" | "bot" | null } | null;
  sync: { controller: string; revision: string; syncedAtMs: number; fields: { field: string; value: string }[]; confirmedAtMs: number } | null;
  attempts: Partial<Record<"open" | "merge" | "close" | "compensate", number>>;
  /**
   * Contract keys: approvalBy, ciBy, ciMissingBy, syncWarnAt, syncBy. WP1 additive bookkeeping keys (optional; the
   * store must persist the whole object as JSON): retryAt (backoff gate), syncWarnedAt / windowNotifiedAt /
   * heldNotifiedAt (notify-once markers), lateWatchUntil (sync_timeout late-sync watch).
   */
  deadlines: {
    approvalBy?: number;
    ciBy?: number;
    ciMissingBy?: number;
    syncWarnAt?: number;
    syncBy?: number;
    retryAt?: number;
    syncWarnedAt?: number;
    windowNotifiedAt?: number;
    heldNotifiedAt?: number;
    lateWatchUntil?: number;
  };
  lastError: string | null;
  createdAtMs: number;
  version: number;
}

export interface GitOpsObservation {
  nowMs: number;
  pr?: PullRequestState | null;
  checks?: CheckResult[];
  controller?: ControllerStatus | null;
  reports?: ControllerSyncReport[];
  /** `ancestry[rev] === true` iff the record's merge SHA is an ancestor of (or equal to) `rev`. */
  ancestry?: Record<string, boolean>;
  control: { killSwitch: boolean; autonomy: "L0" | "L1" | "L2" | "L3" };
  /**
   * Result of the effect the driver just executed. `data` conventions:
   * open_pr → `{ pr: PullRequestRef }`; merge → `{ mergeSha?: string; mergedAtMs?: number; reason?: MergeResult["reason"] }`.
   */
  lastEffect?: { kind: GitOpsEffect["kind"]; ok: boolean; transient: boolean; detail: string; data?: Record<string, unknown> };
  verification?: { recovered: boolean; symptomResolved: boolean; causeRemoved: boolean; worseThanBefore?: boolean } | null;
}

export type GitOpsEffect =
  | { kind: "open_pr"; input: OpenPullRequestInput }
  | { kind: "request_checks" }
  | { kind: "merge"; expectedHeadSha: string }
  | { kind: "close_pr"; comment: string }
  | { kind: "delete_branch" }
  | { kind: "comment"; body: string }
  | { kind: "complete_execution"; before: string; after: string }
  | { kind: "escalate_incident"; reason: string; evidence: string[] }
  | { kind: "record_cluster_state"; fields: { field: string; value: string }[] }
  | { kind: "propose_compensation"; changes: FieldChange[]; reason: string }
  | { kind: "notify"; eventType: string; subject: string; body: string }
  | { kind: "self_heal_alert"; objectRef: string; controller: string };

export interface GitOpsStepEvent {
  from: GitOpsState | null;
  to: GitOpsState;
  trigger: string;
  actor: string;
  detail: string;
  data?: Record<string, unknown>;
}

export interface GitOpsDecision {
  record: GitOpsRemediationRecord;
  effects: GitOpsEffect[];
  events: GitOpsStepEvent[];
  nextCheckAtMs: number | null;
}

export type NewRemediationInput = Omit<
  GitOpsRemediationRecord,
  "id" | "pr" | "state" | "stateSinceMs" | "ci" | "approval" | "merge" | "sync" | "attempts" | "deadlines" | "lastError" | "version"
> & { id: string };

export function isTerminal(state: GitOpsState): boolean {
  return GITOPS_TERMINAL.includes(state);
}

/** Commit author of every platform commit. */
export const PLATFORM_GIT_AUTHOR = { name: "cha-bagan-ops[bot]", email: "ops@cha-bagan.local" } as const;

const SYSTEM = "system:gitops";
const MIN = 60_000;
/** How long a sync_timeout record keeps watching for a late sync (audit only). */
export const LATE_SYNC_WATCH_MS = 60 * MIN;
/** Re-check cadence while a merge is held by the kill switch or autonomy L0. */
export const HELD_RECHECK_MS = 30_000;
/** Re-check cadence of a sync_timeout record watching for a late sync. */
export const LATE_SYNC_POLL_MS = 60_000;

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim();
const short = (sha: string | null | undefined) => (sha ?? "").slice(0, 12);
const fmtChanges = (cs: FieldChange[], side: "from" | "to") => cs.map((c) => `${c.field}=${c[side]}`).join(", ");
const pollOf = (p: GitOpsPolicy) => Math.min(60_000, Math.max(2_000, Math.round(p.controllerStaleAfterMs / 3)));
const backoffOf = (p: GitOpsPolicy, n: number) => (p.backoffMs.length ? p.backoffMs[Math.min(Math.max(n, 0), p.backoffMs.length - 1)] : 5_000);
const minDefined = (...xs: (number | null | undefined)[]) => {
  const v = xs.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  return v.length ? Math.min(...v) : null;
};
const iso = (ms: number) => new Date(ms).toISOString();

/** Mutable step under construction: one decision = one record update + effects + transition events. */
class Step {
  readonly rec: GitOpsRemediationRecord;
  readonly effects: GitOpsEffect[] = [];
  readonly events: GitOpsStepEvent[] = [];
  next: number | null = null;
  constructor(
    rec: GitOpsRemediationRecord,
    readonly now: number,
  ) {
    this.rec = clone(rec);
  }
  to(state: GitOpsState, trigger: string, actor: string, detail: string, data?: Record<string, unknown>) {
    const from = this.rec.state;
    if (from !== state) {
      this.rec.state = state;
      this.rec.stateSinceMs = this.now;
    }
    this.events.push({ from, to: state, trigger, actor, detail, ...(data ? { data } : {}) });
  }
  note(trigger: string, actor: string, detail: string, data?: Record<string, unknown>) {
    this.events.push({ from: this.rec.state, to: this.rec.state, trigger, actor, detail, ...(data ? { data } : {}) });
  }
  fx(e: GitOpsEffect) {
    this.effects.push(e);
  }
  done(): GitOpsDecision {
    return { record: this.rec, effects: this.effects, events: this.events, nextCheckAtMs: isTerminal(this.rec.state) ? null : this.next };
  }
}

function withoutKeys(d: GitOpsRemediationRecord["deadlines"], ...keys: (keyof GitOpsRemediationRecord["deadlines"])[]): GitOpsRemediationRecord["deadlines"] {
  const out = { ...d };
  for (const k of keys) delete out[k];
  return out;
}

function idempotencyKeyOf(rec: GitOpsRemediationRecord): string {
  return `gitops:${rec.id}:${rec.diffDigest}`;
}

function openInputOf(rec: GitOpsRemediationRecord): OpenPullRequestInput {
  const key = idempotencyKeyOf(rec);
  const trailers: string[] = [`Incident: ${rec.incidentId}`, `Action: ${rec.actionId}`, `Ops-Idempotency-Key: ${key}`];
  if (rec.strategy === "compensating") trailers.push(`Compensates: ${rec.compensates ?? ""}`);
  else if (rec.causeCommit) trailers.push(rec.strategy === "commit_revert" ? `Reverts: ${rec.causeCommit}` : `Forward-fix-of: ${rec.causeCommit}`);
  const commitMessage = [oneLine(rec.title), "", ...rec.changes.map((c) => `${c.field}: ${c.from} -> ${c.to}`), "", ...trailers].join("\n");
  return {
    base: rec.targetBranch,
    baseSha: rec.baseSha,
    branch: rec.branch,
    title: oneLine(rec.title),
    body: rec.body,
    files: [{ path: rec.path, content: "", expectedBlobSha: "" }],
    commitMessage,
    author: { name: PLATFORM_GIT_AUTHOR.name, email: PLATFORM_GIT_AUTHOR.email },
    idempotencyKey: key,
  };
}

/**
 * The open_pr effect carries `files: [{ path, content: "", expectedBlobSha: "" }]` (the core holds no file bytes).
 * The driver reads the file at `rec.baseSha` and calls this to fill content (patchMeshObject, requireFrom) and the
 * expected blob SHA. A failure is non-transient: report it as lastEffect {kind:"open_pr", ok:false, transient:false}.
 */
export function materializeOpenPrInput(
  input: OpenPullRequestInput,
  rec: GitOpsRemediationRecord,
  baseFile: GitFile | null,
): { ok: true; input: OpenPullRequestInput } | { ok: false; code: "FILE_NOT_FOUND" | "INVALID_JSON" | "FIELD_MISMATCH" | "FIELD_NOT_FOUND" | "NO_CHANGE"; message: string } {
  if (!baseFile) return { ok: false, code: "FILE_NOT_FOUND", message: `${rec.path} does not exist at ${short(rec.baseSha)}` };
  const p = patchMeshObject(baseFile.content, rec.changes, { requireFrom: true });
  if (!p.ok) return { ok: false, code: p.code, message: `${rec.path}@${short(rec.baseSha)}: ${p.message}` };
  return { ok: true, input: { ...input, files: [{ path: rec.path, content: p.content, expectedBlobSha: baseFile.blobSha }] } };
}

/** → `opening` + `open_pr` effect. */
export function newRemediationRecord(i: NewRemediationInput): GitOpsDecision {
  const rec: GitOpsRemediationRecord = {
    ...clone(i),
    pr: null,
    state: "opening",
    stateSinceMs: i.createdAtMs,
    ci: { status: "pending", checks: [] },
    approval: null,
    merge: null,
    sync: null,
    attempts: { open: 1 },
    deadlines: {},
    lastError: null,
    version: 1,
  };
  const what =
    rec.strategy === "compensating" ? `compensating PR for ${rec.compensates}` : rec.strategy === "field_forward_fix" ? "field-level forward-fix PR" : "field-level revert PR";
  return {
    record: rec,
    effects: [{ kind: "open_pr", input: openInputOf(rec) }],
    events: [
      {
        from: null,
        to: "opening",
        trigger: rec.strategy === "compensating" ? "compensation_opened" : "execute",
        actor: SYSTEM,
        detail: `opening a ${what} on ${rec.branch} against ${rec.targetBranch}@${short(rec.baseSha)}: ${fmtChanges(rec.changes, "to")} on ${rec.objectRef}`,
        data: { strategy: rec.strategy, changes: rec.changes, diffDigest: rec.diffDigest, branch: rec.branch },
      },
    ],
    nextCheckAtMs: i.createdAtMs + 5_000,
  };
}

function escalate(s: Step, to: GitOpsState, trigger: string, reason: string, evidence: string[], data?: Record<string, unknown>) {
  s.rec.lastError = reason;
  s.to(to, trigger, SYSTEM, reason, data);
  s.fx({ kind: "escalate_incident", reason, evidence });
  s.fx({ kind: "notify", eventType: "gitops_escalated", subject: `GitOps remediation ${s.rec.id}: ${to.replace(/_/g, " ")}`, body: reason });
}

function evidenceOf(rec: GitOpsRemediationRecord, extra: string[] = []): string[] {
  return [
    `remediation ${rec.id} (${rec.strategy}) for ${rec.objectRef} in ${rec.repositoryId}:${rec.path}`,
    ...(rec.pr ? [`PR #${rec.pr.number} ${rec.pr.url} head ${rec.pr.headSha}`] : []),
    ...(rec.merge ? [`merge ${rec.merge.sha} at ${iso(rec.merge.atMs)}`] : []),
    ...extra,
  ];
}

// ---- opening ----

function stepOpening(s: Step, obs: GitOpsObservation, p: GitOpsPolicy) {
  const rec = s.rec;
  const le = obs.lastEffect?.kind === "open_pr" ? obs.lastEffect : undefined;
  const pr = le?.ok ? (le.data?.pr as PullRequestRef | undefined) : undefined;
  if (le?.ok && pr && typeof pr.number === "number" && typeof pr.headSha === "string") {
    rec.pr = { number: pr.number, url: pr.url, branch: pr.branch, headSha: pr.headSha, baseSha: pr.baseSha };
    rec.lastError = null;
    rec.ci = { status: "pending", checks: [] };
    rec.deadlines = { approvalBy: s.now + p.approvalTimeoutMs, ciBy: s.now + p.ciTimeoutMs, ciMissingBy: s.now + p.ciMissingAfterMs };
    const ask = p.mergeMode === "platform" ? `merge approval by a human ${p.approverRole}` : "a human merge on the forge";
    s.to("awaiting_approval_and_ci", "pr_opened", SYSTEM, `PR #${pr.number} opened on ${pr.branch} (${pr.url}); awaiting CI and ${ask}`, { pr: rec.pr });
    s.fx({ kind: "request_checks" });
    s.fx({
      kind: "notify",
      eventType: "gitops_merge_approval_needed",
      subject: `Merge approval needed: PR #${pr.number} for incident ${rec.incidentId}`,
      body: `${oneLine(rec.title)}\n${rec.changes.map((c) => `${c.field}: ${c.from} -> ${c.to}`).join("\n")}\n${pr.url}\nDecide by ${iso(rec.deadlines.approvalBy!)} (never auto-approved).`,
    });
    s.next = minDefined(s.now + pollOf(p), rec.deadlines.ciMissingBy);
    return;
  }
  const used = rec.attempts.open ?? 0;
  if (le) {
    const detail = le.ok ? "open_pr reported success without a pull request reference" : le.detail;
    if (!le.ok && le.transient && used < p.maxAttempts) {
      rec.lastError = detail;
      rec.deadlines = { ...rec.deadlines, retryAt: s.now + backoffOf(p, used - 1) };
      s.note("open_retry_scheduled", SYSTEM, `opening the PR failed (attempt ${used}/${p.maxAttempts}, transient): ${detail}; retrying at ${iso(rec.deadlines.retryAt!)}`);
      s.next = rec.deadlines.retryAt!;
      return;
    }
    const why = !le.ok && le.transient ? `opening the PR failed ${used} time(s); attempt budget (${p.maxAttempts}) exhausted: ${detail}` : `opening the PR failed: ${detail}`;
    escalate(s, "open_failed", "open_failed", why, evidenceOf(rec, [detail]));
    return;
  }
  if (rec.deadlines.retryAt !== undefined && s.now < rec.deadlines.retryAt) {
    s.next = rec.deadlines.retryAt;
    return;
  }
  if (used >= p.maxAttempts) {
    escalate(s, "open_failed", "open_failed", `opening the PR got no result after ${used} attempt(s); attempt budget exhausted`, evidenceOf(rec));
    return;
  }
  rec.attempts = { ...rec.attempts, open: used + 1 };
  rec.deadlines = withoutKeys(rec.deadlines, "retryAt");
  s.note("open_attempt", SYSTEM, `opening the PR (attempt ${used + 1}/${p.maxAttempts}; idempotent by branch ${rec.branch})`);
  s.fx({ kind: "open_pr", input: openInputOf(rec) });
  s.next = s.now + backoffOf(p, used);
}

// ---- CI ----

const GOOD = new Set(["success", "neutral", "skipped"]);

/** CI verdict for one head SHA. "No CI" is never green: zero checks stay pending until ciMissingBy, then "missing". */
export function evaluateChecks(
  checks: CheckResult[],
  headSha: string,
  requiredChecks: string[],
): { status: "pending" | "running" | "passed" | "failed"; checks: CheckResult[]; missingRequired: string[]; failed: CheckResult[] } {
  const byName = new Map<string, CheckResult>();
  for (const c of checks) if (c.headSha === headSha) byName.set(c.name, c);
  const all = [...byName.values()];
  const relevant = requiredChecks.length ? all.filter((c) => requiredChecks.includes(c.name)) : all;
  const failed = relevant.filter((c) => c.status === "completed" && !GOOD.has(c.conclusion ?? ""));
  const missingRequired = requiredChecks.filter((n) => !byName.has(n));
  if (failed.length) return { status: "failed", checks: all, missingRequired, failed };
  if (relevant.length > 0 && missingRequired.length === 0 && relevant.every((c) => c.status === "completed")) return { status: "passed", checks: all, missingRequired, failed };
  return { status: all.length ? "running" : "pending", checks: all, missingRequired, failed };
}

function ciFailed(s: Step, trigger: string, reason: string, extra: string[], data?: Record<string, unknown>) {
  const rec = s.rec;
  rec.ci = { ...rec.ci, decidedAtMs: s.now };
  rec.lastError = reason;
  s.to("ci_failed", trigger, SYSTEM, reason, data);
  // Compensation of open_pr, in reverse order of what was done: close the PR, delete its branch; then escalate.
  s.fx({ kind: "close_pr", comment: `Closed by the platform: ${reason}` });
  s.fx({ kind: "delete_branch" });
  s.fx({ kind: "escalate_incident", reason, evidence: evidenceOf(rec, extra) });
  s.fx({ kind: "notify", eventType: "gitops_escalated", subject: `GitOps remediation ${rec.id}: CI ${rec.ci.status}`, body: reason });
}

function approvalBound(rec: GitOpsRemediationRecord, headSha: string | undefined): boolean {
  const a = rec.approval;
  return !!a && a.decision === "approved" && a.actorKind === "human" && a.headSha === headSha && a.diffDigest === rec.diffDigest;
}

function clearApproval(s: Step, why: string) {
  if (!s.rec.approval) return;
  s.rec.approval = null;
  s.note("approval_cleared", SYSTEM, why);
  s.fx({ kind: "comment", body: `${why}; the earlier merge approval no longer applies. Re-approve the current head.` });
}

// ---- awaiting_approval_and_ci / approval_timeout ----

function mergedOnForge(s: Step, pr: PullRequestState, p: GitOpsPolicy) {
  const rec = s.rec;
  const byKind = pr.mergedByKind ?? null;
  rec.merge = { sha: pr.mergeSha!, atMs: pr.mergedAtMs ?? s.now, by: pr.mergedBy, byKind };
  rec.deadlines = { ...rec.deadlines, syncWarnAt: rec.merge.atMs + p.syncWarnAfterMs, syncBy: rec.merge.atMs + p.syncTimeoutMs };
  s.to("awaiting_sync", "merged_on_forge", pr.mergedBy ?? "forge", `PR #${pr.number} merged on the forge by ${pr.mergedBy ?? "unknown"} as ${short(pr.mergeSha)}; waiting for ${rec.controller} to sync`, {
    merge: rec.merge,
    ci: rec.ci.status,
  });
  if (byKind !== "human") {
    const reason = `PR #${pr.number} was merged on the forge by ${byKind === "bot" ? "a bot" : "an unidentified"} account (${pr.mergedBy ?? "unknown"}), not a human: flagged and escalated`;
    rec.lastError = reason;
    s.fx({ kind: "escalate_incident", reason, evidence: evidenceOf(rec) });
  } else if (rec.ci.status !== "passed") {
    s.note("merged_without_green_ci", SYSTEM, `merged on the forge while CI was ${rec.ci.status}`);
    s.fx({ kind: "notify", eventType: "gitops_merged_without_ci", subject: `PR #${pr.number} merged while CI was ${rec.ci.status}`, body: oneLine(rec.title) });
  }
  s.next = s.now + pollOf(p);
}

function stepAwaiting(s: Step, obs: GitOpsObservation, p: GitOpsPolicy): void {
  const rec = s.rec;
  const pr = obs.pr ?? null;
  if (!rec.pr) {
    escalate(s, "open_failed", "invariant", "no pull request is recorded for a remediation awaiting approval", evidenceOf(rec));
    return;
  }
  if (pr && pr.number === rec.pr.number) {
    if (pr.state === "merged" && pr.mergeSha) {
      if (p.mergeMode === "forge_human") return mergedOnForge(s, pr, p);
      escalate(
        s,
        "closed_externally",
        "merged_externally",
        `PR #${pr.number} was merged on the forge by ${pr.mergedBy ?? "someone"} outside the platform (merge approval bypassed)`,
        evidenceOf(rec, [`merge ${pr.mergeSha}`]),
        { mergeSha: pr.mergeSha, mergedBy: pr.mergedBy },
      );
      return;
    }
    if (pr.state === "closed") {
      escalate(s, "closed_externally", "closed_externally", `PR #${pr.number} was closed on the forge by ${pr.closedBy ?? "someone"} before merge`, evidenceOf(rec));
      s.fx({ kind: "delete_branch" });
      return;
    }
    if (pr.headSha && pr.headSha !== rec.pr.headSha) {
      const old = rec.pr.headSha;
      rec.pr = { ...rec.pr, headSha: pr.headSha };
      rec.ci = { status: "pending", checks: [] };
      s.note("head_changed", SYSTEM, `PR #${pr.number} head moved ${short(old)} → ${short(pr.headSha)}; CI restarts for the new head`, { from: old, to: pr.headSha });
      clearApproval(s, `PR head changed from ${short(old)} to ${short(pr.headSha)}`);
      s.fx({ kind: "request_checks" });
    }
  }

  // CI for the current head.
  if (rec.ci.status === "pending" || rec.ci.status === "running") {
    if (obs.checks) {
      const v = evaluateChecks(obs.checks, rec.pr.headSha, p.requiredChecks);
      rec.ci = { status: v.status, checks: v.checks, ...(v.status === "passed" || v.status === "failed" ? { decidedAtMs: s.now } : {}) };
      if (v.status === "failed") {
        return ciFailed(
          s,
          "ci_failed",
          `CI failed on ${short(rec.pr.headSha)}: ${v.failed.map((c) => `${c.name}=${c.conclusion}`).join(", ")}`,
          v.failed.map((c) => `${c.name}: ${c.summary ?? c.conclusion}`),
          { checks: v.failed.map((c) => c.name) },
        );
      }
      if (v.status === "passed") s.note("ci_passed", SYSTEM, `CI passed on ${short(rec.pr.headSha)}: ${v.checks.map((c) => `${c.name}=${c.conclusion}`).join(", ")}`);
    }
    if (rec.ci.status !== "passed") {
      const absent = p.requiredChecks.filter((n) => !rec.ci.checks.some((c) => c.name === n));
      const missing = rec.ci.checks.length === 0 || absent.length > 0;
      if (missing && rec.deadlines.ciMissingBy !== undefined && s.now >= rec.deadlines.ciMissingBy) {
        rec.ci = { ...rec.ci, status: "missing" };
        const which = absent.length ? `required check(s) ${absent.join(", ")}` : "any check";
        return ciFailed(s, "ci_missing", `CI missing: no report of ${which} for ${short(rec.pr.headSha)} by the deadline; no CI is never treated as green`, []);
      }
      if (rec.deadlines.ciBy !== undefined && s.now >= rec.deadlines.ciBy) {
        rec.ci = { ...rec.ci, status: "failed" };
        return ciFailed(s, "ci_timeout", `CI did not finish within the CI timeout (${Math.round(p.ciTimeoutMs / 1000)} s) for ${short(rec.pr.headSha)}`, []);
      }
    }
  }

  // Approval timeout: escalate once, never auto-approve; the PR stays open for a human.
  if (rec.state === "awaiting_approval_and_ci" && !rec.approval && rec.deadlines.approvalBy !== undefined && s.now >= rec.deadlines.approvalBy) {
    const reason = `no ${p.mergeMode === "platform" ? "merge approval" : "human merge"} for PR #${rec.pr.number} within ${Math.round(p.approvalTimeoutMs / MIN)} min; escalating (never auto-approved); the PR stays open`;
    rec.lastError = reason;
    s.to("approval_timeout", "approval_timeout", SYSTEM, reason);
    s.fx({ kind: "escalate_incident", reason, evidence: evidenceOf(rec) });
    s.fx({ kind: "notify", eventType: "gitops_approval_timeout", subject: `Approval timed out: PR #${rec.pr.number}`, body: reason });
  }

  if (p.mergeMode === "platform" && rec.ci.status === "passed" && approvalBound(rec, rec.pr.headSha)) {
    s.to("merge_ready", "approved_and_green", rec.approval!.by, `approved by ${rec.approval!.by} (${rec.approval!.role}) for head ${short(rec.pr.headSha)} and CI green`);
    return stepMergeReady(s, obs, p);
  }

  const ciOpen = rec.ci.status === "pending" || rec.ci.status === "running";
  s.next = minDefined(
    ciOpen ? s.now + pollOf(p) : null,
    ciOpen ? rec.deadlines.ciMissingBy : null,
    ciOpen ? rec.deadlines.ciBy : null,
    rec.state === "awaiting_approval_and_ci" && !rec.approval ? rec.deadlines.approvalBy : null,
    p.mergeMode === "forge_human" ? s.now + 60_000 : null,
  );
  if (s.next !== null && s.next <= s.now) s.next = s.now + pollOf(p);
}

// ---- merge_ready / merging ----

function stepMergeReady(s: Step, obs: GitOpsObservation, p: GitOpsPolicy): void {
  const rec = s.rec;
  const pr = obs.pr ?? null;
  if (pr && rec.pr && pr.number === rec.pr.number && (pr.state !== "open" || pr.headSha !== rec.pr.headSha)) {
    // The forge moved under us: handle it exactly like the awaiting state does.
    s.to("awaiting_approval_and_ci", "forge_changed", SYSTEM, `PR #${pr.number} changed on the forge (${pr.state}, head ${short(pr.headSha)}) before the merge`);
    return stepAwaiting(s, obs, p);
  }
  if (!approvalBound(rec, rec.pr?.headSha) || rec.ci.status !== "passed") {
    s.to("awaiting_approval_and_ci", "approval_invalid", SYSTEM, "the merge approval or CI no longer matches the PR head or diff");
    clearApproval(s, "The approval no longer matches the PR head or diff");
    s.next = s.now + pollOf(p);
    return;
  }
  if (obs.control.killSwitch || obs.control.autonomy === "L0") {
    const why = obs.control.killSwitch ? "kill switch" : "autonomy L0";
    if (rec.deadlines.heldNotifiedAt === undefined) {
      rec.deadlines = { ...rec.deadlines, heldNotifiedAt: s.now };
      s.note("merge_held", SYSTEM, `merge held: ${why}; re-checked every ${HELD_RECHECK_MS / 1000} s`);
      s.fx({ kind: "notify", eventType: "gitops_merge_held", subject: `Merge of PR #${rec.pr!.number} held: ${why}`, body: oneLine(rec.title) });
    }
    s.next = s.now + HELD_RECHECK_MS;
    return;
  }
  if (rec.deadlines.retryAt !== undefined && s.now < rec.deadlines.retryAt) {
    s.next = rec.deadlines.retryAt;
    return;
  }
  const used = rec.attempts.merge ?? 0;
  if (used >= p.maxAttempts) {
    escalate(s, "merge_blocked", "merge_attempts_exhausted", `merging PR #${rec.pr!.number} failed ${used} time(s); attempt budget exhausted`, evidenceOf(rec, rec.lastError ? [rec.lastError] : []));
    return;
  }
  rec.attempts = { ...rec.attempts, merge: used + 1 };
  rec.deadlines = withoutKeys(rec.deadlines, "retryAt", "heldNotifiedAt");
  s.to("merging", "merge_started", SYSTEM, `merging PR #${rec.pr!.number} at head ${short(rec.approval!.headSha)} (attempt ${used + 1}/${p.maxAttempts}; approved by ${rec.approval!.by})`);
  s.fx({ kind: "merge", expectedHeadSha: rec.approval!.headSha });
  s.next = s.now + 30_000;
}

function merged(s: Step, sha: string, atMs: number, p: GitOpsPolicy) {
  const rec = s.rec;
  rec.merge = { sha, atMs, by: rec.approval?.by ?? null, byKind: rec.approval ? "human" : null };
  rec.lastError = null;
  rec.deadlines = { ...withoutKeys(rec.deadlines, "retryAt"), syncWarnAt: atMs + p.syncWarnAfterMs, syncBy: atMs + p.syncTimeoutMs };
  s.to("awaiting_sync", "merged", SYSTEM, `PR #${rec.pr?.number} merged as ${short(sha)} (approved by ${rec.approval?.by ?? "unknown"}); waiting for ${rec.controller} to sync`, { merge: rec.merge });
  s.fx({ kind: "comment", body: `Merged as ${sha} after approval by ${rec.approval?.by ?? "unknown"}. Waiting for ${rec.controller} to report the sync; the fix counts only after fresh telemetry verifies it.` });
  s.fx({ kind: "notify", eventType: "gitops_merged", subject: `PR #${rec.pr?.number} merged for incident ${rec.incidentId}`, body: `merge ${sha}; awaiting ${rec.controller} sync` });
  s.next = s.now + pollOf(p);
}

function stepMerging(s: Step, obs: GitOpsObservation, p: GitOpsPolicy): void {
  const rec = s.rec;
  const le = obs.lastEffect?.kind === "merge" ? obs.lastEffect : undefined;
  const pr = obs.pr && rec.pr && obs.pr.number === rec.pr.number ? obs.pr : null;
  const leSha = typeof le?.data?.mergeSha === "string" ? (le.data.mergeSha as string) : null;
  const leAt = typeof le?.data?.mergedAtMs === "number" ? (le.data.mergedAtMs as number) : null;
  if (le?.ok && leSha) return merged(s, leSha, leAt ?? s.now, p);
  if (pr?.state === "merged" && pr.mergeSha) return merged(s, pr.mergeSha, pr.mergedAtMs ?? s.now, p);
  if (le && !le.ok) {
    const reason = le.data?.reason as string | undefined;
    if (reason === "already_merged" && leSha) return merged(s, leSha, leAt ?? s.now, p);
    if (reason === "head_changed") {
      if (pr?.headSha && rec.pr) rec.pr = { ...rec.pr, headSha: pr.headSha };
      rec.ci = { status: "pending", checks: [] };
      s.to("awaiting_approval_and_ci", "head_changed", SYSTEM, `merge refused: the PR head changed (${oneLine(le.detail)}); approval cleared, CI restarts`);
      clearApproval(s, "PR head changed before the merge");
      s.fx({ kind: "request_checks" });
      s.next = s.now + pollOf(p);
      return;
    }
    if (reason === "not_mergeable") {
      escalate(
        s,
        "conflict",
        "merge_conflict",
        `PR #${rec.pr?.number} cannot be merged (the base moved with a conflicting change): ${oneLine(le.detail)}. Never resolved by hand; re-plan against the new head`,
        evidenceOf(rec, [le.detail]),
      );
      s.fx({ kind: "close_pr", comment: `Closed by the platform: the base moved with a conflicting change; the incident is escalated for a new plan.` });
      s.fx({ kind: "delete_branch" });
      return;
    }
    if (reason === "blocked") {
      escalate(s, "merge_blocked", "merge_blocked", `merge of PR #${rec.pr?.number} blocked by branch protection: ${oneLine(le.detail)}`, evidenceOf(rec, [le.detail]));
      return;
    }
    // transient (or unknown / already_merged without a SHA): bounded retry with backoff.
    const used = rec.attempts.merge ?? 1;
    rec.lastError = le.detail;
    if (used < p.maxAttempts) {
      rec.deadlines = { ...rec.deadlines, retryAt: s.now + backoffOf(p, used - 1) };
      s.to("merge_ready", "merge_retry_scheduled", SYSTEM, `merge attempt ${used}/${p.maxAttempts} failed (${reason ?? "transient"}): ${oneLine(le.detail)}; retrying at ${iso(rec.deadlines.retryAt!)}`);
      s.next = rec.deadlines.retryAt!;
      return;
    }
    escalate(s, "merge_blocked", "merge_attempts_exhausted", `merging PR #${rec.pr?.number} failed ${used} time(s); attempt budget exhausted: ${oneLine(le.detail)}`, evidenceOf(rec, [le.detail]));
    return;
  }
  if (pr?.state === "closed") {
    escalate(s, "closed_externally", "closed_externally", `PR #${pr.number} was closed on the forge by ${pr.closedBy ?? "someone"} during the merge`, evidenceOf(rec));
    return;
  }
  // No result recorded (the driver died between the merge call and saving): the kill switch still wins; otherwise
  // re-issue the merge (idempotent at the provider through expectedHeadSha: already_merged / head_changed).
  s.to("merge_ready", "merge_result_unknown", SYSTEM, "no merge result was recorded; re-checking before another bounded attempt");
  stepMergeReady(s, obs, p);
}

// ---- awaiting_sync / synced / regressed / sync_timeout ----

function syncTimeout(s: Step, reason: string, obs: GitOpsObservation) {
  const rec = s.rec;
  const st = obs.controller ?? null;
  rec.deadlines = { ...rec.deadlines, lateWatchUntil: s.now + LATE_SYNC_WATCH_MS };
  escalate(
    s,
    "sync_timeout",
    "sync_timeout",
    reason,
    evidenceOf(rec, [
      `controller ${rec.controller}: ${
        st ? `last report ${iso(st.reportedAtMs)}, revision ${st.revision ?? "none"}, health ${st.health}${st.syncWindow && !st.syncWindow.open ? ", sync window closed" : ""}` : "no status"
      }`,
    ]),
    { lastRevision: st?.revision ?? null, lastReportedAtMs: st?.reportedAtMs ?? null, mergeSha: rec.merge?.sha ?? null },
  );
  s.next = s.now + LATE_SYNC_POLL_MS;
}

function confirmedSync(s: Step, conf: { revision: string; syncedAtMs: number; fields: { field: string; value: string }[] }, p: GitOpsPolicy) {
  const rec = s.rec;
  const m = rec.merge!;
  rec.sync = { controller: rec.controller, revision: conf.revision, syncedAtMs: conf.syncedAtMs, fields: conf.fields, confirmedAtMs: s.now };
  rec.lastError = null;
  const shown = conf.fields.map((f) => `${f.field}=${f.value}`).join(", ");
  s.to(
    "synced",
    "sync_confirmed",
    `controller:${rec.controller}`,
    `${rec.controller} synced ${short(conf.revision)} (contains merge ${short(m.sha)}); ${rec.objectRef}: ${shown}. Recovery still needs fresh-telemetry verification`,
    // errata 10: PR opened / merged / synced times kept separately.
    { revision: conf.revision, prOpenedAtMs: rec.createdAtMs, mergedAtMs: m.atMs, syncedAtMs: conf.syncedAtMs, confirmedAtMs: s.now, fields: conf.fields },
  );
  s.fx({ kind: "record_cluster_state", fields: conf.fields });
  const suppressed = rec.strategy === "compensating" || (p.mergeMode === "forge_human" && m.byKind !== "human");
  if (!suppressed) s.fx({ kind: "complete_execution", before: fmtChanges(rec.changes, "from"), after: shown });
  else s.fx({ kind: "notify", eventType: "gitops_synced", subject: `${rec.id} synced at ${short(conf.revision)}`, body: `${rec.objectRef}: ${shown}` });
  s.next = s.now + pollOf(p);
}

function regressed(s: Step, reg: { field: string; value: string; revision: string; trigger: string }) {
  const rec = s.rec;
  const fix = rec.changes.find((c) => c.field === reg.field)?.to;
  const how = reg.trigger === "self_heal" ? "self-healed" : reg.trigger === "interval" ? "re-applied on its interval" : "synced";
  const why = `${rec.objectRef} ${reg.field} is ${reg.value} again (fix ${fix}) after ${rec.controller} ${how} ${short(reg.revision)}: the fix regressed`;
  s.to("regressed", "regressed", `controller:${rec.controller}`, why, { ...reg });
  s.fx({ kind: "notify", eventType: "gitops_regressed", subject: `Fix regressed: ${rec.objectRef} ${reg.field}`, body: why });
  if (reg.trigger === "self_heal") s.fx({ kind: "self_heal_alert", objectRef: rec.objectRef, controller: rec.controller });
  s.next = null;
}

function stepAwaitingSync(s: Step, obs: GitOpsObservation, p: GitOpsPolicy): void {
  const rec = s.rec;
  const m = rec.merge;
  if (!m) return syncTimeout(s, "awaiting sync without a recorded merge", obs);
  // undefined = not observed this step (deadlines still apply); null controller = known to have never reported.
  const observed = obs.controller !== undefined || obs.reports !== undefined;
  if (observed) {
    const reports = obs.reports ?? [];
    const ancestry = obs.ancestry ?? {};
    const v = confirmSync({
      mergeSha: m.sha,
      mergedAtMs: m.atMs,
      objectRef: rec.objectRef,
      changes: rec.changes,
      status: obs.controller ?? null,
      reports,
      ancestry,
      nowMs: s.now,
      staleAfterMs: p.controllerStaleAfterMs,
    });
    if (v.kind === "confirmed") return confirmedSync(s, v, p);
    if (v.kind === "regressed") {
      const conf = findConfirmation({ mergeSha: m.sha, objectRef: rec.objectRef, changes: rec.changes, reports, ancestry });
      if (conf) confirmedSync(s, conf, p);
      return regressed(s, v);
    }
    if (v.kind === "controller_stale") {
      const quiet = v.lastHeardMs === null ? "never reported" : `not reported for ${Math.round((s.now - v.lastHeardMs) / 1000)} s`;
      return syncTimeout(s, `${rec.controller} has ${quiet} (stale after ${Math.round(p.controllerStaleAfterMs / 1000)} s) while merge ${short(m.sha)} waits to sync`, obs);
    }
    if (v.kind === "window_closed") {
      if (v.opensAtMs !== undefined) {
        const by = v.opensAtMs + p.syncTimeoutMs;
        if (by > (rec.deadlines.syncBy ?? 0)) rec.deadlines = { ...rec.deadlines, syncBy: by, syncWarnAt: Math.max(rec.deadlines.syncWarnAt ?? 0, v.opensAtMs + p.syncWarnAfterMs) };
      }
      if (rec.deadlines.windowNotifiedAt === undefined) {
        rec.deadlines = { ...rec.deadlines, windowNotifiedAt: s.now };
        const when = v.opensAtMs !== undefined ? `opens ${iso(v.opensAtMs)}` : "reopening time unknown";
        s.note("sync_window_closed", `controller:${rec.controller}`, `sync window closed (${v.reason ?? "deny window"}; ${when}): the fix is delayed, not failed; sync deadline ${iso(rec.deadlines.syncBy ?? s.now)}`, {
          opensAtMs: v.opensAtMs ?? null,
          syncBy: rec.deadlines.syncBy ?? null,
        });
        s.fx({ kind: "notify", eventType: "gitops_fix_delayed", subject: `Fix delayed by a closed sync window (${rec.objectRef})`, body: `merge ${m.sha} waits for ${rec.controller}; ${when}` });
      }
    } else if (rec.deadlines.windowNotifiedAt !== undefined) {
      rec.deadlines = withoutKeys(rec.deadlines, "windowNotifiedAt"); // window reopened: a later closure notifies again
    }
  }
  if (rec.deadlines.syncBy !== undefined && s.now >= rec.deadlines.syncBy) {
    return syncTimeout(s, `${rec.controller} did not confirm merge ${short(m.sha)} with ${fmtChanges(rec.changes, "to")} by the sync deadline`, obs);
  }
  if (rec.deadlines.syncWarnAt !== undefined && s.now >= rec.deadlines.syncWarnAt && rec.deadlines.syncWarnedAt === undefined) {
    rec.deadlines = { ...rec.deadlines, syncWarnedAt: s.now };
    s.note("sync_delayed", SYSTEM, `${rec.controller} has not confirmed merge ${short(m.sha)} yet (${Math.round((s.now - m.atMs) / 1000)} s after merge)`);
    s.fx({ kind: "notify", eventType: "gitops_sync_delayed", subject: `Sync delayed: ${rec.objectRef}`, body: `merge ${m.sha}; deadline ${iso(rec.deadlines.syncBy ?? s.now)}` });
  }
  s.next = minDefined(s.now + pollOf(p), rec.deadlines.syncWarnedAt === undefined ? rec.deadlines.syncWarnAt : null, rec.deadlines.syncBy);
  if (s.next !== null && s.next <= s.now) s.next = s.now + pollOf(p);
}

/** Only a fresh-telemetry verification verdict moves synced → verified (R12: recovered AND cause removed). */
function verificationVerdict(s: Step, obs: GitOpsObservation): boolean {
  const v = obs.verification;
  if (!v) return false;
  const rec = s.rec;
  if (rec.state === "synced" && v.recovered && v.causeRemoved) {
    s.to("verified", "verification_recovered", SYSTEM, `fresh telemetry after the sync verified recovery (symptom resolved: ${v.symptomResolved}, cause removed: ${v.causeRemoved})`, { ...v });
    return true;
  }
  const why =
    rec.state === "regressed" ? "verification failed: the fix regressed after the sync" : `verification not recovered (symptom resolved: ${v.symptomResolved}, cause removed: ${v.causeRemoved})`;
  s.to("verification_failed", "verification_failed", SYSTEM, why, { ...v });
  if (v.worseThanBefore && rec.merge) {
    s.fx({ kind: "propose_compensation", changes: invertChanges(rec.changes), reason: `${why}; the error rate is worse than before the change` });
  }
  return true;
}

function stepSynced(s: Step, obs: GitOpsObservation, p: GitOpsPolicy): void {
  const rec = s.rec;
  if (rec.sync && obs.reports) {
    const reg = detectRegression({ objectRef: rec.objectRef, changes: rec.changes, confirmed: { revision: rec.sync.revision, syncedAtMs: rec.sync.syncedAtMs }, reports: obs.reports });
    if (reg) {
      regressed(s, reg);
      if (obs.verification) verificationVerdict(s, obs);
      return;
    }
  }
  if (verificationVerdict(s, obs)) return;
  s.next = s.now + pollOf(p);
}

function stepSyncTimeout(s: Step, obs: GitOpsObservation): void {
  const rec = s.rec;
  const until = rec.deadlines.lateWatchUntil ?? 0;
  if (rec.sync || !rec.merge || s.now > until) {
    s.next = null;
    return;
  }
  if (obs.controller !== undefined || obs.reports !== undefined) {
    const conf = findConfirmation({ mergeSha: rec.merge.sha, objectRef: rec.objectRef, changes: rec.changes, reports: obs.reports ?? [], ancestry: obs.ancestry ?? {} });
    if (conf) {
      rec.sync = { controller: rec.controller, revision: conf.revision, syncedAtMs: conf.syncedAtMs, fields: conf.fields, confirmedAtMs: s.now };
      s.note("synced_late", `controller:${rec.controller}`, `late sync (audit only; the incident was already escalated): ${rec.controller} applied ${short(conf.revision)} at ${iso(conf.syncedAtMs)}`, {
        revision: conf.revision,
        mergedAtMs: rec.merge.atMs,
        syncedAtMs: conf.syncedAtMs,
      });
      s.fx({ kind: "record_cluster_state", fields: conf.fields });
      s.fx({ kind: "notify", eventType: "gitops_synced_late", subject: `Late sync of ${rec.objectRef}`, body: `merge ${rec.merge.sha} synced late at ${short(conf.revision)}` });
      s.next = null;
      return;
    }
  }
  s.next = Math.min(s.now + LATE_SYNC_POLL_MS, until);
}

/** One pure step of the remediation PR state machine. Terminal and compensating records absorb every observation. */
export function decideGitOpsStep(rec: GitOpsRemediationRecord, obs: GitOpsObservation, policy: GitOpsPolicy): GitOpsDecision {
  const s = new Step(rec, obs.nowMs);
  switch (rec.state) {
    case "opening":
      stepOpening(s, obs, policy);
      break;
    case "awaiting_approval_and_ci":
    case "approval_timeout":
      stepAwaiting(s, obs, policy);
      break;
    case "merge_ready":
      stepMergeReady(s, obs, policy);
      break;
    case "merging":
      stepMerging(s, obs, policy);
      break;
    case "awaiting_sync":
      stepAwaitingSync(s, obs, policy);
      break;
    case "synced":
      stepSynced(s, obs, policy);
      break;
    case "regressed":
      if (!verificationVerdict(s, obs)) s.next = null;
      break;
    case "sync_timeout":
      stepSyncTimeout(s, obs);
      break;
    default:
      // terminal states, and "compensating" (settled by settleCompensation), absorb every observation
      return { record: rec, effects: [], events: [], nextCheckAtMs: null };
  }
  return s.done();
}

/**
 * The spec's "human approval" step of the PR: a named human with the approver role, bound to the exact head SHA and
 * diff digest the human saw. Agents and systems can never approve. Approval alone never merges: the next driver step
 * merges only with CI green and the kill switch off.
 */
export function applyMergeDecision(
  rec: GitOpsRemediationRecord,
  a: GitOpsApproval,
  policy: GitOpsPolicy,
  nowMs: number,
): { ok: true; decision: GitOpsDecision } | { ok: false; code: "NOT_AWAITING" | "STALE_HEAD" | "DIFF_CHANGED" | "WRONG_ROLE" | "NOT_HUMAN"; message: string } {
  const awaiting = rec.state === "awaiting_approval_and_ci" || rec.state === "approval_timeout";
  if (a.decision === "approved") {
    if (!awaiting || !rec.pr) return { ok: false, code: "NOT_AWAITING", message: `remediation ${rec.id} is ${rec.state}; it is not awaiting a merge approval` };
    if (policy.mergeMode !== "platform") return { ok: false, code: "NOT_AWAITING", message: `the connection's merge mode is forge_human: merge PR #${rec.pr.number} on the forge` };
  } else if (!(awaiting || rec.state === "merge_ready")) {
    return { ok: false, code: "NOT_AWAITING", message: `remediation ${rec.id} is ${rec.state}; there is nothing to reject` };
  }
  if (a.actorKind !== "human" || !a.by || !a.by.trim()) return { ok: false, code: "NOT_HUMAN", message: "only a named human can decide a merge; agents and systems cannot" };
  if (a.role !== policy.approverRole) return { ok: false, code: "WRONG_ROLE", message: `merge decisions on this remediation need role ${policy.approverRole}, not ${a.role}` };
  const reason = a.reason ? oneLine(a.reason).slice(0, 500) : "";
  const s = new Step(rec, nowMs);
  if (a.decision === "approved") {
    if (a.headSha !== rec.pr!.headSha) return { ok: false, code: "STALE_HEAD", message: `the approval is for head ${short(a.headSha)} but PR #${rec.pr!.number} is at ${short(rec.pr!.headSha)}; review the current head` };
    if (a.diffDigest !== rec.diffDigest) return { ok: false, code: "DIFF_CHANGED", message: "the diff changed since it was shown; review it again" };
    s.rec.approval = { ...a, atMs: nowMs, ...(reason ? { reason } : {}) };
    const what = `merge approved by ${a.by} (${a.role}) for head ${short(a.headSha)}${reason ? `: ${reason}` : ""}`;
    if (s.rec.state === "approval_timeout") s.to("awaiting_approval_and_ci", "merge_approved", a.by, `${what} (after the approval timeout)`);
    else s.note("merge_approved", a.by, what);
    if (s.rec.ci.status === "passed") s.to("merge_ready", "approved_and_green", a.by, "approved and CI green; the next step merges unless the kill switch is on");
    s.next = nowMs;
    return { ok: true, decision: s.done() };
  }
  s.rec.approval = { ...a, atMs: nowMs, ...(reason ? { reason } : {}) };
  s.to("rejected", "merge_rejected", a.by, `merge rejected by ${a.by} (${a.role})${reason ? `: ${reason}` : ""}; PR closed, the incident stays for a human to re-plan or escalate`);
  s.fx({ kind: "close_pr", comment: `Rejected by ${a.by} (${a.role}).${reason ? `\n\n${quoteUntrusted(reason)}` : ""}` });
  s.fx({ kind: "delete_branch" });
  s.fx({ kind: "notify", eventType: "gitops_rejected", subject: `PR ${rec.pr ? `#${rec.pr.number} ` : ""}rejected for incident ${rec.incidentId}`, body: reason || "no reason given" });
  return { ok: true, decision: s.done() };
}

/**
 * Human cancel. Before the merge: close the PR and delete the branch (when rec.pr is null the driver finds the PR by
 * branch). During "merging" it is deferred (the merge may be in flight; one event "cancel_deferred", nothing changes).
 * After the merge: cancelled + propose_compensation (the inverse field changes, as a new PR needing approval).
 */
export function cancelRemediation(rec: GitOpsRemediationRecord, by: string, reason: string, nowMs: number): GitOpsDecision {
  if (isTerminal(rec.state) || rec.state === "compensating") return { record: rec, effects: [], events: [], nextCheckAtMs: null };
  const s = new Step(rec, nowMs);
  const why = oneLine(reason).slice(0, 500);
  if (rec.state === "merging") {
    s.note("cancel_deferred", by, `cancel by ${by} deferred: a merge is in flight; retry after its result`);
    s.next = nowMs;
    return s.done();
  }
  if (!rec.merge) {
    s.to("cancelled", "cancelled", by, `cancelled by ${by} before merge${why ? `: ${why}` : ""}; PR closed and branch deleted`);
    s.fx({ kind: "close_pr", comment: `Cancelled by ${by}.${why ? `\n\n${quoteUntrusted(why)}` : ""}` });
    s.fx({ kind: "delete_branch" });
    return s.done();
  }
  s.to("cancelled", "cancelled_after_merge", by, `cancelled by ${by} after merge ${short(rec.merge.sha)}${why ? `: ${why}` : ""}; a compensating PR is proposed (needs its own approval)`);
  s.fx({ kind: "propose_compensation", changes: invertChanges(rec.changes), reason: `cancelled by ${by} after merge${why ? `: ${why}` : ""}` });
  return s.done();
}

/**
 * Post-merge compensation: a NEW record (strategy "compensating", compensates=original.id, changes=invertChanges)
 * that opens its own PR and needs its own human merge approval (never auto-merged). The original moves to
 * "compensating" until settleCompensation.
 */
export function beginCompensation(
  original: GitOpsRemediationRecord,
  i: { id: string; baseSha: string; reason: string; by: string; branch?: string; title?: string; body?: string },
  nowMs: number,
): { ok: true; original: GitOpsDecision; compensation: GitOpsDecision } | { ok: false; code: "NOT_MERGED" | "ALREADY_COMPENSATING"; message: string } {
  if (!original.merge) return { ok: false, code: "NOT_MERGED", message: `remediation ${original.id} never merged: cancel it instead (that closes the PR)` };
  if (original.state === "compensating" || original.state === "compensated" || original.state === "compensation_failed" || original.strategy === "compensating") {
    return { ok: false, code: "ALREADY_COMPENSATING", message: `remediation ${original.id} is ${original.state} (${original.strategy}); it cannot be compensated again` };
  }
  const changes = invertChanges(original.changes);
  const diffDigest = diffDigestOf(original.path, changes, i.baseSha);
  const branch = i.branch ?? remediationBranchName({ incidentId: original.incidentId, actionId: original.actionId, strategy: "compensating", diffDigest });
  const why = oneLine(i.reason).slice(0, 500);
  const compensation = newRemediationRecord({
    id: i.id,
    incidentId: original.incidentId,
    runId: original.runId,
    planId: original.planId,
    actionId: original.actionId,
    connectionId: original.connectionId,
    repositoryId: original.repositoryId,
    targetBranch: original.targetBranch,
    controller: original.controller,
    strategy: "compensating",
    compensates: original.id,
    causeCommit: original.merge.sha,
    baseSha: i.baseSha,
    path: original.path,
    objectRef: original.objectRef,
    changes,
    argsDigest: digestOf({ compensates: original.id, changes }),
    diffDigest,
    branch,
    title: i.title ?? `Compensate ${original.id}: restore ${changes.map((c) => `${c.field.split(".").pop()} ${c.to}`).join(", ")} on ${original.objectRef}`,
    body:
      i.body ??
      [
        `Compensating change for ${original.id} (merge ${original.merge.sha}), requested by ${i.by}.`,
        quoteUntrusted(why || "no reason given"),
        ...changes.map((c) => `- \`${c.field}\`: ${c.from} → ${c.to}`),
        "",
        "Needs its own approval by a named human and a green CI; never auto-merged.",
      ].join("\n"),
    createdAtMs: nowMs,
  });
  const s = new Step(original, nowMs);
  s.rec.attempts = { ...s.rec.attempts, compensate: (s.rec.attempts.compensate ?? 0) + 1 };
  s.to("compensating", "compensation_started", i.by, `compensation ${i.id} opened by ${i.by}${why ? `: ${why}` : ""}`, { compensationId: i.id, changes });
  s.next = null;
  return { ok: true, original: s.done(), compensation };
}

/** Original → "compensated" when the compensating record synced/verified, "compensation_failed" when it ended otherwise; null while it runs. */
export function settleCompensation(original: GitOpsRemediationRecord, compensation: GitOpsRemediationRecord, nowMs: number): GitOpsDecision | null {
  if (original.state !== "compensating" || compensation.compensates !== original.id || compensation.strategy !== "compensating") return null;
  const s = new Step(original, nowMs);
  if (compensation.state === "synced" || compensation.state === "verified") {
    s.to("compensated", "compensation_synced", SYSTEM, `compensation ${compensation.id} merged and synced at ${short(compensation.sync?.revision)}`, { compensationId: compensation.id });
    return s.done();
  }
  if (isTerminal(compensation.state)) {
    const reason = `compensation ${compensation.id} ended ${compensation.state}${compensation.lastError ? `: ${compensation.lastError}` : ""}`;
    escalate(s, "compensation_failed", "compensation_failed", reason, evidenceOf(original, [reason]), { compensationId: compensation.id });
    return s.done();
  }
  return null;
}

/**
 * Policy for one connection. Bounded everywhere: 3 attempts with 5/15/45 s backoff for mutations, a deadline for
 * every wait. ciMissingAfter = min(5 min, CI timeout); sync warns after 2 reconcile intervals; the controller is
 * stale after 3 missed intervals.
 */
export function policyFrom(
  conn: { ciTimeoutS: number; syncTimeoutS: number; requiredChecks: string[]; mergeMode: "platform" | "forge_human" },
  safety: { approvalTimeoutMinutes: number },
  approverRole: string,
  reconcileIntervalSeconds: number,
): GitOpsPolicy {
  const intervalMs = Math.max(1, reconcileIntervalSeconds || 0) * 1000;
  const ciTimeoutMs = Math.max(1, conn.ciTimeoutS) * 1000;
  const syncTimeoutMs = Math.max(1, conn.syncTimeoutS) * 1000;
  return {
    approvalTimeoutMs: Math.max(1, safety.approvalTimeoutMinutes) * MIN,
    ciTimeoutMs,
    ciMissingAfterMs: Math.min(5 * MIN, ciTimeoutMs),
    syncTimeoutMs,
    syncWarnAfterMs: Math.min(2 * intervalMs, syncTimeoutMs),
    controllerStaleAfterMs: 3 * intervalMs,
    maxAttempts: 3,
    backoffMs: [5_000, 15_000, 45_000],
    requiredChecks: [...conn.requiredChecks],
    approverRole,
    mergeMode: conn.mergeMode,
  };
}
