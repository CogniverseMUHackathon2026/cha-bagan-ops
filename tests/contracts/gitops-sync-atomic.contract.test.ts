// Regression for a defect the R17 kill drill found (reports/test-evidence/load-balancer/SUMMARY.md): an API instance
// killed while the Git revert saga was syncing left HALF the revert on the cluster (maxConnections back to 200,
// http1MaxPendingRequests still 10) with no change record. The retry that took the dead executor's lease over then
// read "the world changed since the plan", refused, and escalated: the action was neither finished nor undoable.
//
// Fix: SimulatedCluster.set writes the value and its change record in one transaction, and the GitOps sync applies
// every field of the merged PR plus the "synced" mark in one transaction. This test kills the executor's database
// connections in the middle of the sync (the way a process kill does: the client goes away, the statement it was
// waiting on finishes on the server) and checks that nothing of the sync survives, then that a new executor finishes it.

import { afterAll, describe, expect, it } from "vitest";
import { GitPullRequestRemediation, SimulatedCluster, createDb, type Sql } from "@ops/adapters";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "./pg";

/* eslint-disable @typescript-eslint/no-explicit-any */

const PG = await pgAvailable();
const OBJ = "DestinationRule/ledger-service";
const F1 = "trafficPolicy.connectionPool.tcp.maxConnections";
const F2 = "trafficPolicy.connectionPool.http.http1MaxPendingRequests";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("GitOps sync is atomic when the executor dies half-way (R17 kill drill regression)", () => {
  let db: TestDb | undefined;
  afterAll(async () => {
    await db?.close();
  });

  it.skipIf(!PG)(`a killed executor leaves no half-applied revert; the next executor completes it once${PG ? "" : ` (skipped: ${PG_SKIP_REASON})`}`, async () => {
    db = await openTestDb();
    const sql = db.sql;
    const runId = `RUN-ATOMIC-${Math.random().toString(36).slice(2, 10)}`;
    const key = `INC-ATOMIC:${runId}`;
    for (const [field, value] of [[F1, "20"], [F2, "10"]]) {
      await sql`INSERT INTO sim_cluster_objects (run_id, object_ref, field, value, updated_by) VALUES (${runId}, ${OBJ}, ${field}, ${value}, 'seed')`;
    }
    const diff = [
      { objectRef: OBJ, field: F1, from: "20", to: "200" },
      { objectRef: OBJ, field: F2, from: "10", to: "1024" },
    ];
    const [{ number }] = await sql<{ number: number }[]>`
      INSERT INTO git_pull_requests (run_id, incident_id, action_id, idempotency_key, repository, path, branch, title, body, reverts_commit, diff, status, merge_sha)
      VALUES (${runId}, 'INC-ATOMIC', 'ACT-1-1', ${key}, 'mesh-config', 'mesh/ledger.yaml', 'revert/x', 'Revert x', 'test', 'abc1234', ${sql.json(diff as any)}, 'merged', 'def5678')
      RETURNING number`;

    const value = async (field: string) => (await sql<{ value: string }[]>`SELECT value FROM sim_cluster_objects WHERE run_id = ${runId} AND object_ref = ${OBJ} AND field = ${field}`)[0].value;
    const changes = async () => (await sql<{ field: string }[]>`SELECT field FROM sim_cluster_changes WHERE run_id = ${runId} AND idempotency_key = ${key}`).map((r) => r.field);
    const prStatus = async () => (await sql<{ status: string }[]>`SELECT status FROM git_pull_requests WHERE number = ${number}`)[0].status;

    // Hold the second field's row, so the executor has synced the first field and then waits on the second.
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let lockedPid!: (pid: number) => void;
    const holderPid = new Promise<number>((r) => (lockedPid = r));
    const holder = sql
      .begin(async (tx: any) => {
        await tx`SELECT 1 FROM sim_cluster_objects WHERE run_id = ${runId} AND object_ref = ${OBJ} AND field = ${F2} FOR UPDATE`;
        lockedPid(Number((await tx`SELECT pg_backend_pid() AS p`)[0].p));
        await Promise.race([released, sleep(15_000)]);
        throw new Error("rollback");
      })
      .catch(() => {});
    const pid = await holderPid;

    const doomedPool: Sql = createDb(db.url);
    const doomed = new GitPullRequestRemediation({ sql: doomedPool, cluster: new SimulatedCluster(doomedPool, runId), incidentId: "INC-ATOMIC" });
    const dying = doomed.continueQueued(number).then(
      () => "finished",
      () => "died",
    );
    // Wait until the executor is blocked inside the sync.
    for (let i = 0; ; i++) {
      const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
      if (n > 0) break;
      if (i > 200) throw new Error("the executor never reached the sync");
      await sleep(25);
    }
    // The process dies: its connections close from the client side; the server is left to finish what it was doing.
    await doomedPool.end({ timeout: 0 });
    release();
    await holder;
    expect(await dying).toBe("died");
    await sleep(300); // let the server notice the closed connection and abort the open transaction

    // Nothing of the interrupted sync survives: no half revert, no orphan value without its record, PR still merged.
    expect(await value(F1)).toBe("20");
    expect(await value(F2)).toBe("10");
    expect(await changes()).toEqual([]);
    expect(await prStatus()).toBe("merged");

    // The executor that takes over finishes the sync exactly once.
    const next = new GitPullRequestRemediation({ sql, cluster: new SimulatedCluster(sql, runId), incidentId: "INC-ATOMIC" });
    const r = await next.continueQueued(number);
    expect(r.saga.status).toBe("completed");
    expect(await value(F1)).toBe("200");
    expect(await value(F2)).toBe("1024");
    expect((await changes()).sort()).toEqual([F1, F2].sort());
    expect(await prStatus()).toBe("synced");
    // and a second continuation (a replay) changes nothing
    await next.continueQueued(number);
    expect(await changes()).toHaveLength(2);
  }, 60_000);
});
