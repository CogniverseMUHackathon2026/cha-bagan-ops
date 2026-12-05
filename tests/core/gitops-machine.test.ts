// GitOps remediation PR state machine (design §4): every transition, bounded retries, human-only merge approval,
// CI failed/missing, kill switch, delayed sync, sync window, late sync, regression, verification, compensation.
// Pure: no I/O, a fixed clock, generated ids (no scenario or incident ids are hardcoded).

import { describe, expect, it } from "vitest";
import {
  GITOPS_TERMINAL,
  applyMergeDecision,
  beginCompensation,
  cancelRemediation,
  decideGitOpsStep,
  diffDigestOf,
  invertChanges,
  isTerminal,
  materializeOpenPrInput,
  newRemediationRecord,
  policyFrom,
  settleCompensation,
  type CheckResult,
  type ControllerStatus,
  type ControllerSyncReport,
  type FieldChange,
  type GitOpsApproval,
  type GitOpsDecision,
  type GitOpsEffect,
  type GitOpsObservation,
  type GitOpsPolicy,
  type GitOpsRemediationRecord,
  type PullRequestRef,
  type PullRequestState,
} from "@ops/core";

const MIN = 60_000;
const T0 = Date.parse("2026-12-05T02:00:00Z");
const CONTROLLER = "mesh-sync-test";
const REPO = "local/mesh-test";
const OBJ = "DestinationRule/ledger-service";
const PATH = "destinationrules/ledger-service.json";
const FIELD = "trafficPolicy.connectionPool.tcp.maxConnections";
const CHANGES: FieldChange[] = [{ field: FIELD, from: "20", to: "200" }];
const BASE = "b".repeat(40);
const HEAD1 = "1".repeat(40);
const HEAD2 = "2".repeat(40);
const MERGE = "m".repeat(40);
const LATER = "l".repeat(40);
const ROLE = "platform-engineer";

let n = 0;
const uid = (p: string) => `${p}-${Date.now().toString(36)}-${++n}`;

const policy: GitOpsPolicy = policyFrom({ ciTimeoutS: 600, syncTimeoutS: 300, requiredChecks: [], mergeMode: "platform" }, { approvalTimeoutMinutes: 15 }, ROLE, 10);
const forgePolicy: GitOpsPolicy = { ...policy, mergeMode: "forge_human" };

function create(over: Partial<Parameters<typeof newRemediationRecord>[0]> = {}): GitOpsDecision {
  const incidentId = uid("INC");
  return newRemediationRecord({
    id: uid("GRM"),
    incidentId,
    runId: uid("RUN"),
    planId: uid("PLAN"),
    actionId: uid("ACT"),
    connectionId: uid("GRC"),
    repositoryId: REPO,
    targetBranch: "main",
    controller: CONTROLLER,
    strategy: "commit_revert",
    compensates: null,
    causeCommit: "c".repeat(40),
    baseSha: BASE,
    path: PATH,
    objectRef: OBJ,
    changes: CHANGES,
    argsDigest: "args",
    diffDigest: diffDigestOf(PATH, CHANGES, BASE),
    branch: `ops/revert/${incidentId.toLowerCase()}/x`,
    title: "Revert: restore maxConnections 200",
    body: "body",
    createdAtMs: T0,
    ...over,
  });
}

const obs = (nowMs: number, extra: Partial<GitOpsObservation> = {}): GitOpsObservation => ({ nowMs, control: { killSwitch: false, autonomy: "L2" }, ...extra });
const prRef = (rec: GitOpsRemediationRecord, headSha = HEAD1): PullRequestRef => ({ number: 7, url: "local://pr/7", branch: rec.branch, headSha, baseSha: BASE });
const prState = (over: Partial<PullRequestState> = {}): PullRequestState => ({
  number: 7,
  url: "local://pr/7",
  state: "open",
  headSha: HEAD1,
  mergeable: true,
  mergeSha: null,
  mergedAtMs: null,
  mergedBy: null,
  mergedByKind: null,
  closedBy: null,
  ...over,
});
const check = (name: string, conclusion: CheckResult["conclusion"], headSha = HEAD1, status: CheckResult["status"] = "completed"): CheckResult => ({
  name,
  status,
  conclusion: status === "completed" ? conclusion : null,
  source: "local",
  headSha,
});
const approval = (rec: GitOpsRemediationRecord, over: Partial<GitOpsApproval> = {}): GitOpsApproval => ({
  decision: "approved",
  by: "alice",
  role: ROLE,
  actorKind: "human",
  headSha: rec.pr?.headSha ?? HEAD1,
  diffDigest: rec.diffDigest,
  atMs: T0,
  ...over,
});
const kinds = (d: GitOpsDecision) => d.effects.map((e) => e.kind);
const effect = <K extends GitOpsEffect["kind"]>(d: GitOpsDecision, k: K) => d.effects.find((e) => e.kind === k) as Extract<GitOpsEffect, { kind: K }> | undefined;

