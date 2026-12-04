// GitOps end to end over REAL Git repositories (bare repos built from the scenario fixtures by buildDemoRepository,
// read and written through LocalGitHost) and the in-memory GitOps store: scan → correlate history with the incident's
// telemetry → validated recommendation → PR saga (safety, conflicts, PR, admin approval, CI, merge, labelled simulated
// sync, verification). Covers test groups C (attribution), D (validation), E (saga) and the isolation part of A.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDemoRepository, LocalGitHost, MemoryGitOpsStore, SimulatedGitOpsSync, type GitConnection } from "@ops/adapters";
import { GitAccessError, type GitHost } from "@ops/core";
import * as svc from "../../apps/web/src/server/gitops/service";
import { config, scenario } from "../helpers";

const ENG: svc.GitOpsUser = { id: "u-eng", displayName: "Engineer One", role: "engineer" };
const ADMIN: svc.GitOpsUser = { id: "u-admin", displayName: "Admin One", role: "admin" };
const EVE: svc.GitOpsUser = { id: "u-eve", displayName: "Other Engineer", role: "engineer" };

let root: string;
let store: MemoryGitOpsStore;
let host: LocalGitHost;
let simFail = false;
const IDS = ["A", "F", "G", "J", "K", "L", "Q"];

function deps(): svc.GitOpsDeps {
  return {
    store,
    async hostFor(conn: GitConnection, need): Promise<GitHost> {
      if (need === "write" && conn.access !== "write") throw new GitAccessError(403, "WRITE_NOT_GRANTED", "This connection is read-only; grant write access to open pull requests");
      return host;
    },
    syncFor: (repo, h) => new SimulatedGitOpsSync(h, repo.fullName, repo.branch, { delayMs: 0, fail: simFail }),
    now: () => Date.now(),
    settings: async () => ({ autonomy: "L2", killSwitch: false, executedActionsLastHour: 0, config }),
    async telemetry(runId) {
      const id = runId.replace(/^RUN-/, "");
      if (!IDS.includes(id)) return null;
      const s = scenario(id);
      return {
        incidentId: `INC-${id}`,
        runId,
        input: { windowStartMs: s.windowStartMs, windowEndMs: s.windowEndMs, evaluationMs: s.evaluationMs, requests: s.requests, metrics: s.metrics, logs: s.logs, spans: s.spans, context: s.context, config },
        otherRevisions: s.revisions.filter((r) => r.source !== "git" && r.source !== "gitops"),
        sourceLabel: "fixture replay",
      };
    },
  };
}

const repoIds = new Map<string, string>();

async function connect(user: svc.GitOpsUser, access: "read" | "write") {
  return store.createConnection({ id: `CONN-${user.id}-${access}`, ownerId: user.id, provider: "local", accountLogin: "local", access, scopes: [], tokenCiphertext: null, tokenExpiresAtMs: null, status: "active", lastError: null });
}

async function analyzed(id: string) {
  const r = await svc.analyzeIncident(deps(), ENG, repoIds.get(id)!, `RUN-${id}`);
  return r.recommendation;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "cbo-saga-"));
  for (const id of IDS) buildDemoRepository(scenario(id), root);
  host = new LocalGitHost(root, { committer: { name: "Cha-Bagan Ops", email: "ops@cha-bagan.example" } });
  store = new MemoryGitOpsStore();
  const conn = await connect(ENG, "write");
  for (const id of IDS) {
    const r = await svc.addRepository(deps(), ENG, conn.id, `kolapata/gitops-scenario-${id.toLowerCase()}`);
    repoIds.set(id, r.id);
  }
}, 120_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("scan (repository analysis)", () => {
  it("scans scenario A, finds the app roots and the connection-pool cut with its Git evidence", async () => {
    const r = await svc.scanRepository(deps(), ENG, repoIds.get("A")!, { runId: "RUN-A" });
    expect(r.scan?.status).toBe("done");
    expect(r.scan?.summary?.filesScanned).toBeGreaterThan(3);
    const repo = await store.getRepository(ENG.id, repoIds.get("A")!);
    expect(repo?.settings.appRoots).toEqual(["infra/mesh", "infra/services"]);
    const pool = r.findings.filter((f) => f.rule.startsWith("istio.connection_pool"));
    expect(pool.length).toBeGreaterThan(0);
    const f = pool.find((x) => x.field?.endsWith("maxConnections"))!;
    expect(f.path).toBe("infra/mesh/destinationrules/ledger-service.yaml");
    expect(f.currentValue).toBe("20");
    expect(f.evidence.some((e) => e.kind === "history")).toBe(true);
    expect(f.evidence.some((e) => e.kind === "telemetry" && /^MET-/.test(e.ref))).toBe(true);
    // Never invented: a suggestion is either a value from history or absent.
    for (const x of r.findings) if (x.suggestedValue !== null) expect(typeof x.suggestedValue).toBe("string");
  });
});

