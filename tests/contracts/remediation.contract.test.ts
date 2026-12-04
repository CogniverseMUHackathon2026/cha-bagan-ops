// Contract test for the Remediation port (dryRun / apply with an idempotency key), run against the two
// adapters Section 19 asks for: the simulated cluster and the Git pull-request adapter. Both keep their
// state in Postgres, so this suite needs the database; it skips with the reason otherwise. The modules are
// loaded defensively because the remediation lane is still building them.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConfigRevision, Remediation, RemediationAction } from "@ops/core";
import type { Sql } from "@ops/adapters";
import { optionalModule, scenario } from "../helpers";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "./pg";

interface ClusterLike {
  seed(revisions: ConfigRevision[]): Promise<void>;
  get(objectRef: string, field: string): Promise<string | null>;
  changes(): Promise<{ idempotencyKey: string }[]>;
}
interface SimModule {
  SimulatedCluster: new (sql: Sql, runId: string) => ClusterLike;
  SimulatedClusterRemediation: new (cluster: ClusterLike) => Remediation & { undo(key: string): Promise<unknown> };
}
interface GitModule {
  GitPullRequestRemediation: new (o: { sql: Sql; cluster: ClusterLike; incidentId: string; revisions?: ConfigRevision[]; controller?: string; ciFail?: boolean; clock?: () => number }) => Remediation & {
    lastSaga?: { status: string; log: { step: string; phase: string }[] };
    prs: { forIncident(id: string): Promise<{ status: string }[]> };
  };
}

const sim = await optionalModule<SimModule>("packages/adapters/src/remediation/simulatedCluster.ts");
const git = await optionalModule<GitModule>("packages/adapters/src/remediation/gitPullRequest.ts");
const PG = await pgAvailable();

const A = scenario("A");
const MAXCONN = A.revisions.find((r) => r.field.endsWith("maxConnections"))!;
const PENDING = A.revisions.find((r) => r.field.endsWith("http1MaxPendingRequests"))!;
const TARGET = `${MAXCONN.objectKind}/${MAXCONN.objectName}`;
const uid = () => Math.random().toString(36).slice(2, 10);
const rollBack = (p: Partial<RemediationAction> = {}): RemediationAction => ({ actionId: "ACT-2", kind: "roll_back", target: TARGET, field: MAXCONN.field, toValue: MAXCONN.previousValue, ...p });

let db: TestDb | undefined;
afterAll(async () => {
  await db?.close();
});

/** What every Remediation adapter must do. */
function remediationContract(label: string, make: () => Promise<{ port: Remediation; cluster: ClusterLike }>) {
  describe(`Remediation contract: ${label}`, () => {
    let port: Remediation;
    let cluster: ClusterLike;
    beforeAll(async () => {
      ({ port, cluster } = await make());
    });

    it("dryRun describes the change and changes nothing", async () => {
      const before = await cluster.get(TARGET, MAXCONN.field);
      const r = await port.dryRun(rollBack());
      expect(r).toMatchObject({ applied: false, dryRun: true });
      expect(r.note.length).toBeGreaterThan(10);
      expect(await cluster.get(TARGET, MAXCONN.field)).toBe(before);
      expect(before).toBe(MAXCONN.currentValue);
    });

    it("apply changes the world once and reports before/after", async () => {
      const key = `contract-${uid()}`;
      const r = await port.apply(rollBack(), key);
      expect(r).toMatchObject({ applied: true, dryRun: false });
      expect(r.before).toContain(MAXCONN.currentValue);
      expect(r.after).toContain(MAXCONN.previousValue);
      expect(await cluster.get(TARGET, MAXCONN.field)).toBe(MAXCONN.previousValue);
    });

    it("apply with the same idempotency key again has no second effect", async () => {
      const key = `contract-${uid()}`;
      await port.apply(rollBack(), key);
      const n = (await cluster.changes()).length;
      const again = await port.apply(rollBack(), key);
      expect(again.applied).toBe(true);
      expect((await cluster.changes()).length).toBe(n);
    });
  });
}

const reason = !PG ? PG_SKIP_REASON : sim.reason || git.reason;