function opened(p: GitOpsPolicy = policy, over: Partial<Parameters<typeof newRemediationRecord>[0]> = {}): GitOpsRemediationRecord {
  const c = create(over);
  return decideGitOpsStep(c.record, obs(T0 + 1000, { lastEffect: { kind: "open_pr", ok: true, transient: false, detail: "opened", data: { pr: prRef(c.record) } } }), p).record;
}
function green(rec: GitOpsRemediationRecord, at = T0 + 2 * MIN): GitOpsRemediationRecord {
  return decideGitOpsStep(rec, obs(at, { checks: [check("validate-mesh", "success", rec.pr!.headSha)] }), policy).record;
}
function approved(rec: GitOpsRemediationRecord, at = T0 + 3 * MIN): GitOpsRemediationRecord {
  const r = applyMergeDecision(rec, approval(rec), policy, at);
  if (!r.ok) throw new Error(r.message);
  return r.decision.record;
}
function mergingRec(): GitOpsRemediationRecord {
  const d = decideGitOpsStep(approved(green(opened())), obs(T0 + 4 * MIN), policy);
  expect(d.record.state).toBe("merging");
  return d.record;
}
const MERGED_AT = T0 + 5 * MIN;
function awaitingSync(): GitOpsRemediationRecord {
  const d = decideGitOpsStep(mergingRec(), obs(MERGED_AT, { lastEffect: { kind: "merge", ok: true, transient: false, detail: "merged", data: { mergeSha: MERGE, mergedAtMs: MERGED_AT } } }), policy);
  expect(d.record.state).toBe("awaiting_sync");
  return d.record;
}
const status = (over: Partial<ControllerStatus> = {}): ControllerStatus => ({
  controller: CONTROLLER,
  repositoryId: REPO,
  branch: "main",
  revision: MERGE,
  syncedAtMs: MERGED_AT + 10_000,
  reportedAtMs: MERGED_AT + 10_000,
  kind: "argocd",
  selfHeal: true,
  reconcileIntervalSeconds: 10,
  syncWindow: { open: true },
  health: "healthy",
  drift: [],
  ...over,
});
const report = (revision: string, value: string, at: number, trigger: ControllerSyncReport["trigger"] = "new_revision", over: Partial<ControllerSyncReport> = {}): ControllerSyncReport => ({
  reportId: uid("rep"),
  controller: CONTROLLER,
  repositoryId: REPO,
  branch: "main",
  revision,
  syncedAtMs: at,
  trigger,
  changed: [],
  objects: [{ objectRef: OBJ, path: PATH, fields: { [FIELD]: value, "trafficPolicy.connectionPool.http.http1MaxPendingRequests": "10" } }],
  selfHealReverts: [],
  ...over,
});
function synced(): GitOpsRemediationRecord {
  const at = MERGED_AT + 10_000;
  const d = decideGitOpsStep(awaitingSync(), obs(at + 1000, { controller: status(), reports: [report(MERGE, "200", at)], ancestry: { [MERGE]: true } }), policy);
  expect(d.record.state).toBe("synced");
  return d.record;
}

describe("gitops machine: creation and opening (design §4 rows 1-3)", () => {
  it("newRemediationRecord → opening with one open_pr effect carrying trailers but no file bytes", () => {
    const d = create();
    expect(d.record.state).toBe("opening");
    expect(d.record.version).toBe(1);
    expect(d.record.attempts.open).toBe(1);
    expect(kinds(d)).toEqual(["open_pr"]);
    const input = effect(d, "open_pr")!.input;
    expect(input.branch).toBe(d.record.branch);
    expect(input.baseSha).toBe(BASE);
    expect(input.files).toEqual([{ path: PATH, content: "", expectedBlobSha: "" }]);
    expect(input.commitMessage).toContain(`Incident: ${d.record.incidentId}`);
    expect(input.commitMessage).toContain(`Ops-Idempotency-Key: ${input.idempotencyKey}`);
    expect(input.commitMessage).toContain(`Reverts: ${"c".repeat(40)}`);
    expect(input.author.name).toBe("cha-bagan-ops[bot]");
    expect(d.events[0]).toMatchObject({ from: null, to: "opening", trigger: "execute" });
  });

  it("materializeOpenPrInput patches the base file (types kept) and binds the blob SHA; a moved file refuses", () => {
    const d = create();
    const input = effect(d, "open_pr")!.input;
    const file = { path: PATH, blobSha: "blob1", content: `{\n  "spec": {\n    "trafficPolicy": { "connectionPool": { "tcp": { "maxConnections": 20 } } }\n  }\n}\n` };
    const m = materializeOpenPrInput(input, d.record, file);
    expect(m.ok).toBe(true);
    if (m.ok) {
      expect(m.input.files[0].expectedBlobSha).toBe("blob1");
      expect(JSON.parse(m.input.files[0].content).spec.trafficPolicy.connectionPool.tcp.maxConnections).toBe(200);
    }
    const moved = materializeOpenPrInput(input, d.record, { ...file, content: file.content.replace("20", "50") });
    expect(moved).toMatchObject({ ok: false, code: "FIELD_MISMATCH" });
    expect(materializeOpenPrInput(input, d.record, null)).toMatchObject({ ok: false, code: "FILE_NOT_FOUND" });
  });

  it("opening + ok → awaiting_approval_and_ci with request_checks, notify and deadlines", () => {
    const c = create();
    const d = decideGitOpsStep(c.record, obs(T0 + 1000, { lastEffect: { kind: "open_pr", ok: true, transient: false, detail: "", data: { pr: prRef(c.record) } } }), policy);
    expect(d.record.state).toBe("awaiting_approval_and_ci");
    expect(d.record.pr?.number).toBe(7);
    expect(kinds(d)).toEqual(["request_checks", "notify"]);
    expect(effect(d, "notify")!.eventType).toBe("gitops_merge_approval_needed");
    expect(d.record.deadlines).toMatchObject({ approvalBy: T0 + 1000 + 15 * MIN, ciBy: T0 + 1000 + 10 * MIN, ciMissingBy: T0 + 1000 + 5 * MIN });
    expect(d.nextCheckAtMs).not.toBeNull();
    expect(c.record.state).toBe("opening"); // input never mutated
  });

  it("transient open failures retry with backoff 5/15 s and stop at the attempt budget → open_failed + escalate", () => {
    let rec = create().record;
    const fail = (at: number) => decideGitOpsStep(rec, obs(at, { lastEffect: { kind: "open_pr", ok: false, transient: true, detail: "503" } }), policy);
    let d = fail(T0 + 1000);
    expect(d.record.state).toBe("opening");
    expect(d.effects).toEqual([]);
    expect(d.record.deadlines.retryAt).toBe(T0 + 1000 + 5_000);
    rec = d.record;
    // before retryAt: nothing happens
    d = decideGitOpsStep(rec, obs(T0 + 2000), policy);
    expect(d.effects).toEqual([]);
    expect(d.nextCheckAtMs).toBe(T0 + 6000);
    // after retryAt: second attempt
    d = decideGitOpsStep(rec, obs(T0 + 7000), policy);
    expect(kinds(d)).toEqual(["open_pr"]);
    expect(d.record.attempts.open).toBe(2);
    rec = d.record;
    d = fail(T0 + 8000);
    expect(d.record.deadlines.retryAt).toBe(T0 + 8000 + 15_000);
    rec = decideGitOpsStep(d.record, obs(T0 + 30_000), policy).record;
    expect(rec.attempts.open).toBe(3);
    d = fail(T0 + 31_000);
    expect(d.record.state).toBe("open_failed");
    expect(kinds(d)).toContain("escalate_incident");
    expect(d.nextCheckAtMs).toBeNull();
  });

  it("a non-transient open failure → open_failed at once", () => {
    const d = decideGitOpsStep(create().record, obs(T0 + 1000, { lastEffect: { kind: "open_pr", ok: false, transient: false, detail: "FIELD_MISMATCH" } }), policy);
    expect(d.record.state).toBe("open_failed");
    expect(effect(d, "escalate_incident")!.reason).toContain("FIELD_MISMATCH");
  });

  it("no result recorded (driver died) re-issues the idempotent open_pr until the budget, never forever", () => {
    let rec = create().record;
    const seen: number[] = [];
    for (let i = 0; i < 6 && !isTerminal(rec.state); i++) {
      const d = decideGitOpsStep(rec, obs(T0 + (i + 1) * 60_000), policy);
      seen.push(d.effects.filter((e) => e.kind === "open_pr").length);
      rec = d.record;
    }
    expect(seen.reduce((a, b) => a + b, 0)).toBe(2); // attempts 2 and 3 (1 came with creation)
    expect(rec.state).toBe("open_failed");
  });
});