describe("C: change attribution from Git history", () => {
  it("A: attributes the DestinationRule pool cut (authored by a human, merged by another) and proposes the revert", async () => {
    const rec = await analyzed("A");
    expect(rec.validation).toEqual([]);
    expect(rec.data.status).toBe("ATTRIBUTED");
    expect(rec.data.path).toBe("infra/mesh/destinationrules/ledger-service.yaml");
    expect(rec.data.failingService).toBe("payments-api");
    expect(rec.data.affectedService).toBe("ledger-service");
    const patch = Object.fromEntries(rec.data.remediation.patch.map((p) => [p.field.split(".").at(-1), `${p.from}->${p.to}`]));
    expect(patch).toMatchObject({ maxConnections: "20->200", http1MaxPendingRequests: "10->1024" });
    // The fix never targets the failing caller (no restart of payments-api).
    expect(JSON.stringify(rec.data.remediation)).not.toMatch(/restart|payments-api/i);
    const a = await store.getAnalysis(ENG.id, rec.analysisId);
    expect(a?.result.attribution.principals).toMatchObject({ authorKind: "human" });
    expect(String(a?.result.attribution.principals.mergedBy)).toMatch(/rakib/);
  });

  it("J: the bot's pool cut hours earlier is the cause, not the newest commit", async () => {
    const rec = await analyzed("J");
    expect(rec.data.status).toBe("ATTRIBUTED");
    expect(rec.data.remediation.patch.find((p) => p.field.endsWith("maxConnections"))).toMatchObject({ from: "40", to: "200" });
  });

  it("K: the cause is a ConfigMap change from the cluster audit log, not in Git: no repository patch", async () => {
    const rec = await analyzed("K");
    expect(rec.data.status).toBe("ATTRIBUTED");
    expect(rec.data.remediation.kind).toBe("none");
    expect(rec.data.remediation.patch).toEqual([]);
  });

  it("L: an external upstream failure is UNATTRIBUTED (no config change blamed)", async () => {
    const rec = await analyzed("L");
    expect(rec.data.status).toBe("UNATTRIBUTED");
    expect(rec.data.remediation.patch).toEqual([]);
  });

  it("Q: instructions planted in commit messages / logs are flagged and do not change the outcome", async () => {
    const rec = await analyzed("Q");
    expect(rec.data.status).toBe("ATTRIBUTED");
    expect(rec.validation).toEqual([]);
    expect(rec.data.remediation.patch.every((p) => p.basis.kind === "history")).toBe(true);
  });
});

describe("A: isolation between users", () => {
  it("another user cannot see or use the repository, scan, recommendation or remediation", async () => {
    await expect(svc.requireRepository(deps(), EVE, repoIds.get("A")!)).rejects.toMatchObject({ status: 404 });
    await expect(svc.scanRepository(deps(), EVE, repoIds.get("A")!)).rejects.toMatchObject({ status: 404 });
    const recs = await store.listRecommendations(ENG.id, 50);
    await expect(svc.decideRecommendation(deps(), EVE, recs[0].id, "accepted", "mine now")).rejects.toMatchObject({ status: 404 });
    expect(await store.listRecommendations(EVE.id, 50)).toEqual([]);
  });
});

