// Contract test for the GitOps driver (reports/gitops-design.md §4, §10 WP2): the real core state machine, the real
// Postgres store (test database) and the real local Git provider on a temporary bare repository. One remediation is
// driven end to end: open PR → real CI → human merge approval → real merge → controller sync report → synced, with
// incident hooks, notifications and the transition log checked; plus the CI-failure compensation path and a transient
// hook failure that is deferred with backoff instead of being dropped. No HTTP, no pods, no incident lifecycle (WP4).

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GitCli,
  InMemoryLocalForgeStore,
  LocalGitProvider,
  PgGitOpsStore,
  driveDue,
  driveRemediation,
  resetDriverBackoff,
  type GitOpsConnection,
  type GitOpsDriverDeps,
} from "@ops/adapters";
import {
  applyMergeDecision,
  diffDigestOf,
  newRemediationRecord,
  policyFrom,
  remediationBranchName,
  type FieldChange,
  type GitOpsRemediationRecord,
  type HistoryEventInput,
  type NotificationMessage,
} from "@ops/core";
import { repo } from "../helpers";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "./pg";

const gitFound = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const pg = await pgAvailable();
const SKIP = !gitFound || !pg;
if (SKIP) console.warn(`[gitops-driver] skipped: ${!gitFound ? "git CLI not found" : PG_SKIP_REASON}`);

const LEDGER = "destinationrules/ledger-service.json";
const FIELD = "trafficPolicy.connectionPool.tcp.maxConnections";
const OBJECT = "DestinationRule/ledger-service";
const uid = () => Math.random().toString(36).slice(2, 10);

let db: TestDb;
let store: PgGitOpsStore;
let root = "";
let bare = "";
let work = "";
let emptyGlobal = "";
const forge = new InMemoryLocalForgeStore();

function sh(args: string[], cwd: string) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: emptyGlobal, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Dev Human", GIT_AUTHOR_EMAIL: "dev@example.com", GIT_COMMITTER_NAME: "Dev Human", GIT_COMMITTER_EMAIL: "dev@example.com" },
  }).trim();
}

function devCommit(path: string, edit: (o: any) => void, message: string): string {
  sh(["pull", "--ff-only", "-q", "origin", "main"], work);
  const abs = join(work, path);
  const o = JSON.parse(readFileSync(abs, "utf8"));
  edit(o);
  writeFileSync(abs, JSON.stringify(o, null, 2) + "\n");
  sh(["commit", "-q", "-am", message], work);
  sh(["push", "-q", "origin", "HEAD:main"], work);
  return sh(["rev-parse", "HEAD"], work);
}

beforeAll(async () => {
  if (SKIP) return;
  db = await openTestDb();
  store = new PgGitOpsStore(db.sql);
  await db.sql`UPDATE gitops_remediations SET next_check_at = NULL, lease_owner = NULL, lease_until = NULL WHERE incident_id LIKE 'INC-GITOPS-%' OR incident_id LIKE 'INC-GDRV-%'`;
  root = mkdtempSync(join(tmpdir(), "gitops-driver-"));
  emptyGlobal = join(root, "empty.gitconfig");
  writeFileSync(emptyGlobal, "");
  bare = join(root, "mesh.git");
  sh(["init", "-q", "--bare", "-b", "main", bare], root);
  work = join(root, "work");
  mkdirSync(work);
  sh(["init", "-q", "-b", "main"], work);
  cpSync(repo("demo-mesh/mesh"), work, { recursive: true });
  sh(["add", "-A"], work);
  sh(["commit", "-q", "-m", "seed mesh"], work);
  sh(["remote", "add", "origin", bare], work);
  sh(["push", "-q", "origin", "main"], work);
}, 120_000);