describe("gitops machine: CI (rows 4-6) — no CI is never green", () => {
  it("running checks → ci running; all green → passed (no merge without approval)", () => {
    let rec = opened();
    let d = decideGitOpsStep(rec, obs(T0 + MIN, { checks: [check("validate-mesh", null, HEAD1, "in_progress")] }), policy);
    expect(d.record.ci.status).toBe("running");
    rec = d.record;
    d = decideGitOpsStep(rec, obs(T0 + 2 * MIN, { checks: [check("validate-mesh", "success")] }), policy);
    expect(d.record.ci.status).toBe("passed");
    expect(d.record.state).toBe("awaiting_approval_and_ci");
    expect(kinds(d)).not.toContain("merge");
  });

  it("a failing check → ci_failed; compensation of open_pr in reverse order: close_pr, delete_branch, then escalate", () => {
    const d = decideGitOpsStep(opened(), obs(T0 + MIN, { checks: [check("validate-mesh", "failure"), check("lint", "success")] }), policy);
    expect(d.record.state).toBe("ci_failed");
    expect(d.record.ci.status).toBe("failed");
    expect(kinds(d)).toEqual(["close_pr", "delete_branch", "escalate_incident", "notify"]);
  });

  it("checks for an older head are ignored", () => {
    const d = decideGitOpsStep(opened(), obs(T0 + MIN, { checks: [check("validate-mesh", "failure", HEAD2)] }), policy);
    expect(d.record.state).toBe("awaiting_approval_and_ci");
    expect(d.record.ci.status).toBe("pending");
  });

  it("zero checks stay pending before ciMissingBy, then → ci_failed (missing)", () => {
    const rec = opened();
    expect(decideGitOpsStep(rec, obs(T0 + 4 * MIN, { checks: [] }), policy).record.ci.status).toBe("pending");
    const d = decideGitOpsStep(rec, obs(rec.deadlines.ciMissingBy!, { checks: [] }), policy);
    expect(d.record.state).toBe("ci_failed");
    expect(d.record.ci.status).toBe("missing");
    expect(d.events.at(-1)!.trigger).toBe("ci_missing");
    expect(kinds(d)).toEqual(["close_pr", "delete_branch", "escalate_incident", "notify"]);
  });

  it("a required check that never reports is missing even when other checks pass", () => {
    const p = { ...policy, requiredChecks: ["validate-mesh"] };
    const rec = opened(p);
    const d1 = decideGitOpsStep(rec, obs(T0 + MIN, { checks: [check("lint", "success")] }), p);
    expect(d1.record.ci.status).toBe("running");
    const d2 = decideGitOpsStep(d1.record, obs(rec.deadlines.ciMissingBy!, { checks: [check("lint", "success")] }), p);
    expect(d2.record.state).toBe("ci_failed");
    expect(d2.record.lastError).toContain("validate-mesh");
  });

  it("CI still running at ciBy → ci_failed (timeout)", () => {
    const rec = opened();
    const d = decideGitOpsStep(rec, obs(rec.deadlines.ciBy!, { checks: [check("validate-mesh", null, HEAD1, "in_progress")] }), policy);
    expect(d.record.state).toBe("ci_failed");
    expect(d.events.at(-1)!.trigger).toBe("ci_timeout");
  });
});

