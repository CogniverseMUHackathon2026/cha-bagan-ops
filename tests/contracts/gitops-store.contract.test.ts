// Contract test for the GitOps Postgres store (reports/gitops-design.md §3, §9): connections with optimistic
// versions and one enabled connection per repository; remediations with idempotency + one active PR per exact change;
// append-only transition events; claimDue leases with SKIP LOCKED across two connection pools (two workers / two API
// instances, R17); controller status and duplicate sync reports; local forge PR numbering under concurrency.
// Runs on the separate test database (tests/contracts/pg.ts); every test uses its own random ids.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GitOpsConcurrencyError,
  GitOpsConnectionConflictError,
  PgGitOpsStore,
  PgLocalForgeStore,
  createDb,
  type NewGitOpsConnection,
  type Sql,
} from "@ops/adapters";
import type { ControllerStatus, ControllerSyncReport, GitOpsDecision, GitOpsRemediationRecord, GitOpsState } from "@ops/core";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "./pg";

const available = await pgAvailable();
if (!available) console.warn(`[gitops-store] skipped: ${PG_SKIP_REASON}`);

const uid = () => Math.random().toString(36).slice(2, 10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NOW = Date.now();

let db: TestDb;
let sql2: Sql;
let store: PgGitOpsStore;
let store2: PgGitOpsStore;

beforeAll(async () => {
  if (!available) return;
  db = await openTestDb();
  sql2 = createDb(db.url);
  store = new PgGitOpsStore(db.sql);
  store2 = new PgGitOpsStore(sql2);
  await parkTestRemediations();
});

/** Test rows (test database only) never stay due, so earlier runs cannot crowd claimDue's limit. */
async function parkTestRemediations() {
  await db.sql`UPDATE gitops_remediations SET next_check_at = NULL, lease_owner = NULL, lease_until = NULL WHERE incident_id LIKE 'INC-GITOPS-%'`;
}

afterAll(async () => {
  if (!available) return;
  await parkTestRemediations();
  await sql2?.end({ timeout: 2 });
  await db?.close();
});

function connection(repositoryId: string, p: Partial<NewGitOpsConnection> = {}): NewGitOpsConnection {
  return {
    provider: "local",
    repositoryId,
    locator: `/tmp/gitops/${repositoryId}.git`,
    targetBranch: "main",
    managedPaths: ["destinationrules", "configmaps"],
    controller: "demo-mesh-sync",
    auth: { kind: "none" },
    mergeMode: "platform",
    requiredChecks: ["validate-mesh"],
    ciTimeoutS: 600,
    syncTimeoutS: 300,
    enabled: true,
    validation: { ok: true, checkedAtMs: NOW, checks: [{ id: "git_cli", ok: true, severity: "info", detail: "git 2.x" }] },
    createdBy: "platform-engineer-1",
    ...p,
  };
}

async function seedIncident(): Promise<string> {
  const run = `RUN-GITOPS-${uid()}`;
  const inc = `INC-GITOPS-${uid()}`;
  await db.sql`
    INSERT INTO scenario_runs (id, scenario_id, title, window_start, window_end, evaluation_time)
    VALUES (${run}, 'LIVE', 'gitops store test', now(), now(), now())`;
  await db.sql`
    INSERT INTO incidents (id, number, run_id, scenario_id, service, summary, status, clock_anchor_ms, wall_anchor)
    VALUES (${inc}, ${100_000 + Math.floor(Math.random() * 1_000_000_000)}, ${run}, 'LIVE', 'ledger-service', 'test', 'EXECUTING', ${NOW}, now())`;
  return inc;
}

function record(id: string, incidentId: string, connectionId: string, p: Partial<GitOpsRemediationRecord> = {}): GitOpsRemediationRecord {
  return {
    id,
    incidentId,
    runId: "RUN-X",
    planId: "PLAN-1",
    actionId: "ACT-1",
    connectionId,
    repositoryId: "local/x",
    targetBranch: "main",
    controller: "demo-mesh-sync",
    strategy: "commit_revert",
    compensates: null,
    causeCommit: "a".repeat(40),
    baseSha: "b".repeat(40),
    path: "destinationrules/ledger-service.json",
    objectRef: "DestinationRule/ledger-service",
    changes: [{ field: "trafficPolicy.connectionPool.tcp.maxConnections", from: "20", to: "200" }],
    argsDigest: "args-1",
    diffDigest: "diff-1",
    branch: `ops/inc-${id.toLowerCase()}`,
    title: "Restore ledger pool",
    body: "body",
    pr: null,
    state: "opening",
    stateSinceMs: NOW,
    ci: { status: "pending", checks: [] },
    approval: null,
    merge: null,
    sync: null,
    attempts: {},
    deadlines: {},
    lastError: null,
    createdAtMs: NOW,
    version: 1,
    ...p,
  };
}

function decision(rec: GitOpsRemediationRecord, to: GitOpsState, nextCheckAtMs: number | null, trigger = "test"): GitOpsDecision {
  return {
    record: { ...rec, state: to, stateSinceMs: rec.stateSinceMs + 1 },
    effects: [],
    events: [{ from: rec.state === to ? rec.state : rec.state, to, trigger, actor: "test", detail: `${rec.state} -> ${to}` }],
    nextCheckAtMs,
  };
}

async function newRemediation(conn: string, incidentId: string, p: Partial<GitOpsRemediationRecord> = {}, nextCheckAtMs: number | null = NOW - 1_000) {
  const id = await store.nextRemediationId();
  const rec = record(id, incidentId, conn, p);
  const d: GitOpsDecision = { record: rec, effects: [], events: [{ from: null, to: "opening", trigger: "execute", actor: "sre", detail: "created" }], nextCheckAtMs };
  return store.insertRemediation(d, `key-${uid()}`, `dedupe-${uid()}`);
}

describe.skipIf(!available)("PgGitOpsStore contract (Postgres)", () => {
  it("connections: create/get/list, auth is a reference only, optimistic version, one enabled connection per repository", async () => {
    const repo = `local/repo-${uid()}`;
    const c = await store.createConnection(connection(repo, { auth: { kind: "token_ref", ref: "env:GITOPS_GITHUB_TOKEN" } }));
    expect(c).toMatchObject({ id: expect.stringMatching(/^GRC-\d{4,}$/), repositoryId: repo, version: 1, enabled: true, auth: { kind: "token_ref", ref: "env:GITOPS_GITHUB_TOKEN" } });
    expect(c.validatedAt).toBe(new Date(NOW).toISOString());
    expect(await store.getConnection(c.id)).toEqual(c);
    expect((await store.enabledConnectionFor(repo))?.id).toBe(c.id);
    expect((await store.listConnections()).some((x) => x.id === c.id)).toBe(true);

    const u = await store.updateConnection(c.id, { managedPaths: ["destinationrules"], requiredChecks: [] }, 1);
    expect(u).toMatchObject({ version: 2, managedPaths: ["destinationrules"], requiredChecks: [], targetBranch: "main", auth: c.auth });
    await expect(store2.updateConnection(c.id, { enabled: false }, 1)).rejects.toBeInstanceOf(GitOpsConcurrencyError);
    await expect(store.createConnection(connection(repo))).rejects.toBeInstanceOf(GitOpsConnectionConflictError);
    const disabled = await store.createConnection(connection(repo, { enabled: false }));
    expect(disabled.enabled).toBe(false);
    expect((await store.updateConnection(c.id, { enabled: false }, 2)).enabled).toBe(false);
    expect(await store.enabledConnectionFor(repo)).toBeNull();
  });

  it("insertRemediation: idempotent by key; a second key for the same active change returns conflictId; a terminal one frees the dedupe key", async () => {
    const conn = (await store.createConnection(connection(`local/repo-${uid()}`))).id;
    const inc = await seedIncident();
    const id = await store.nextRemediationId();
    const rec = record(id, inc, conn);
    const d: GitOpsDecision = { record: rec, effects: [], events: [{ from: null, to: "opening", trigger: "execute", actor: "sre", detail: "created" }], nextCheckAtMs: NOW };
    const key = `${inc}:key-1`;
    const dedupe = `${inc}:args-1`;
    const first = await store.insertRemediation(d, key, dedupe);
    expect(first).toMatchObject({ created: true, record: { id, state: "opening", version: 1, changes: rec.changes } });
    const replay = await store2.insertRemediation(d, key, dedupe);
    expect(replay).toEqual({ created: false, record: first.record });
    const other = await store.insertRemediation({ ...d, record: { ...rec, id: await store.nextRemediationId() } }, `${inc}:key-2`, dedupe);
    expect(other).toMatchObject({ created: false, conflictId: id });
    expect(await store.byIdempotencyKey(key)).toEqual(first.record);

    await store.saveDecision(decision(first.record, "rejected", null), 1);
    const after = await store.insertRemediation({ ...d, record: { ...rec, id: await store.nextRemediationId() } }, `${inc}:key-3`, dedupe);
    expect(after.created).toBe(true);
    expect((await store.forIncident(inc)).map((r) => r.state)).toEqual(["rejected", "opening"]);
  });

  it("saveDecision: optimistic version, events appended in order (append-only, per-remediation seq), whole deadlines JSON kept", async () => {
    const conn = (await store.createConnection(connection(`local/repo-${uid()}`))).id;
    const { record: r1 } = await newRemediation(conn, await seedIncident());
    const pr = { number: 7, url: "local-forge://x/pulls/7", branch: r1.branch, headSha: "c".repeat(40), baseSha: r1.baseSha };
    const d = decision({ ...r1, pr, deadlines: { approvalBy: NOW + 900_000, retryAt: NOW + 5_000, syncWarnedAt: NOW } }, "awaiting_approval_and_ci", NOW + 30_000, "pr_opened");
    const r2 = await store.saveDecision(d, r1.version);
    expect(r2).toMatchObject({ version: 2, state: "awaiting_approval_and_ci", pr, deadlines: { approvalBy: NOW + 900_000, retryAt: NOW + 5_000, syncWarnedAt: NOW } });
    // A concurrent writer that read version 1 loses; nothing it sent is stored.
    await expect(store2.saveDecision(decision(r1, "open_failed", null), r1.version)).rejects.toMatchObject({ name: "GitOpsConcurrencyError", reason: "version" });
    expect((await store.getRemediation(r1.id))?.state).toBe("awaiting_approval_and_ci");
    await store.saveDecision(decision(r2, "merge_ready", NOW), r2.version);
    const evs = await store.events(r1.id);
    expect(evs.map((e) => [e.seq, e.from, e.to, e.trigger])).toEqual([
      [1, null, "opening", "execute"],
      [2, "opening", "awaiting_approval_and_ci", "pr_opened"],
      [3, "awaiting_approval_and_ci", "merge_ready", "test"],
    ]);
    expect(evs[0].at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it("claimDue: two workers on two pools never get the same record (SKIP LOCKED); live leases block, lapsed leases are re-claimable; terminal/not-due records are never claimed", async () => {
    const conn = (await store.createConnection(connection(`local/repo-${uid()}`))).id;
    const inc = await seedIncident();
    const ids = new Set<string>();
    for (let i = 0; i < 6; i++) ids.add((await newRemediation(conn, inc, {}, NOW - 10_000 + i)).record.id);
    const notDue = (await newRemediation(conn, inc, {}, Date.now() + 3_600_000)).record.id;
    const waitingHuman = (await newRemediation(conn, inc, {}, null)).record.id;
    const term = await newRemediation(conn, inc, {}, NOW - 5_000);
    await store.saveDecision(decision(term.record, "ci_failed", NOW - 5_000), term.record.version);

    const mine = (rs: GitOpsRemediationRecord[]) => rs.filter((r) => r.incidentId === inc).map((r) => r.id);
    const [a, b] = await Promise.all([store.claimDue(`w1-${inc}`, 100, 60_000), store2.claimDue(`w2-${inc}`, 100, 60_000)]);
    const got = [...mine(a), ...mine(b)];
    expect(new Set(got).size).toBe(got.length); // disjoint
    expect(new Set(got)).toEqual(ids);
    expect(got).not.toContain(notDue);
    expect(got).not.toContain(waitingHuman);
    expect(got).not.toContain(term.record.id);
    expect(mine(await store2.claimDue(`w3-${inc}`, 100, 60_000))).toEqual([]);

    // Another worker cannot save over a live lease; the holder can.
    const held = a.find((r) => r.incidentId === inc) ?? b.find((r) => r.incidentId === inc)!;
    const holder = mine(a).includes(held.id) ? `w1-${inc}` : `w2-${inc}`;
    await expect(store.saveDecision(decision(held, "awaiting_approval_and_ci", NOW), held.version, `intruder-${inc}`)).rejects.toMatchObject({ reason: "lease" });
    const saved = await store.saveDecision(decision(held, "awaiting_approval_and_ci", NOW - 1), held.version, holder);
    expect(saved.version).toBe(held.version + 1);
    await store.releaseLease(held.id, holder);
    expect(mine(await store.claimDue(`w4-${inc}`, 100, 60_000))).toEqual([held.id]);

    // Short leases lapse and the record can be claimed again (a dead worker).
    const short = (await newRemediation(conn, inc, {}, NOW - 1)).record.id;
    expect(mine(await store.claimDue(`dead-${inc}`, 100, 50))).toContain(short);
    await sleep(120);
    expect(mine(await store2.claimDue(`alive-${inc}`, 100, 60_000))).toContain(short);
  });

  it("claimDue honours a test clock (nowMs) for what is due", async () => {
    const conn = (await store.createConnection(connection(`local/repo-${uid()}`))).id;
    const inc = await seedIncident();
    const future = Date.now() + 10 * 60_000;
    const r = (await newRemediation(conn, inc, {}, future)).record.id;
    expect((await store.claimDue(`c1-${inc}`, 100, 60_000)).map((x) => x.id)).not.toContain(r);
    expect((await store.claimDue(`c1-${inc}`, 100, 60_000, future + 1)).map((x) => x.id)).toContain(r);
  });

  it("wake: makes matching non-terminal records due now (repository/branch/state filters), never terminal ones", async () => {
    const repo = `local/repo-${uid()}`;
    const conn = (await store.createConnection(connection(repo))).id;
    const inc = await seedIncident();
    const later = Date.now() + 3_600_000;
    const syncing = (await newRemediation(conn, inc, { repositoryId: repo, state: "awaiting_sync" }, later)).record;
    const human = (await newRemediation(conn, inc, { repositoryId: repo, state: "awaiting_approval_and_ci" }, null)).record;
    const done = (await newRemediation(conn, inc, { repositoryId: repo }, later)).record;
    await store.saveDecision(decision(done, "verified", null), done.version);
    expect(await store.wake({ repositoryId: repo, branch: "main", states: ["awaiting_sync"] })).toBe(1);
    expect((await store.claimDue(`wk-${inc}`, 100, 60_000)).filter((r) => r.incidentId === inc).map((r) => r.id)).toEqual([syncing.id]);
    expect(await store.wake({ remediationId: human.id })).toBe(1);
    expect(await store.wake({ remediationId: done.id })).toBe(0);
  });

  it("controller status: upsert keeps the newest report; sync reports are stored once per report id and listed in time order", async () => {
    const repo = `local/repo-${uid()}`;
    const st: ControllerStatus = {
      controller: "demo-mesh-sync",
      repositoryId: repo,
      branch: "main",
      revision: "d".repeat(40),
      syncedAtMs: NOW,
      reportedAtMs: NOW,
      kind: "argocd",
      selfHeal: true,
      reconcileIntervalSeconds: 10,
      syncWindow: { open: true },
      health: "healthy",
      drift: [],
    };
    await store.upsertControllerStatus(st);
    await store.upsertControllerStatus({ ...st, revision: "e".repeat(40), reportedAtMs: NOW + 1_000, syncWindow: { open: false, opensAtMs: NOW + 60_000, reason: "freeze" } });
    await store2.upsertControllerStatus({ ...st, revision: "f".repeat(40), reportedAtMs: NOW - 1_000 }); // late, older heartbeat
    expect(await store.controllerStatus("demo-mesh-sync", repo, "main")).toEqual({
      ...st,
      revision: "e".repeat(40),
      reportedAtMs: NOW + 1_000,
      syncWindow: { open: false, opensAtMs: NOW + 60_000, reason: "freeze" },
    });
    expect(await store.controllerStatus("demo-mesh-sync", repo, "other")).toBeNull();

    const rep = (n: number): ControllerSyncReport => ({
      reportId: `demo-mesh-sync:${repo}:${n}`, // report ids are unique per controller across runs
      controller: "demo-mesh-sync",
      repositoryId: repo,
      branch: "main",
      revision: String(n).repeat(40).slice(0, 40),
      syncedAtMs: NOW + n * 1_000,
      trigger: "new_revision",
      changed: [{ objectRef: "DestinationRule/ledger-service", path: "destinationrules/ledger-service.json", field: "x", from: "1", to: "2", commitSha: "a".repeat(40) }],
      objects: [{ objectRef: "DestinationRule/ledger-service", path: "destinationrules/ledger-service.json", fields: { x: "2" } }],
      selfHealReverts: [],
    });
    expect(await store.appendSyncReport(rep(2))).toEqual({ duplicate: false });
    expect(await store2.appendSyncReport(rep(2))).toEqual({ duplicate: true });
    expect(await store.appendSyncReport(rep(1))).toEqual({ duplicate: false });
    const list = await store.syncReportsSince("demo-mesh-sync", repo, "main", NOW);
    expect(list.map((r) => r.reportId)).toEqual([`demo-mesh-sync:${repo}:1`, `demo-mesh-sync:${repo}:2`]);
    expect(list[1]).toEqual(rep(2));
    expect(await store.syncReportsSince("demo-mesh-sync", repo, "main", NOW + 1_500)).toHaveLength(1);
  });
});

describe.skipIf(!available)("PgLocalForgeStore contract (Postgres)", () => {
  it("PR numbers are a per-repository sequence, unique under concurrent creates from two instances; one PR per branch; checks per head", async () => {
    const loc = `/tmp/gitops/forge-${uid()}.git`;
    const a = new PgLocalForgeStore(db.sql);
    const b = new PgLocalForgeStore(sql2);
    const mk = (i: number) => ({ repoLocator: loc, branch: `ops/b-${i}`, base: "main", baseSha: "a".repeat(40), headSha: "b".repeat(40), title: `t${i}`, body: "", idempotencyKey: `k${i}` });
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? a : b).create(mk(i))));
    expect(results.map((r) => r.pr.number).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const same = await Promise.all([a.create(mk(100)), b.create(mk(100))]);
    expect(same[0].pr.number).toBe(same[1].pr.number);
    expect(same.filter((r) => r.created)).toHaveLength(1);
    expect((await b.create(mk(0))).created).toBe(false);

    const n = same[0].pr.number;
    const head = "c".repeat(40);
    await a.recordChecks(loc, n, head, [{ name: "validate-mesh", status: "in_progress", conclusion: null, source: "local", headSha: head }]);
    await b.recordChecks(loc, n, head, [{ name: "validate-mesh", status: "completed", conclusion: "success", source: "local", headSha: head }]);
    await a.recordChecks(loc, n, "d".repeat(40), [{ name: "validate-mesh", status: "completed", conclusion: "failure", source: "local", headSha: "d".repeat(40) }]);
    expect(await a.checksForHead(loc, head)).toEqual([{ name: "validate-mesh", status: "completed", conclusion: "success", source: "local", headSha: head }]);
    const merged = await a.update(loc, n, { state: "merged", mergeSha: "e".repeat(40), mergedBy: "cha-bagan-ops[bot]", mergedAtMs: NOW });
    expect(merged).toMatchObject({ state: "merged", mergeSha: "e".repeat(40), mergedAtMs: NOW, title: "t100" });
    await b.addComment(loc, n, "hello");
    expect((await a.byBranch(loc, "ops/b-100"))?.comments.map((c) => c.body)).toEqual(["hello"]);
  });
});
