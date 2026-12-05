// GitOps platform API (reports/gitops-design.md §7, §9, §10 WP4): the controller status wire format, staleness, and
// the refusals of the connection API that happen before anything is stored (secrets, identity, role, unknown fields).
// With Postgres reachable, the controller ingest is exercised against the real PgGitOpsStore.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgGitOpsStore } from "@ops/adapters/src/db/gitopsStore";
import { PgAuditStore } from "@ops/adapters/src/db/stores";
import { controllerStale, ingestControllerReport, parseControllerReport, WireError } from "../../apps/web/src/server/gitops/controllers";
import { createConnection, patchConnection } from "../../apps/web/src/server/gitops/connections";
import { decideMerge } from "../../apps/web/src/server/gitops/remediations";
import { HttpError } from "../../apps/web/src/server/incidents/errors";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "../contracts/pg";

const SHA = "0123456789abcdef0123456789abcdef01234567";

async function failure(fn: () => unknown): Promise<{ status: number; code: string; body: Record<string, unknown> }> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status, code: e.code, body: { ...e.extra, message: e.message, detail: e.detail } };
    if (e instanceof Response) {
      const body = (await e.json()) as Record<string, unknown>;
      return { status: e.status, code: String(body.error), body };
    }
    throw e;
  }
  throw new Error("expected the call to fail");
}

const status = (over: Record<string, unknown> = {}) => ({
  controller: "demo-mesh-sync",
  repository: "local/demo-mesh-mesh",
  branch: "main",
  kind: "argocd",
  self_heal: true,
  reconcile_interval_seconds: 30,
  health: "healthy",
  revision: SHA,
  synced_at: "2026-12-05T10:00:00Z",
  ...over,
});