describe("gitops machine: merge approval rules (human only, right role, bound to head + diff)", () => {
  it("an agent or system cannot approve (NOT_HUMAN)", () => {
    const rec = green(opened());
    expect(applyMergeDecision(rec, approval(rec, { actorKind: "agent" }), policy, T0)).toMatchObject({ ok: false, code: "NOT_HUMAN" });
    expect(applyMergeDecision(rec, approval(rec, { actorKind: "system" }), policy, T0)).toMatchObject({ ok: false, code: "NOT_HUMAN" });
  });

  it("the wrong role is refused (WRONG_ROLE)", () => {
    const rec = green(opened());
    expect(applyMergeDecision(rec, approval(rec, { role: "sre-on-call" }), policy, T0)).toMatchObject({ ok: false, code: "WRONG_ROLE" });
  });

  it("a stale head or a changed diff is refused (STALE_HEAD, DIFF_CHANGED)", () => {
    const rec = green(opened());
    expect(applyMergeDecision(rec, approval(rec, { headSha: HEAD2 }), policy, T0)).toMatchObject({ ok: false, code: "STALE_HEAD" });
    expect(applyMergeDecision(rec, approval(rec, { diffDigest: "other" }), policy, T0)).toMatchObject({ ok: false, code: "DIFF_CHANGED" });
  });

  it("not awaiting → NOT_AWAITING (still opening; forge_human merges on the forge)", () => {
    const c = create();
    expect(applyMergeDecision(c.record, approval(c.record), policy, T0)).toMatchObject({ ok: false, code: "NOT_AWAITING" });
    const f = opened(forgePolicy);
    expect(applyMergeDecision(f, approval(f), forgePolicy, T0)).toMatchObject({ ok: false, code: "NOT_AWAITING" });
  });

  it("approval before CI is recorded but does not merge; CI green then merges in the same step", () => {
    const rec = approved(opened());
    expect(rec.state).toBe("awaiting_approval_and_ci");
    expect(rec.approval?.by).toBe("alice");
    const d = decideGitOpsStep(rec, obs(T0 + 4 * MIN, { checks: [check("validate-mesh", "success")] }), policy);
    expect(d.record.state).toBe("merging");
    expect(effect(d, "merge")!.expectedHeadSha).toBe(HEAD1);
    expect(d.events.map((e) => e.to)).toEqual(["awaiting_approval_and_ci", "merge_ready", "merging"]);
  });

  it("approval with CI green → merge_ready; the next step merges with expectedHeadSha", () => {
    const r = applyMergeDecision(green(opened()), approval(green(opened())), policy, T0 + 3 * MIN);
    expect(r.ok && r.decision.record.state).toBe("merge_ready");
    expect(r.ok && r.decision.effects).toEqual([]);
    const d = decideGitOpsStep(r.ok ? r.decision.record : (null as never), obs(T0 + 3 * MIN + 1), policy);
    expect(d.record.state).toBe("merging");
    expect(d.record.attempts.merge).toBe(1);
  });

  it("rejection → rejected, PR closed and branch deleted, no escalation by the machine", () => {
    const rec = green(opened());
    const r = applyMergeDecision(rec, approval(rec, { decision: "rejected", reason: "not now\n@someone" }), policy, T0 + 3 * MIN);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.decision.record.state).toBe("rejected");
      expect(kinds(r.decision)).toEqual(["close_pr", "delete_branch", "notify"]);
      expect(effect(r.decision, "close_pr")!.comment).not.toContain("@someone");
    }
  });

  it("head changed on the forge clears the approval, comments and restarts CI", () => {
    const rec = approved(opened());
    const d = decideGitOpsStep(rec, obs(T0 + 4 * MIN, { pr: prState({ headSha: HEAD2 }) }), policy);
    expect(d.record.approval).toBeNull();
    expect(d.record.pr?.headSha).toBe(HEAD2);
    expect(d.record.ci.status).toBe("pending");
    expect(kinds(d)).toEqual(["comment", "request_checks"]);
    expect(effect(d, "comment")!.body).toMatch(/Re-approve/);
  });
});

describe("gitops machine: approval timeout (row 9) — escalates, never auto-approves", () => {
  it("approvalBy passes with no decision → approval_timeout + escalate; the PR stays open; nothing merges", () => {
    const rec = green(opened());
    const d = decideGitOpsStep(rec, obs(rec.deadlines.approvalBy!), policy);
    expect(d.record.state).toBe("approval_timeout");
    expect(d.record.approval).toBeNull();
    expect(kinds(d)).toEqual(["escalate_incident", "notify"]);
    expect(kinds(d)).not.toContain("close_pr");
    expect(kinds(d)).not.toContain("merge");
    // later ticks never escalate again and never merge
    const again = decideGitOpsStep(d.record, obs(rec.deadlines.approvalBy! + 10 * MIN), policy);
    expect(again.effects).toEqual([]);
    expect(again.record.state).toBe("approval_timeout");
    expect(again.nextCheckAtMs).toBeNull(); // waiting for a human only
  });

  it("a human may still approve after the timeout", () => {
    const rec = green(opened());
    const to = decideGitOpsStep(rec, obs(rec.deadlines.approvalBy!), policy).record;
    const r = applyMergeDecision(to, approval(to), policy, rec.deadlines.approvalBy! + MIN);
    expect(r.ok && r.decision.record.state).toBe("merge_ready");
  });
});

describe("gitops machine: PR closed or merged elsewhere (row 11)", () => {
  it("closed on the forge → closed_externally + escalate + delete_branch", () => {
    const d = decideGitOpsStep(opened(), obs(T0 + MIN, { pr: prState({ state: "closed", closedBy: "bob" }) }), policy);
    expect(d.record.state).toBe("closed_externally");
    expect(kinds(d)).toEqual(["escalate_incident", "notify", "delete_branch"]);
  });

  it("merged on the forge in platform mode → closed_externally (approval bypassed) + escalate", () => {
    const d = decideGitOpsStep(opened(), obs(T0 + MIN, { pr: prState({ state: "merged", mergeSha: MERGE, mergedBy: "bob", mergedByKind: "human" }) }), policy);
    expect(d.record.state).toBe("closed_externally");
    expect(kinds(d)).toContain("escalate_incident");
  });

  it("forge_human: a human merge on the forge → awaiting_sync with mergedBy recorded", () => {
    const rec = opened(forgePolicy);
    const d = decideGitOpsStep(rec, obs(T0 + MIN, { pr: prState({ state: "merged", mergeSha: MERGE, mergedAtMs: T0 + MIN, mergedBy: "bob", mergedByKind: "human" }), checks: [] }), forgePolicy);
    expect(d.record.state).toBe("awaiting_sync");
    expect(d.record.merge).toMatchObject({ sha: MERGE, by: "bob", byKind: "human" });
    expect(kinds(d)).not.toContain("escalate_incident");
  });

  it("forge_human: a bot merge is flagged and escalated; its sync never completes execution", () => {
    const rec = opened(forgePolicy);
    const d = decideGitOpsStep(rec, obs(T0 + MIN, { pr: prState({ state: "merged", mergeSha: MERGE, mergedAtMs: T0 + MIN, mergedBy: "renovate[bot]", mergedByKind: "bot" }) }), forgePolicy);
    expect(d.record.state).toBe("awaiting_sync");
    expect(kinds(d)).toContain("escalate_incident");
    const s = decideGitOpsStep(d.record, obs(T0 + 2 * MIN, { controller: status({ reportedAtMs: T0 + 2 * MIN }), reports: [report(MERGE, "200", T0 + 90_000)], ancestry: {} }), forgePolicy);
    expect(s.record.state).toBe("synced");
    expect(kinds(s)).not.toContain("complete_execution");
  });
});