if (!PG || !sim.mod) {
  describe("Remediation contract: simulated cluster", () => {
    it.skip(`skipped: ${!PG ? PG_SKIP_REASON : sim.reason}`, () => {});
  });
} else {
  const { SimulatedCluster, SimulatedClusterRemediation } = sim.mod;
  const fresh = async () => {
    db ??= await openTestDb();
    const cluster = new SimulatedCluster(db.sql, `RUN-TEST-${uid()}`);
    await cluster.seed(A.revisions);
    return cluster;
  };
  remediationContract("SimulatedClusterRemediation (Postgres)", async () => {
    const cluster = await fresh();
    return { port: new SimulatedClusterRemediation(cluster), cluster };
  });

  describe("simulated cluster: Command undo and races", () => {
    it("undo restores the value the key changed", async () => {
      const cluster = await fresh();
      const port = new SimulatedClusterRemediation(cluster);
      await port.apply(rollBack(), "undo-me");
      await port.undo("undo-me");
      expect(await cluster.get(TARGET, MAXCONN.field)).toBe(MAXCONN.currentValue);
    });

    it("two concurrent applies with the same key record a single change (adapter-level idempotency under a race)", async () => {
      const cluster = await fresh();
      const port = new SimulatedClusterRemediation(cluster);
      const results = await Promise.allSettled([port.apply(rollBack(), "race-key"), port.apply(rollBack(), "race-key")]);
      expect((await cluster.changes()).filter((c) => c.idempotencyKey === "race-key")).toHaveLength(1);
      // Both callers should get an answer; a unique-violation error for the loser is acceptable only
      // because executeOnce reserves the key before any adapter call (see the chaos tests).
      expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    });
  });
}

if (!PG || !sim.mod || !git.mod) {
  describe("Remediation contract: Git pull request", () => {
    it.skip(`skipped: ${reason}`, () => {});
  });
} else {
  const { SimulatedCluster } = sim.mod;
  const { GitPullRequestRemediation } = git.mod;
  const make = async (o: { ciFail?: boolean } = {}) => {
    db ??= await openTestDb();
    const cluster = new SimulatedCluster(db.sql, `RUN-TEST-${uid()}`);
    await cluster.seed(A.revisions);
    const incidentId = `INC-TEST-${uid()}`;
    const port = new GitPullRequestRemediation({ sql: db.sql, cluster, incidentId, revisions: A.revisions, controller: "argocd-mesh", ...o });
    return { port, cluster, incidentId };
  };
  remediationContract("GitPullRequestRemediation (Postgres, inline CI + sync)", make);

  describe("Git remediation saga (R11)", () => {
    it("a merged revert restores every field the commit changed (maxConnections and http1MaxPendingRequests)", async () => {
      const { port, cluster } = await make();
      await port.apply(rollBack(), `git-${uid()}`);
      expect(await cluster.get(TARGET, MAXCONN.field)).toBe(MAXCONN.previousValue);
      expect(await cluster.get(TARGET, PENDING.field)).toBe(PENDING.previousValue);
      expect(port.lastSaga?.status).toBe("completed");
    });

    it("the same key opens one pull request", async () => {
      const { port, incidentId } = await make();
      const key = `git-${uid()}`;
      await port.apply(rollBack(), key);
      await port.apply(rollBack(), key);
      expect(await port.prs.forIncident(incidentId)).toHaveLength(1);
    });

    it("CI failure compensates in reverse: the PR is closed, the cluster is untouched, nothing reported as applied", async () => {
      const { port, cluster, incidentId } = await make({ ciFail: true });
      const r = await port.apply(rollBack(), `git-${uid()}`);
      expect(r.applied).toBe(false);
      expect(port.lastSaga?.status).toBe("compensated");
      expect(port.lastSaga?.log.filter((l) => l.phase === "compensate").map((l) => l.step)).toEqual(["open_revert_pr"]);
      expect((await port.prs.forIncident(incidentId))[0].status).toBe("closed");
      expect(await cluster.get(TARGET, MAXCONN.field)).toBe(MAXCONN.currentValue);
    });
  });
}
