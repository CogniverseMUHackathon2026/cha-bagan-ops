// R11 wiring of the Git PR adapter (Postgres): a revert that conflicts with a later commit is never forced, and an
// approved field-level forward-fix runs the core's conflict-aware saga to the end. Uses the RC variant fixture
// (a later commit in the same YAML block) and scenario A (a clean revert keeps the plain revert saga).
// Skips with the reason when Postgres or the variant fixture is missing.

import { afterAll, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { CONFLICT_AWARE_SAGA_STEPS, GIT_SAGA_STEPS, analyseRevert, revertResolutionAction, type ConfigRevision, type RemediationAction } from "@ops/core";
import { loadScenarioFile } from "../packages/adapters/src/fixtures/loadScenario";
import { SimulatedCluster } from "../packages/adapters/src/remediation/simulatedCluster";
import { GitPullRequestRemediation, gitRevertDryRun } from "../packages/adapters/src/remediation/gitPullRequest";
import { repo, scenario } from "./helpers";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "./contracts/pg";

const RC_PATH = repo("fixtures/advanced/variants/scenario-RC.compact.json");
const PG = await pgAvailable();
const uid = () => Math.random().toString(36).slice(2, 10);

let db: TestDb | undefined;
afterAll(async () => {
  await db?.close();
});

const ref = (r: ConfigRevision) => `${r.objectKind}/${r.objectName}`;

async function setup(revisions: ConfigRevision[], cause: ConfigRevision, approvedStrategy: "commit_revert" | "field_forward_fix") {
  db ??= await openTestDb();
  const cluster = new SimulatedCluster(db.sql, `RUN-R11-${uid()}`);
  await cluster.seed(revisions);
  const incidentId = `INC-R11-${uid()}`;
  const analysis = analyseRevert({ cause, revisions });
  const port = new GitPullRequestRemediation({ sql: db.sql, cluster, incidentId, revisions, controller: "argocd-mesh", analysis, approvedStrategy });
  const action: RemediationAction = { actionId: "ACT-1-1", kind: "roll_back", target: ref(cause), field: cause.field, toValue: cause.previousValue };
  return { cluster, incidentId, analysis, port, action };
}

if (!PG || !existsSync(RC_PATH)) {
  describe("R11 wiring: Git PR adapter", () => {
    it.skip(`skipped: ${!PG ? PG_SKIP_REASON : `${RC_PATH} missing (run pnpm fixtures:variants)`}`, () => {});
  });
} else {
  const RC = loadScenarioFile(RC_PATH);
  // The cause: the pool limit lowered in the hotfix commit (the field check-variants attributes RC to).
  const cause = RC.revisions.find((r) => /connectionPool/.test(r.field) && Number(r.currentValue) < Number(r.previousValue))!;
  const later = RC.revisions.find((r) => r.path === cause.path && r.commitSha !== cause.commitSha && r.committedAtMs > cause.committedAtMs)!;
  const sibling = RC.revisions.find((r) => r.commitSha === cause.commitSha && r.id !== cause.id)!;

  describe("R11 wiring: a conflicting revert is never forced", () => {
    it("checkRevert runs safety_check → revert_conflict_check and picks the forward-fix; Git's dry-run names the later commit", async () => {
      const { port, action } = await setup(RC.revisions, cause, "commit_revert");
      const c = await port.checkRevert(action);
      expect(c.saga.log.map((l) => l.step)).toEqual(CONFLICT_AWARE_SAGA_STEPS.slice(0, 2));
      expect(c.chosen).toBe("field_forward_fix");
      expect(c.blocked).toBe(true);
      expect(c.dryRun.clean).toBe(false);
      expect(c.dryRun.detail).toContain(later.commitSha);
      expect(c.analysis.conflicts.some((x) => x.laterCommitSha === later.commitSha && x.laterField === later.field)).toBe(true);
    });

    it("apply() of the approved revert opens no PR and changes nothing on the cluster", async () => {
      const { port, action, cluster, incidentId } = await setup(RC.revisions, cause, "commit_revert");
      const r = await port.apply(action, `k-${uid()}`);
      expect(r.applied).toBe(false);
      expect(r.note).toMatch(/conflicts; not forced/);
      expect(await port.prs.forIncident(incidentId)).toHaveLength(0);
      expect(await cluster.get(ref(cause), cause.field)).toBe(cause.currentValue);
      expect(await cluster.get(ref(sibling), sibling.field)).toBe(sibling.currentValue);
    });

    it("dryRun of the revert says it would NOT open the revert PR and proposes the forward-fix", async () => {
      const { port, action } = await setup(RC.revisions, cause, "commit_revert");
      const r = await port.dryRun(action);
      expect(r.note).toMatch(/Would NOT open the revert PR/);
      expect(r.note).toContain(gitRevertDryRun(analyseRevert({ cause, revisions: RC.revisions })).detail);
    });
  });

  describe("R11 wiring: an approved forward-fix runs the conflict-aware saga", () => {
    it("opens a forward-fix PR on HEAD that sets only the causing field, keeps the later change and the non-causing field", async () => {
      const { port, action, cluster, incidentId, analysis } = await setup(RC.revisions, cause, "field_forward_fix");
      const ff = revertResolutionAction(analysis, () => "ACT-2-1");
      expect(ff.args.forward_fix_of).toBe(cause.commitSha);
      expect(ff.allowlisted).toBe(false);
      const r = await port.apply(action, `k-${uid()}`);
      expect(r.applied).toBe(true);
      expect(port.lastSaga?.log.map((l) => l.step)).toEqual([...CONFLICT_AWARE_SAGA_STEPS]);
      const [pr] = await port.prs.forIncident(incidentId);
      expect(pr.kind).toBe("forward_fix");
      expect(pr.branch.startsWith(`forward-fix/${cause.commitSha}-`)).toBe(true);
      expect(pr.diff).toEqual([{ field: cause.field, from: cause.currentValue, to: cause.previousValue }]);
      expect(pr.status).toBe("synced");
      expect(await cluster.get(ref(cause), cause.field)).toBe(cause.previousValue);
      expect(await cluster.get(ref(later), later.field)).toBe(later.currentValue);
      expect(await cluster.get(ref(sibling), sibling.field)).toBe(sibling.currentValue);
    });
  });

  describe("R11 wiring: a clean revert keeps the plain revert saga", () => {
    it("scenario A with an analysis: same steps as before, the commit revert opened", async () => {
      const A = scenario("A");
      const aCause = A.revisions.find((r) => r.field.endsWith("maxConnections"))!;
      const { port, action, incidentId } = await setup(A.revisions, aCause, "commit_revert");
      const r = await port.apply(action, `k-${uid()}`);
      expect(r.applied).toBe(true);
      expect(port.lastCheck?.chosen).toBe("commit_revert");
      expect(port.lastSaga?.log.map((l) => l.step)).toEqual([...GIT_SAGA_STEPS]);
      expect((await port.prs.forIncident(incidentId))[0].kind).toBe("revert");
    });
  });
}