describe("gitops machine: kill switch and merging (rows 12-18)", () => {
  it("the kill switch holds the merge (notified once, re-checked every 30 s); released → merging", () => {
    const ready = applyMergeDecision(green(opened()), approval(green(opened())), policy, T0 + 3 * MIN);
    if (!ready.ok) throw new Error(ready.message);
    const held = decideGitOpsStep(ready.decision.record, { nowMs: T0 + 4 * MIN, control: { killSwitch: true, autonomy: "L3" } }, policy);
    expect(held.record.state).toBe("merge_ready");
    expect(kinds(held)).toEqual(["notify"]);
    expect(held.nextCheckAtMs).toBe(T0 + 4 * MIN + 30_000);
    const held2 = decideGitOpsStep(held.record, { nowMs: T0 + 5 * MIN, control: { killSwitch: true, autonomy: "L3" } }, policy);
    expect(held2.effects).toEqual([]);
    const l0 = decideGitOpsStep(ready.decision.record, { nowMs: T0 + 4 * MIN, control: { killSwitch: false, autonomy: "L0" } }, policy);
    expect(l0.record.state).toBe("merge_ready");
    const go = decideGitOpsStep(held2.record, obs(T0 + 6 * MIN), policy);
    expect(go.record.state).toBe("merging");
    expect(kinds(go)).toEqual(["merge"]);
  });

  it("merged → awaiting_sync with syncWarnAt = merge + 2 intervals and syncBy = merge + sync timeout", () => {
    const rec = awaitingSync();
    expect(rec.merge).toMatchObject({ sha: MERGE, atMs: MERGED_AT, by: "alice", byKind: "human" });
    expect(rec.deadlines.syncWarnAt).toBe(MERGED_AT + 20_000);
    expect(rec.deadlines.syncBy).toBe(MERGED_AT + 300_000);
  });

  it("after a crash between merge and save, an observed merged PR still lands in awaiting_sync (no second merge)", () => {
    const d = decideGitOpsStep(mergingRec(), obs(T0 + 6 * MIN, { pr: prState({ state: "merged", mergeSha: MERGE, mergedAtMs: T0 + 5 * MIN }) }), policy);
    expect(d.record.state).toBe("awaiting_sync");
    expect(kinds(d)).not.toContain("merge");
  });

  it("head_changed → back to awaiting with the approval cleared", () => {
    const d = decideGitOpsStep(mergingRec(), obs(T0 + 5 * MIN, { pr: prState({ headSha: HEAD2 }), lastEffect: { kind: "merge", ok: false, transient: false, detail: "409", data: { reason: "head_changed" } } }), policy);
    expect(d.record.state).toBe("awaiting_approval_and_ci");
    expect(d.record.approval).toBeNull();
    expect(d.record.pr?.headSha).toBe(HEAD2);
    expect(kinds(d)).toEqual(["comment", "request_checks"]);
  });

  it("not_mergeable → conflict: close, delete branch, escalate (never resolved by hand)", () => {
    const d = decideGitOpsStep(mergingRec(), obs(T0 + 5 * MIN, { lastEffect: { kind: "merge", ok: false, transient: false, detail: "conflict", data: { reason: "not_mergeable" } } }), policy);
    expect(d.record.state).toBe("conflict");
    expect(kinds(d)).toEqual(["escalate_incident", "notify", "close_pr", "delete_branch"]);
  });

  it("blocked → merge_blocked + escalate", () => {
    const d = decideGitOpsStep(mergingRec(), obs(T0 + 5 * MIN, { lastEffect: { kind: "merge", ok: false, transient: false, detail: "protected", data: { reason: "blocked" } } }), policy);
    expect(d.record.state).toBe("merge_blocked");
    expect(kinds(d)).toContain("escalate_incident");
  });

  it("transient merge failures retry with backoff and stop at the budget → merge_blocked", () => {
    let rec = mergingRec();
    let now = T0 + 5 * MIN;
    const states: string[] = [];
    for (let i = 0; i < 10 && !isTerminal(rec.state); i++) {
      now += MIN;
      const d =
        rec.state === "merging"
          ? decideGitOpsStep(rec, obs(now, { lastEffect: { kind: "merge", ok: false, transient: true, detail: "502", data: { reason: "transient" } } }), policy)
          : decideGitOpsStep(rec, obs(now), policy);
      states.push(d.record.state);
      rec = d.record;
    }
    expect(rec.state).toBe("merge_blocked");
    expect(rec.attempts.merge).toBe(3);
    expect(states.filter((s) => s === "merging")).toHaveLength(2); // attempts 2 and 3
  });
});