describe("controller status wire format (POST /api/gitops/controllers/status)", () => {
  it("parses a status with a sync report; the receipt time, not the controller's clock, is reportedAtMs", () => {
    const { status: s, report } = parseControllerReport(
      status({
        report: {
          report_id: "demo-mesh-sync:42",
          trigger: "new_revision",
          changed: [{ object: "DestinationRule/ledger-service", path: "destinationrules/ledger-service.json", field: "trafficPolicy.connectionPool.tcp.maxConnections", from: 20, to: 200 }],
          objects: [{ object: "DestinationRule/ledger-service", path: "destinationrules/ledger-service.json", fields: { "trafficPolicy.connectionPool.tcp.maxConnections": 200 } }],
        },
      }),
      1_000,
    );
    expect(s).toMatchObject({ controller: "demo-mesh-sync", repositoryId: "local/demo-mesh-mesh", branch: "main", revision: SHA, reportedAtMs: 1_000, selfHeal: true, reconcileIntervalSeconds: 30 });
    expect(report).toMatchObject({ reportId: "demo-mesh-sync:42", revision: SHA, trigger: "new_revision" });
    expect(report!.changed[0]).toMatchObject({ from: "20", to: "200", commitSha: SHA });
    expect(report!.objects[0].fields["trafficPolicy.connectionPool.tcp.maxConnections"]).toBe("200");
  });

  it("a heartbeat without a report is a status only", () => {
    expect(parseControllerReport(status(), 5).report).toBeNull();
  });

  it.each([
    ["controller", { controller: undefined }],
    ["self_heal", { self_heal: "yes" }],
    ["reconcile_interval_seconds", { reconcile_interval_seconds: 0 }],
    ["kind", { kind: "jenkins" }],
    ["revision", { revision: "not-a-sha" }],
    ["synced_at", { synced_at: "yesterday" }],
    ["report.trigger", { report: { report_id: "r1", trigger: "manual" } }],
    ["report.objects[0].fields", { report: { report_id: "r1", trigger: "interval", objects: [{ object: "A/b", path: "a/b.json", fields: [] }] } }],
  ])("refuses an invalid %s and names the field", (field, over) => {
    let err: unknown;
    try {
      parseControllerReport(status(over as Record<string, unknown>), 0);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(WireError);
    expect((err as WireError).field).toBe(field);
  });

  it("a report needs a revision", () => {
    expect(() => parseControllerReport(status({ revision: undefined, report: { report_id: "r", trigger: "interval" } }), 0)).toThrow(WireError);
  });

  it("a controller is stale after 3 reconcile intervals (at least 30 s)", () => {
    expect(controllerStale({ reportedAtMs: 0, reconcileIntervalSeconds: 5 }, 29_000)).toBe(false);
    expect(controllerStale({ reportedAtMs: 0, reconcileIntervalSeconds: 5 }, 31_000)).toBe(true);
    expect(controllerStale({ reportedAtMs: 0, reconcileIntervalSeconds: 600 }, 1_000_000)).toBe(false);
    expect(controllerStale({ reportedAtMs: 0, reconcileIntervalSeconds: 600 }, 1_900_000)).toBe(true);
  });

  it("ingest refuses an unknown field and an invalid body before touching the store", async () => {
    const ctx = { gitops: new Proxy({}, { get: () => () => { throw new Error("store must not be used"); } }) } as never;
    expect((await failure(() => ingestControllerReport(ctx, { ...status(), extra: 1 }))).status).toBe(422);
    const r = await ingestControllerReport(ctx, status({ self_heal: "no" }));
    expect(r.status).toBe(422);
    expect(await r.json()).toMatchObject({ error: "INVALID_FIELD", field: "self_heal" });
  });
});

describe("connection API refusals (nothing stored)", () => {
  const noCtx = new Proxy({}, { get: () => { throw new Error("nothing may be read or stored"); } }) as never;
  const body = (over: Record<string, unknown> = {}) => ({
    provider: "github",
    repository_id: "acme/mesh",
    locator: "acme/mesh",
    target_branch: "main",
    managed_paths: ["destinationrules/"],
    controller: "argocd-prod",
    auth: { kind: "token_ref", ref: "env:GITOPS_GITHUB_TOKEN" },
    merge_mode: "platform",
    allow_platform_merge: true,
    actor: "platform-demo",
    role: "platform-engineer",
    reason: "connect the mesh repo",
    ...over,
  });

  it("refuses a token-shaped value anywhere with SECRET_IN_BODY, before the actor check", async () => {
    for (const leak of [
      { auth: { kind: "token_ref", ref: "ghp_0123456789abcdef0123456789abcdef0123" } },
      { auth: { kind: "token_ref", ref: "env:GITOPS_GITHUB_TOKEN", token: "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRS" } },
      { actor: "agent", role: "agent", locator: "ghp_0123456789abcdef0123456789abcdef0123" },
    ]) {
      const f = await failure(() => createConnection(noCtx, body(leak as Record<string, unknown>)));
      expect(f.status === 422 && f.code).toBe("SECRET_IN_BODY");
      expect(JSON.stringify(f.body)).not.toMatch(/ghp_0123|github_pat_11/);
    }
  });

  it("refuses an unknown field", async () => {
    const f = await failure(() => createConnection(noCtx, body({ password: "x" })));
    expect(f.status).toBe(422);
  });

  it("only a human platform-engineer or engineering-manager connects a repository", async () => {
    expect((await failure(() => createConnection(noCtx, body({ actor: "agent", role: "agent", actor_kind: "agent" })))).status).toBe(403);
    expect((await failure(() => createConnection(noCtx, body({ actor: "sre-demo", role: "sre-on-call" })))).status).toBe(403);
  });

  it("a merge_mode platform connection needs explicit consent; auth must be an env var name", async () => {
    const consent = await failure(() => createConnection(noCtx, body({ allow_platform_merge: false })));
    expect(consent.status).toBe(422);
    expect(JSON.stringify(consent.body)).toContain("allow_platform_merge");
    const ref = await failure(() => createConnection(noCtx, body({ auth: { kind: "token_ref", ref: "GITOPS_GITHUB_TOKEN" } })));
    expect(ref.status).toBe(422);
  });

  it("PATCH refuses a secret too", async () => {
    const f = await failure(() => patchConnection(noCtx, "GRC-0001", { expected_version: 1, auth: { kind: "token_ref", ref: "ghp_0123456789abcdef0123456789abcdef0123" }, actor: "platform-demo", role: "platform-engineer", reason: "x" }));
    expect(f.code).toBe("SECRET_IN_BODY");
  });
});

describe("merge decision API refusals (POST /api/incidents/{id}/gitops/{rid}/decision)", () => {
  const noCtx = new Proxy({}, { get: () => { throw new Error("nothing may be read"); } }) as never;
  const decision = (over: Record<string, unknown> = {}) => ({ decision: "approve", head_sha: SHA, reason: "reviewed the diff", actor: "platform-demo", role: "platform-engineer", ...over });

  it("needs a decision, the reviewed head SHA and a reason before anything is read", async () => {
    expect((await failure(() => decideMerge(noCtx, "INC-1", "GRM-1", decision({ decision: "merge" })))).status).toBe(422);
    expect((await failure(() => decideMerge(noCtx, "INC-1", "GRM-1", decision({ head_sha: undefined })))).status).toBe(422);
    expect((await failure(() => decideMerge(noCtx, "INC-1", "GRM-1", decision({ head_sha: "main" })))).status).toBe(422);
    expect((await failure(() => decideMerge(noCtx, "INC-1", "GRM-1", decision({ reason: " " })))).status).toBe(422);
    expect((await failure(() => decideMerge(noCtx, "INC-1", "GRM-1", decision({ auto_merge: true })))).status).toBe(422);
  });
});

const PG = await pgAvailable();
if (!PG) {
  describe("controller ingest against Postgres", () => {
    it.skip(`skipped: ${PG_SKIP_REASON}`, () => {});
  });
} else {
  describe("controller ingest against Postgres", () => {
    let db: TestDb;
    const tag = Math.random().toString(36).slice(2, 8);
    beforeAll(async () => {
      db = await openTestDb();
    });
    afterAll(async () => {
      await db?.close();
    });

    it("stores the status, dedupes a re-sent report by report_id, and audits a sync", async () => {
      const ctx = { sql: db.sql, gitops: new PgGitOpsStore(db.sql), audit: new PgAuditStore(db.sql) } as never;
      const controller = `ctl-${tag}`;
      const body = status({ controller, repository: `local/test-${tag}`, report: { report_id: `${controller}:1`, trigger: "new_revision", changed: [] } });
      const r1 = await ingestControllerReport(ctx, body);
      expect(r1.status).toBe(200);
      expect(await r1.json()).toMatchObject({ accepted: true, duplicate: false, matchedConnection: null });
      const r2 = await ingestControllerReport(ctx, body);
      expect(await r2.json()).toMatchObject({ accepted: true, duplicate: true });
      const rows = await (ctx as { gitops: PgGitOpsStore }).gitops.listControllerStatus();
      expect(rows.find((c) => c.controller === controller)).toMatchObject({ repositoryId: `local/test-${tag}`, branch: "main", revision: SHA });
      const [audit] = await db.sql`SELECT count(*)::int AS n FROM history_events WHERE entity_id = ${`gitops:${controller}`} AND event_type = 'gitops_controller_sync'`;
      expect(Number(audit.n)).toBe(1); // the duplicate was not audited twice
    });
  });
}