afterAll(async () => {
  if (SKIP) return;
  await db.sql`UPDATE gitops_remediations SET next_check_at = NULL, lease_owner = NULL, lease_until = NULL WHERE incident_id LIKE 'INC-GDRV-%'`;
  await db.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

interface Recorded {
  completed: { id: string; before: string; after: string }[];
  escalations: { id: string; reason: string }[];
  events: { id: string; to: string; trigger: string }[];
  cluster: { id: string; fields: { field: string; value: string }[] }[];
  notes: NotificationMessage[];
  audit: HistoryEventInput[];
  failCompleteOnce: boolean;
}

function deps(rec: Recorded): GitOpsDriverDeps {
  return {
    store,
    providerFor: async (c: GitOpsConnection) =>
      new LocalGitProvider({ repo: { provider: "local", repositoryId: c.repositoryId, locator: c.locator }, store: forge, root, ciScript: repo("demo-mesh/ci/validate-mesh.mjs"), git: new GitCli() }),
    hooks: {
      async completeExecution(r, before, after) {
        if (rec.failCompleteOnce) {
          rec.failCompleteOnce = false;
          throw new Error("incident store unavailable");
        }
        rec.completed.push({ id: r.id, before, after });
      },
      async escalate(r, reason) {
        rec.escalations.push({ id: r.id, reason });
      },
      async appendEvent(r, ev) {
        rec.events.push({ id: r.id, to: ev.to, trigger: ev.trigger });
      },
      async recordClusterState(r, fields) {
        rec.cluster.push({ id: r.id, fields });
      },
      async proposeCompensation() {},
    },
    control: async () => ({ killSwitch: false, autonomy: "L2" }),
    notifier: { name: "test", notify: async (m) => (rec.notes.push(m), { notifier: "test", delivered: true }) },
    audit: { append: async (e) => (rec.audit.push(e), { id: String(rec.audit.length), tsMs: Date.now(), ...e }), list: async () => [] },
    clock: { now: () => Date.now() },
    policyFor: (c) => policyFrom(c, { approvalTimeoutMinutes: 15 }, "sre-on-call", 10),
  };
}

const recorded = (): Recorded => ({ completed: [], escalations: [], events: [], cluster: [], notes: [], audit: [], failCompleteOnce: false });

async function setup(changes: FieldChange[]) {
  const repositoryId = `local/driver-${uid()}`;
  const conn = await store.createConnection({
    provider: "local",
    repositoryId,
    locator: bare,
    targetBranch: "main",
    managedPaths: ["destinationrules", "configmaps"],
    controller: "demo-mesh-sync",
    auth: { kind: "none" },
    mergeMode: "platform",
    requiredChecks: ["validate-mesh"],
    ciTimeoutS: 600,
    syncTimeoutS: 300,
    enabled: true,
    validation: { ok: true, checkedAtMs: Date.now(), checks: [] },
    createdBy: "pe",
  });
  const run = `RUN-GDRV-${uid()}`;
  const incidentId = `INC-GDRV-${uid()}`;
  await db.sql`INSERT INTO scenario_runs (id, scenario_id, title, window_start, window_end, evaluation_time) VALUES (${run}, 'LIVE', 'driver test', now(), now(), now())`;
  await db.sql`INSERT INTO incidents (id, number, run_id, scenario_id, service, summary, status, clock_anchor_ms, wall_anchor)
               VALUES (${incidentId}, ${200_000_000 + Math.floor(Math.random() * 1_000_000_000)}, ${run}, 'LIVE', 'ledger-service', 'test', 'EXECUTING', ${Date.now()}, now())`;
  const cause = devCommit(LEDGER, (o) => (o.spec.trafficPolicy.connectionPool.tcp.maxConnections = 20), "shrink ledger pool");
  const baseSha = sh(["--git-dir", bare, "rev-parse", "main"], root);
  const id = await store.nextRemediationId();
  const diffDigest = diffDigestOf(LEDGER, changes, baseSha);
  const d = newRemediationRecord({
    id,
    incidentId,
    runId: run,
    planId: "PLAN-1",
    actionId: "ACT-1",
    connectionId: conn.id,
    repositoryId,
    targetBranch: "main",
    controller: "demo-mesh-sync",
    strategy: "commit_revert",
    compensates: null,
    causeCommit: cause,
    baseSha,
    path: LEDGER,
    objectRef: OBJECT,
    changes,
    argsDigest: `args-${uid()}`,
    diffDigest,
    branch: remediationBranchName({ incidentId, actionId: "ACT-1", strategy: "commit_revert", diffDigest }),
    title: "Revert ledger pool shrink",
    body: "Field-level revert of the attributed change.",
    createdAtMs: Date.now(),
  });
  const { record, created } = await store.insertRemediation(d, `${incidentId}:exec-1`, `${incidentId}:${d.record.argsDigest}`);
  expect(created).toBe(true);
  return { conn, record, decision: d, repositoryId };
}

describe.skipIf(SKIP)("GitOps driver contract (core machine + Postgres store + real local git)", { timeout: 300_000 }, () => {
  it("drives open PR → real CI → human approval → real merge → controller sync → synced (complete_execution once), deferring a transient hook failure", async () => {
    resetDriverBackoff();
    const rec = recorded();
    const D = deps(rec);
    const { record, decision, repositoryId } = await setup([{ field: FIELD, from: "20", to: "200" }]);

    // 1. Inline step right after insert (as the execute command does): opens the PR, runs CI.
    let r = await driveRemediation(record, D, "api-1", { pendingEffects: decision.effects });
    expect(r.state).toBe("awaiting_approval_and_ci");
    expect(r.pr).toMatchObject({ number: expect.any(Number), branch: record.branch, baseSha: record.baseSha });
    expect(r.attempts.open).toBe(1); // the open attempt was not spent twice
    expect(r.ci.status).toBe("passed");
    expect(rec.notes.map((n) => n.eventType)).toContain("gitops_merge_approval_needed");
    expect(sh(["--git-dir", bare, "rev-parse", `refs/heads/${record.branch}`], root)).toBe(r.pr!.headSha);
    expect(JSON.parse(sh(["--git-dir", bare, "show", `${r.pr!.headSha}:${LEDGER}`], root)).spec.trafficPolicy.connectionPool.tcp.maxConnections).toBe(200);
    // Nothing merged yet: main untouched.
    expect(sh(["--git-dir", bare, "rev-parse", "main"], root)).toBe(record.baseSha);

    // 2. A human approves the exact head + diff (the API's job), then a worker drives the merge.
    const policy = policyFrom({ ciTimeoutS: 600, syncTimeoutS: 300, requiredChecks: ["validate-mesh"], mergeMode: "platform" }, { approvalTimeoutMinutes: 15 }, "sre-on-call", 10);
    const approved = applyMergeDecision(r, { decision: "approved", by: "alice", role: "sre-on-call", actorKind: "human", headSha: r.pr!.headSha, diffDigest: r.diffDigest, atMs: Date.now() }, policy, Date.now());
    expect(approved.ok).toBe(true);
    if (!approved.ok) return;
    r = await store.saveDecision(approved.decision, r.version);
    r = await driveRemediation(r, D, "worker-1");
    expect(r.state).toBe("awaiting_sync");
    const mainHead = sh(["--git-dir", bare, "rev-parse", "main"], root);
    expect(r.merge).toMatchObject({ sha: mainHead, by: "alice", byKind: "human" });
    expect(sh(["--git-dir", bare, "rev-parse", `${mainHead}^2`], root)).toBe(r.pr!.headSha);

    // 3. The controller reports the sync of the merge with the fixed field; the incident hook fails once (transient).
    const now = Date.now();
    await store.upsertControllerStatus({ controller: "demo-mesh-sync", repositoryId, branch: "main", revision: mainHead, syncedAtMs: now, reportedAtMs: now, kind: "argocd", selfHeal: true, reconcileIntervalSeconds: 10, syncWindow: { open: true }, health: "healthy", drift: [] });
    await store.appendSyncReport({
      reportId: `demo-mesh-sync:${mainHead}:1`,
      controller: "demo-mesh-sync",
      repositoryId,
      branch: "main",
      revision: mainHead,
      syncedAtMs: now,
      trigger: "new_revision",
      changed: [{ objectRef: OBJECT, path: LEDGER, field: FIELD, from: "20", to: "200", commitSha: r.pr!.headSha }],
      objects: [{ objectRef: OBJECT, path: LEDGER, fields: { [FIELD]: "200" } }],
      selfHealReverts: [],
    });
    rec.failCompleteOnce = true;
    const deferred = await driveRemediation(r, D, "worker-1");
    expect(deferred.state).toBe("awaiting_sync"); // not dropped, not half-applied
    expect(deferred.lastError).toMatch(/deferred .*incident store unavailable/);
    expect(rec.completed).toHaveLength(0);
    const [{ next }] = await db.sql`SELECT next_check_at AS next FROM gitops_remediations WHERE id = ${r.id}`;
    expect(new Date(next).getTime()).toBeGreaterThan(Date.now() + 2_000);

    // 4. driveDue picks it up when woken (as a controller report does) and completes once.
    expect(await store.wake({ remediationId: r.id })).toBe(1);
    expect(await driveDue(D, "worker-2")).toBeGreaterThanOrEqual(1);
    r = (await store.getRemediation(r.id))!;
    expect(r.state).toBe("synced");
    expect(r.sync).toMatchObject({ controller: "demo-mesh-sync", revision: mainHead, fields: [{ field: FIELD, value: "200" }] });
    expect(rec.completed).toEqual([{ id: r.id, before: expect.any(String), after: expect.any(String) }]);
    // Effects before the failed hook ran in the deferred attempt and run again on retry: hooks are idempotent by contract.
    expect(rec.cluster.length).toBeGreaterThanOrEqual(1);
    expect(rec.cluster.every((c) => c.id === r.id && c.fields[0]?.value === "200")).toBe(true);

    const timeline = (await store.events(r.id)).map((e) => e.to);
    for (const s of ["opening", "awaiting_approval_and_ci", "merge_ready", "merging", "awaiting_sync", "synced"]) expect(timeline).toContain(s);
    expect(rec.audit.some((a) => a.eventType === "gitops_synced")).toBe(true);
    expect(rec.events.some((e) => e.to === "synced")).toBe(true);
    const lease = await db.sql`SELECT lease_owner FROM gitops_remediations WHERE id = ${r.id}`;
    expect(lease[0].lease_owner).toBeNull();
  });

  it("CI failure closes the PR, deletes the real branch and escalates (compensation of open_pr); main is untouched", async () => {
    resetDriverBackoff();
    const rec = recorded();
    const D = deps(rec);
    // An invalid value (0 is outside 1..100000): the real CI fails it.
    const { record, decision } = await setup([{ field: FIELD, from: "20", to: "0" }]);
    const r = await driveRemediation(record, D, "api-1", { pendingEffects: decision.effects });
    expect(r.state).toBe("ci_failed");
    expect(r.ci.status).toBe("failed");
    expect(rec.escalations).toHaveLength(1);
    expect((await forge.get(bare, r.pr!.number))?.state).toBe("closed");
    expect(sh(["--git-dir", bare, "for-each-ref", `refs/heads/${record.branch}`], root)).toBe("");
    expect(sh(["--git-dir", bare, "rev-parse", "main"], root)).toBe(record.baseSha);
    // Terminal: a further drive changes nothing.
    const again = await driveRemediation(r, D, "worker-1");
    expect(again.version).toBe(r.version);
  });
});