describe("gitops machine: sync confirmation (rows 19-23)", () => {
  it("confirmed when the merge SHA (or a descendant) is reported with the target field values → synced + complete_execution", () => {
    const rec = awaitingSync();
    const d = decideGitOpsStep(rec, obs(MERGED_AT + 15_000, { controller: status({ revision: LATER }), reports: [report(LATER, "200", MERGED_AT + 12_000)], ancestry: { [LATER]: true } }), policy);
    expect(d.record.state).toBe("synced");
    expect(d.record.sync).toMatchObject({ controller: CONTROLLER, revision: LATER, syncedAtMs: MERGED_AT + 12_000, fields: [{ field: FIELD, value: "200" }] });
    expect(kinds(d)).toEqual(["record_cluster_state", "complete_execution"]);
    expect(effect(d, "complete_execution")).toMatchObject({ before: `${FIELD}=20`, after: `${FIELD}=200` });
    // errata 10: opened / merged / synced times recorded separately
    expect(d.events.at(-1)!.data).toMatchObject({ prOpenedAtMs: T0, mergedAtMs: MERGED_AT, syncedAtMs: MERGED_AT + 12_000 });
  });

  it("a revision that is not a descendant of the merge, or fields not applied, is not a sync", () => {
    const rec = awaitingSync();
    const older = decideGitOpsStep(rec, obs(MERGED_AT + 5_000, { controller: status({ revision: BASE }), reports: [report(BASE, "200", MERGED_AT + 4_000)], ancestry: { [BASE]: false } }), policy);
    expect(older.record.state).toBe("awaiting_sync");
    const notApplied = decideGitOpsStep(rec, obs(MERGED_AT + 5_000, { controller: status(), reports: [report(MERGE, "20", MERGED_AT + 4_000)], ancestry: {} }), policy);
    expect(notApplied.record.state).toBe("awaiting_sync");
    expect(notApplied.effects).toEqual([]);
  });

  it("delayed sync: warn once after 2 intervals, then sync_timeout + escalate at syncBy", () => {
    const rec = awaitingSync();
    const live = (at: number) => obs(at, { controller: status({ revision: BASE, reportedAtMs: at - 1000 }), reports: [], ancestry: {} });
    const warn = decideGitOpsStep(rec, live(rec.deadlines.syncWarnAt!), policy);
    expect(warn.record.state).toBe("awaiting_sync");
    expect(effect(warn, "notify")!.eventType).toBe("gitops_sync_delayed");
    const quiet = decideGitOpsStep(warn.record, live(rec.deadlines.syncWarnAt! + 30_000), policy);
    expect(quiet.effects).toEqual([]);
    const timeout = decideGitOpsStep(quiet.record, live(rec.deadlines.syncBy!), policy);
    expect(timeout.record.state).toBe("sync_timeout");
    const esc = effect(timeout, "escalate_incident")!;
    expect(esc.evidence.join(" ")).toContain(MERGE);
    expect(esc.evidence.join(" ")).toContain(BASE); // last reported revision
    expect(timeout.nextCheckAtMs).toBe(rec.deadlines.syncBy! + 60_000);
  });

  it("a controller that stopped reporting (stale beyond 3 intervals) → sync_timeout", () => {
    const rec = awaitingSync();
    const d = decideGitOpsStep(rec, obs(MERGED_AT + 40_000, { controller: status({ reportedAtMs: MERGED_AT - 1000, revision: BASE }), reports: [] }), policy);
    expect(d.record.state).toBe("sync_timeout");
    expect(effect(d, "escalate_incident")!.reason).toMatch(/not reported/);
  });

  it("sync window closed: the deadline moves to opensAt + sync timeout, fix_delayed notified once, then synced when it opens", () => {
    const rec = awaitingSync();
    const opensAt = MERGED_AT + 30 * MIN;
    const closed = (at: number) => obs(at, { controller: status({ revision: BASE, reportedAtMs: at, syncWindow: { open: false, reason: "change freeze", opensAtMs: opensAt } }), reports: [] });
    const d1 = decideGitOpsStep(rec, closed(MERGED_AT + 5_000), policy);
    expect(d1.record.state).toBe("awaiting_sync");
    expect(d1.record.deadlines.syncBy).toBe(opensAt + 300_000);
    expect(effect(d1, "notify")!.eventType).toBe("gitops_fix_delayed");
    // past the ORIGINAL syncBy: still waiting, no second notification, no timeout
    const d2 = decideGitOpsStep(d1.record, closed(rec.deadlines.syncBy! + MIN), policy);
    expect(d2.record.state).toBe("awaiting_sync");
    expect(d2.effects).toEqual([]);
    const d3 = decideGitOpsStep(d2.record, obs(opensAt + 20_000, { controller: status({ reportedAtMs: opensAt + 20_000 }), reports: [report(MERGE, "200", opensAt + 15_000)] }), policy);
    expect(d3.record.state).toBe("synced");
  });

  it("late sync after sync_timeout is recorded as synced_late, audit only (no complete_execution); the watch ends after 1 h", () => {
    const rec = awaitingSync();
    const to = decideGitOpsStep(rec, obs(rec.deadlines.syncBy!, { controller: status({ revision: BASE, reportedAtMs: rec.deadlines.syncBy! }), reports: [] }), policy).record;
    expect(to.state).toBe("sync_timeout");
    const late = decideGitOpsStep(to, obs(rec.deadlines.syncBy! + 5 * MIN, { controller: status({ reportedAtMs: rec.deadlines.syncBy! + 5 * MIN }), reports: [report(MERGE, "200", rec.deadlines.syncBy! + 4 * MIN)] }), policy);
    expect(late.record.state).toBe("sync_timeout");
    expect(late.events.at(-1)!.trigger).toBe("synced_late");
    expect(kinds(late)).toEqual(["record_cluster_state", "notify"]);
    expect(late.nextCheckAtMs).toBeNull();
    const expired = decideGitOpsStep(to, obs(to.deadlines.lateWatchUntil! + 1, { reports: [report(MERGE, "200", to.deadlines.lateWatchUntil!)] }), policy);
    expect(expired.events).toEqual([]);
    expect(expired.nextCheckAtMs).toBeNull();
  });

  it("no observation at all still enforces the sync deadline", () => {
    const rec = awaitingSync();
    expect(decideGitOpsStep(rec, obs(rec.deadlines.syncBy! - 1), policy).record.state).toBe("awaiting_sync");
    expect(decideGitOpsStep(rec, obs(rec.deadlines.syncBy!), policy).record.state).toBe("sync_timeout");
  });
});