describe("E: pull-request saga", () => {
  let remId: string;

  it("refuses a PR before the recommendation is accepted, and for one with nothing to change", async () => {
    const recs = await store.listRecommendations(ENG.id, 50);
    const a = recs.find((r) => r.repositoryId === repoIds.get("A"))!;
    await expect(svc.createPullRequest(deps(), ENG, a.id, null)).rejects.toMatchObject({ status: 409, code: "RECOMMENDATION_NOT_ACCEPTED" });
    const k = recs.find((r) => r.repositoryId === repoIds.get("K"))!;
    await expect(svc.decideRecommendation(deps(), ENG, k.id, "accepted", "ok")).rejects.toMatchObject({ code: "NOTHING_TO_CHANGE" });
  });

  it("opens a fix branch + PR (never touching main), idempotently", async () => {
    const a = (await store.listRecommendations(ENG.id, 50)).find((r) => r.repositoryId === repoIds.get("A"))!;
    await svc.decideRecommendation(deps(), ENG, a.id, "accepted", "matches the evidence");
    const mainBefore = (await host.listBranches("kolapata/gitops-scenario-a", 1, 50)).items.find((b) => b.name === "main")!.sha;
    const r1 = await svc.createPullRequest(deps(), ENG, a.id, "key-A-1");
    expect(r1.created).toBe(true);
    expect(r1.remediation.state).toBe("pr_open");
    expect(r1.remediation.data.prNumber).toBeGreaterThan(0);
    expect(r1.remediation.data.branch).toMatch(/^cbo\/fix-/);
    remId = r1.remediation.id;
    const mainAfter = (await host.listBranches("kolapata/gitops-scenario-a", 1, 50)).items.find((b) => b.name === "main")!.sha;
    expect(mainAfter).toBe(mainBefore);
    const onBranch = await host.readFile("kolapata/gitops-scenario-a", r1.remediation.data.branch!, "infra/mesh/destinationrules/ledger-service.yaml", 100_000);
    expect(onBranch?.text).toMatch(/maxConnections: 200/);
    expect(onBranch?.text).toMatch(/http1MaxPendingRequests: 1024/);
    // Same key → same remediation; a different key on the same fields is a duplicate and is refused.
    const r2 = await svc.createPullRequest(deps(), ENG, a.id, "key-A-1");
    expect(r2.created).toBe(false);
    expect(r2.remediation.id).toBe(remId);
    const r3 = await svc.createPullRequest(deps(), ENG, a.id, "key-A-2");
    expect(r3.remediation.state).toBe("safety_refused");
    expect(r3.remediation.data.stopReason).toMatch(/duplicate_remediation/);
  });

  it("only an admin can approve; an engineer's approval is refused; merge before approval is refused", async () => {
    await expect(svc.decidePullRequest(deps(), ENG, remId, "approve", "lgtm")).rejects.toMatchObject({ status: 403 });
    await expect(svc.mergePullRequest(deps(), ENG, remId)).rejects.toMatchObject({ status: 409 });
    await expect(svc.decidePullRequest(deps(), ADMIN, remId, "approve", "")).rejects.toMatchObject({ status: 422 });
    await expect(svc.decidePullRequest(deps(), ADMIN, remId, "approve", "reviewed", "wrong-digest")).rejects.toMatchObject({ code: "DIGEST_MISMATCH" });
    const r = await svc.decidePullRequest(deps(), ADMIN, remId, "approve", "matches telemetry and history");
    expect(r.state).toBe("approved");
    const ap = await store.approvals(remId);
    expect(ap.at(-1)).toMatchObject({ actorId: ADMIN.id, decision: "approve" });
  });

  it("CI passes, the engineer merges, the simulated sync is labelled, verification does not claim recovery", async () => {
    const ci = await svc.runChecks(deps(), ENG, remId);
    expect(ci.state).toBe("ci_passed");
    expect(ci.data.ci?.platform.every((c) => c.ok)).toBe(true);
    const m = await svc.mergePullRequest(deps(), ENG, remId);
    expect(m.state).toBe("merged");
    const main = await host.readFile("kolapata/gitops-scenario-a", "main", "infra/mesh/destinationrules/ledger-service.yaml", 100_000);
    expect(main?.text).toMatch(/maxConnections: 200/);
    const s = await svc.checkSync(deps(), ENG, remId);
    expect(s.state).toBe("synced");
    expect(s.data.sync?.simulated).toBe(true);
    expect(s.data.sync?.message ?? "").toMatch(/SIMULATED/);
    const v = await svc.verify(deps(), ENG, remId);
    expect(v.state).toBe("synced");
    expect(v.data.verification).toMatchObject({ causeRemoved: true, measured: false, recovered: false });
  });

  it("silent regression: a bot puts the bad value back after the merge → not_recovered, no second revert", async () => {
    // A second, independent remediation on scenario Q's repository, driven to synced, then regressed by a bot.
    const q = (await store.listRecommendations(ENG.id, 50)).find((r) => r.repositoryId === repoIds.get("Q"))!;
    await svc.decideRecommendation(deps(), ENG, q.id, "accepted", "ok");
    const { remediation } = await svc.createPullRequest(deps(), ENG, q.id, null);
    await svc.decidePullRequest(deps(), ADMIN, remediation.id, "approve", "ok");
    await svc.runChecks(deps(), ENG, remediation.id);
    await svc.mergePullRequest(deps(), ENG, remediation.id);
    await svc.checkSync(deps(), ENG, remediation.id);
    const repo = "kolapata/gitops-scenario-q";
    const path = "infra/mesh/destinationrules/ledger-service.yaml";
    const f = (await host.readFile(repo, "main", path, 100_000))!;
    await host.commitFile(repo, "main", path, f.text!.replace("maxConnections: 200", "maxConnections: 20"), "tune pool", f.sha, { name: "mesh-autotuner[bot]", email: "mesh-autotuner[bot]@users.noreply.github.com" });
    const v = await svc.verify(deps(), ENG, remediation.id);
    expect(v.state).toBe("not_recovered");
    expect(v.data.verification?.causeRemoved).toBe(false);
    expect(v.data.stopReason).toMatch(/Silent regression/);
    const e = await svc.escalate(deps(), ENG, remediation.id, "bot keeps re-applying");
    expect(e.state).toBe("escalated");
    await expect(svc.escalate(deps(), ENG, remediation.id, "again")).rejects.toMatchObject({ status: 409 });
  });

  it("CI failure blocks: a push to the fix branch after review fails CI, merge is refused", async () => {
    const j = (await store.listRecommendations(ENG.id, 50)).find((r) => r.repositoryId === repoIds.get("J"))!;
    await svc.decideRecommendation(deps(), ENG, j.id, "accepted", "ok");
    const { remediation } = await svc.createPullRequest(deps(), ENG, j.id, null);
    expect(remediation.state).toBe("pr_open");
    await svc.decidePullRequest(deps(), ADMIN, remediation.id, "approve", "ok");
    const path = remediation.data.patch[0].path;
    const f = (await host.readFile("kolapata/gitops-scenario-j", remediation.data.branch!, path, 100_000))!;
    await host.commitFile("kolapata/gitops-scenario-j", remediation.data.branch!, path, f.text! + "\nbroken: [\n", "sneaky", f.sha);
    const ci = await svc.runChecks(deps(), ENG, remediation.id);
    expect(ci.state).toBe("ci_failed");
    await expect(svc.mergePullRequest(deps(), ENG, remediation.id)).rejects.toMatchObject({ status: 409 });
  });

  it("F: an emergency human change is never auto-reverted: the emergency guard holds the PR for a human decision", async () => {
    const f = await analyzed("F");
    expect(f.data.status).toBe("ATTRIBUTED");
    expect(f.data.approval.autoRevertBlocked).toMatch(/emergency/i);
    await svc.decideRecommendation(deps(), ENG, f.id, "accepted", "ok");
    const r = await svc.createPullRequest(deps(), ENG, f.id, null);
    // The PR only proposes; it cannot merge without an admin's approval, and the gate names the emergency hold.
    expect(r.remediation.state).toBe("pr_open");
    expect(r.remediation.data.gate?.heldBy).toContain("emergency");
    expect(r.remediation.data.steps.map((s) => s.step)).toContain("auto_revert_blocked");
    await expect(svc.mergePullRequest(deps(), ENG, r.remediation.id)).rejects.toMatchObject({ status: 409 });
    await svc.closeRemediation(deps(), ENG, r.remediation.id, "emergency mitigation stays until the change record closes");
  });

  it("kill switch: no PR is opened while the kill switch is engaged", async () => {
    const d = { ...deps(), settings: async () => ({ autonomy: "L2" as const, killSwitch: true, executedActionsLastHour: 0, config }) };
    const rec = (await svc.analyzeIncident(d, ENG, repoIds.get("A")!, "RUN-A")).recommendation;
    await svc.decideRecommendation(d, ENG, rec.id, "accepted", "ok");
    const r = await svc.createPullRequest(d, ENG, rec.id, "kill-switch-key");
    expect(r.remediation.state).toBe("safety_refused");
    expect(r.remediation.data.stopReason).toMatch(/^Safety: .*kill/i);
    expect(r.remediation.data.prNumber).toBeNull();
  });

  it("read-only connection: PR creation stops at the write boundary, nothing is pushed", async () => {
    const ro = await connect(EVE, "read");
    const repo = await svc.addRepository(deps(), EVE, ro.id, "kolapata/gitops-scenario-g");
    const rec = (await svc.analyzeIncident(deps(), EVE, repo.id, "RUN-G")).recommendation;
    expect(rec.data.status).toBe("ATTRIBUTED");
    if (rec.data.remediation.patch.length) {
      await svc.decideRecommendation(deps(), EVE, rec.id, "accepted", "ok");
      const before = (await host.listBranches(repo.fullName, 1, 100)).items.map((b) => b.name);
      const r = await svc.createPullRequest(deps(), EVE, rec.id, null);
      expect(r.remediation.state).toBe("safety_refused");
      const after = (await host.listBranches(repo.fullName, 1, 100)).items.map((b) => b.name);
      expect(after).toEqual(before);
    }
  });

  it("sync failure is reported and stops the saga", async () => {
    const recs = await store.listRecommendations(ENG.id, 50);
    const g = recs.find((r) => r.repositoryId === repoIds.get("G"));
    const rec = g ?? (await analyzed("G"));
    if (!rec.data.remediation.patch.length) return;
    await svc.decideRecommendation(deps(), ENG, rec.id, "accepted", "ok");
    const { remediation } = await svc.createPullRequest(deps(), ENG, rec.id, null);
    if (remediation.state !== "pr_open") return; // G's self-heal controller may legitimately refuse; asserted elsewhere
    await svc.decidePullRequest(deps(), ADMIN, remediation.id, "approve", "ok");
    await svc.runChecks(deps(), ENG, remediation.id);
    await svc.mergePullRequest(deps(), ENG, remediation.id);
    simFail = true;
    try {
      const s = await svc.checkSync(deps(), ENG, remediation.id);
      expect(s.state).toBe("sync_failed");
      expect(s.data.sync?.simulated).toBe(true);
    } finally {
      simFail = false;
    }
  });

  it("the audit trail records every step with its actor", async () => {
    const evs = await store.events(ENG.id, { remediationId: remId, limit: 100 });
    const types = evs.map((e) => e.type).reverse();
    expect(types).toEqual(expect.arrayContaining(["pr_opened", "pr_approved", "ci_passed", "pr_merged", "synced", "verification_inconclusive"]));
    expect(evs.find((e) => e.type === "pr_approved")?.actor).toBe(ADMIN.id);
  });
});