describe("gitops machine: after sync — regression and verification (rows 24-26)", () => {
  it("PR, CI and sync success alone never mark recovery: synced stays synced without a verification verdict", () => {
    const rec = synced();
    const d = decideGitOpsStep(rec, obs(rec.sync!.confirmedAtMs + 10 * MIN, { reports: [report(MERGE, "200", rec.sync!.syncedAtMs)] }), policy);
    expect(d.record.state).toBe("synced");
    expect(d.nextCheckAtMs).not.toBeNull();
  });

  it("fresh-telemetry verification recovered with the cause removed → verified", () => {
    const d = decideGitOpsStep(synced(), obs(T0 + 20 * MIN, { verification: { recovered: true, symptomResolved: true, causeRemoved: true } }), policy);
    expect(d.record.state).toBe("verified");
    expect(d.nextCheckAtMs).toBeNull();
  });

  it("symptom resolved but cause not removed is not verified (R12)", () => {
    const d = decideGitOpsStep(synced(), obs(T0 + 20 * MIN, { verification: { recovered: true, symptomResolved: true, causeRemoved: false } }), policy);
    expect(d.record.state).toBe("verification_failed");
  });

  it("verification not recovered → verification_failed; worse than before → propose_compensation with inverted changes", () => {
    const plain = decideGitOpsStep(synced(), obs(T0 + 20 * MIN, { verification: { recovered: false, symptomResolved: false, causeRemoved: true } }), policy);
    expect(plain.record.state).toBe("verification_failed");
    expect(plain.effects).toEqual([]);
    const worse = decideGitOpsStep(synced(), obs(T0 + 20 * MIN, { verification: { recovered: false, symptomResolved: false, causeRemoved: true, worseThanBefore: true } }), policy);
    expect(effect(worse, "propose_compensation")!.changes).toEqual(invertChanges(CHANGES));
  });

  it("silent regression: a later Flux-style interval re-apply puts the old value back → regressed; verification then fails", () => {
    const rec = synced();
    const at = rec.sync!.syncedAtMs + 10 * MIN;
    const d = decideGitOpsStep(rec, obs(at + 1000, { reports: [report(MERGE, "200", rec.sync!.syncedAtMs), report(LATER, "20", at, "interval")] }), policy);
    expect(d.record.state).toBe("regressed");
    expect(effect(d, "notify")!.eventType).toBe("gitops_regressed");
    expect(kinds(d)).not.toContain("self_heal_alert");
    const v = decideGitOpsStep(d.record, obs(at + 5 * MIN, { verification: { recovered: true, symptomResolved: true, causeRemoved: true } }), policy);
    expect(v.record.state).toBe("verification_failed");
  });

  it("a self-heal that undoes the fixed field raises the self-heal alert", () => {
    const rec = synced();
    const d = decideGitOpsStep(rec, obs(rec.sync!.syncedAtMs + 60_000, { reports: [report(LATER, "20", rec.sync!.syncedAtMs + 30_000, "self_heal")] }), policy);
    expect(d.record.state).toBe("regressed");
    expect(effect(d, "self_heal_alert")).toEqual({ kind: "self_heal_alert", objectRef: OBJ, controller: CONTROLLER });
  });

  it("confirmed and already regressed in one observation: synced (execution completes) then regressed", () => {
    const rec = awaitingSync();
    const d = decideGitOpsStep(rec, obs(MERGED_AT + 60_000, { controller: status(), reports: [report(MERGE, "200", MERGED_AT + 10_000), report(LATER, "20", MERGED_AT + 50_000)], ancestry: { [LATER]: true } }), policy);
    expect(d.events.map((e) => e.to)).toEqual(["synced", "regressed"]);
    expect(kinds(d)).toContain("complete_execution");
    expect(d.record.state).toBe("regressed");
  });
});

describe("gitops machine: terminal states, cancel, idempotency", () => {
  it("terminal states absorb every observation (no effects, no events, no next check)", () => {
    const failed = decideGitOpsStep(opened(), obs(T0 + MIN, { checks: [check("validate-mesh", "failure")] }), policy).record;
    const noisy = obs(T0 + 2 * MIN, {
      pr: prState({ state: "merged", mergeSha: MERGE }),
      checks: [check("validate-mesh", "success")],
      verification: { recovered: true, symptomResolved: true, causeRemoved: true },
      lastEffect: { kind: "merge", ok: true, transient: false, detail: "", data: { mergeSha: MERGE } },
    });
    for (const state of GITOPS_TERMINAL) {
      const d = decideGitOpsStep({ ...failed, state }, noisy, policy);
      expect(d.effects).toEqual([]);
      expect(d.events).toEqual([]);
      expect(d.nextCheckAtMs).toBeNull();
      expect(d.record.state).toBe(state);
    }
  });

  it("deciding is pure and deterministic: the same input gives the same output and never mutates the record", () => {
    const rec = green(opened());
    const snapshot = JSON.stringify(rec);
    const a = decideGitOpsStep(rec, obs(rec.deadlines.approvalBy!), policy);
    const b = decideGitOpsStep(rec, obs(rec.deadlines.approvalBy!), policy);
    expect(a).toEqual(b);
    expect(JSON.stringify(rec)).toBe(snapshot);
  });

  it("cancel before merge → cancelled: close_pr then delete_branch", () => {
    const d = cancelRemediation(green(opened()), "carol", "wrong fix", T0 + 3 * MIN);
    expect(d.record.state).toBe("cancelled");
    expect(kinds(d)).toEqual(["close_pr", "delete_branch"]);
  });

  it("cancel while merging is deferred (merge may be in flight); after merge it proposes compensation", () => {
    const m = mergingRec();
    const d = cancelRemediation(m, "carol", "stop", T0 + 5 * MIN);
    expect(d.record.state).toBe("merging");
    expect(d.events[0].trigger).toBe("cancel_deferred");
    expect(d.effects).toEqual([]);
    const after = cancelRemediation(awaitingSync(), "carol", "stop", T0 + 6 * MIN);
    expect(after.record.state).toBe("cancelled");
    expect(effect(after, "propose_compensation")!.changes).toEqual(invertChanges(CHANGES));
  });

  it("cancel on a terminal record is a no-op", () => {
    const rejected = applyMergeDecision(green(opened()), approval(green(opened()), { decision: "rejected" }), policy, T0);
    if (!rejected.ok) throw new Error(rejected.message);
    const d = cancelRemediation(rejected.decision.record, "carol", "x", T0);
    expect(d.effects).toEqual([]);
    expect(d.events).toEqual([]);
  });
});

describe("gitops machine: compensation (post-merge, own PR, own approval, never auto-merged)", () => {
  const failedAfterMerge = () =>
    decideGitOpsStep(synced(), obs(T0 + 20 * MIN, { verification: { recovered: false, symptomResolved: false, causeRemoved: true, worseThanBefore: true } }), policy).record;

  it("beginCompensation: original → compensating; a new record inverts the changes and opens its own PR", () => {
    const orig = failedAfterMerge();
    const r = beginCompensation(orig, { id: uid("GRM"), baseSha: MERGE, reason: "worse than before", by: "carol" }, T0 + 21 * MIN);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.original.record.state).toBe("compensating");
    const comp = r.compensation.record;
    expect(comp).toMatchObject({ strategy: "compensating", compensates: orig.id, state: "opening", baseSha: MERGE, changes: invertChanges(CHANGES) });
    expect(comp.diffDigest).toBe(diffDigestOf(PATH, invertChanges(CHANGES), MERGE));
    expect(comp.branch.startsWith("ops/compensate/")).toBe(true);
    expect(kinds(r.compensation)).toEqual(["open_pr"]);
    expect(effect(r.compensation, "open_pr")!.input.commitMessage).toContain(`Compensates: ${orig.id}`);
    // the original absorbs observations while compensating
    expect(decideGitOpsStep(r.original.record, obs(T0 + 22 * MIN, { reports: [] }), policy).effects).toEqual([]);
    expect(beginCompensation(r.original.record, { id: "x", baseSha: MERGE, reason: "", by: "carol" }, T0)).toMatchObject({ ok: false, code: "ALREADY_COMPENSATING" });
  });

  it("refused before a merge (NOT_MERGED): cancel closes the PR instead", () => {
    expect(beginCompensation(green(opened()), { id: "x", baseSha: BASE, reason: "", by: "carol" }, T0)).toMatchObject({ ok: false, code: "NOT_MERGED" });
  });

  it("the compensating PR is never merged without a human approval, and its sync does not complete execution", () => {
    const orig = failedAfterMerge();
    const r = beginCompensation(orig, { id: uid("GRM"), baseSha: MERGE, reason: "worse", by: "carol" }, T0 + 21 * MIN);
    if (!r.ok) throw new Error(r.message);
    let comp = decideGitOpsStep(r.compensation.record, obs(T0 + 21 * MIN + 1000, { lastEffect: { kind: "open_pr", ok: true, transient: false, detail: "", data: { pr: { ...prRef(r.compensation.record), number: 8 } } } }), policy).record;
    comp = decideGitOpsStep(comp, obs(T0 + 22 * MIN, { checks: [check("validate-mesh", "success")] }), policy).record;
    expect(comp.ci.status).toBe("passed");
    for (let i = 1; i <= 5; i++) {
      const d = decideGitOpsStep(comp, obs(T0 + 22 * MIN + i * 1000), policy);
      expect(kinds(d)).not.toContain("merge");
    }
    expect(applyMergeDecision(comp, approval(comp, { actorKind: "agent" }), policy, T0)).toMatchObject({ ok: false, code: "NOT_HUMAN" });
    const ok = applyMergeDecision(comp, approval(comp), policy, T0 + 23 * MIN);
    if (!ok.ok) throw new Error(ok.message);
    const merging = decideGitOpsStep(ok.decision.record, obs(T0 + 23 * MIN + 1), policy);
    const compMerge = "d".repeat(40);
    const waiting = decideGitOpsStep(merging.record, obs(T0 + 24 * MIN, { lastEffect: { kind: "merge", ok: true, transient: false, detail: "", data: { mergeSha: compMerge, mergedAtMs: T0 + 24 * MIN } } }), policy).record;
    const s = decideGitOpsStep(waiting, obs(T0 + 25 * MIN, { controller: status({ revision: compMerge, reportedAtMs: T0 + 25 * MIN }), reports: [report(compMerge, "20", T0 + 24 * MIN + 10_000)] }), policy);
    expect(s.record.state).toBe("synced");
    expect(kinds(s)).not.toContain("complete_execution");
    const settled = settleCompensation(r.original.record, s.record, T0 + 26 * MIN);
    expect(settled?.record.state).toBe("compensated");
  });

  it("a compensating record that fails → original compensation_failed + escalate; still running → null", () => {
    const orig = failedAfterMerge();
    const r = beginCompensation(orig, { id: uid("GRM"), baseSha: MERGE, reason: "worse", by: "carol" }, T0 + 21 * MIN);
    if (!r.ok) throw new Error(r.message);
    expect(settleCompensation(r.original.record, r.compensation.record, T0 + 22 * MIN)).toBeNull();
    const failed = decideGitOpsStep(r.compensation.record, obs(T0 + 22 * MIN, { lastEffect: { kind: "open_pr", ok: false, transient: false, detail: "file moved" } }), policy).record;
    const s = settleCompensation(r.original.record, failed, T0 + 23 * MIN);
    expect(s?.record.state).toBe("compensation_failed");
    expect(kinds(s!)).toContain("escalate_incident");
    expect(settleCompensation(orig, failed, T0)).toBeNull(); // original not compensating
  });
});

describe("gitops policy", () => {
  it("policyFrom derives bounded deadlines from the connection, safety policy and reconcile interval", () => {
    const p = policyFrom({ ciTimeoutS: 120, syncTimeoutS: 600, requiredChecks: ["validate-mesh"], mergeMode: "forge_human" }, { approvalTimeoutMinutes: 15 }, "engineering-manager", 30);
    expect(p).toEqual({
      approvalTimeoutMs: 15 * MIN,
      ciTimeoutMs: 120_000,
      ciMissingAfterMs: 120_000,
      syncTimeoutMs: 600_000,
      syncWarnAfterMs: 60_000,
      controllerStaleAfterMs: 90_000,
      maxAttempts: 3,
      backoffMs: [5_000, 15_000, 45_000],
      requiredChecks: ["validate-mesh"],
      approverRole: "engineering-manager",
      mergeMode: "forge_human",
    });
  });
});
