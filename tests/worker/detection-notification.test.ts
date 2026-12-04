// Feature 2 end to end against Postgres (chabagan_test): a replayed scenario A run is detected in the background
// (the worker's detection = the API's triage, detectedBy "worker"), which opens one incident and queues its
// incident_detected notification in the outbox in the same transaction; the worker's relay records it; the signed-in
// person sees it in GET /api/notifications' store with the detection source and telemetry mode, unread, and read
// marks are per person. Detecting the same run again opens no second incident and no second notification.
// Skips with a reason when Postgres is not reachable.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ConsoleNotifier,
  PgAuditStore,
  PgAuthStore,
  PgConfigStore,
  PgNotificationStore,
  PgObservationStore,
  PgScenarioStore,
  loadPlatformConfig,
  loadScenarioFile,
} from "@ops/adapters";
import { PgHeartbeat, PgIdempotencyStore, PgIncidentStore, PgOutbox, PgSettingsStore, type ClaimedMessage } from "@ops/adapters/src/db/incidentStore";
import { PgCorrectionStore } from "@ops/adapters/src/db/correctionStore";
import { deliverNotification } from "../../apps/worker/src/notifications";
import type { IncidentCtx } from "../../apps/web/src/server/incidents/context";
import { ensureIncidentForRun } from "../../apps/web/src/server/incidents/service";
import { selectTelemetry } from "../../apps/web/src/server/telemetry/select";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "../contracts/pg";
import { repo } from "../helpers";

/* eslint-disable @typescript-eslint/no-explicit-any */

const PG = await pgAvailable();
const TAG = Math.random().toString(36).slice(2, 8);

if (!PG) {
  describe("background detection → in-app notification (Postgres)", () => {
    it.skip(`skipped: ${PG_SKIP_REASON}`, () => {});
  });
} else {
  let db: TestDb;
  let ctx: IncidentCtx;
  let runId: string;
  const eng = `eng-${TAG}`;
  const adm = `adm-${TAG}`;

  beforeAll(async () => {
    db = await openTestDb();
    const sql = db.sql;
    // Test database only: acknowledge messages left by other test files, so the drains here see only their own.
    await sql`UPDATE outbox SET dispatched_at = now(), dispatched_by = 'test-reset' WHERE dispatched_at IS NULL`;
    const config = new PgConfigStore(sql);
    await config.seedIfEmpty(loadPlatformConfig(repo("config/platform.json")), "system");
    const scenarios = new PgScenarioStore(sql);
    const observations = new PgObservationStore(sql);
    ctx = {
      sql, config, scenarios, observations, audit: new PgAuditStore(sql), clock: { now: () => Date.now() },
      telemetry: selectTelemetry({ fixture: observations, scenarios, env: { TELEMETRY_ADAPTER: "fixture" } }),
      incidents: new PgIncidentStore(sql), idempotency: new PgIdempotencyStore(sql), settings: new PgSettingsStore(sql),
      outbox: new PgOutbox(sql), heartbeat: new PgHeartbeat(sql), corrections: new PgCorrectionStore(sql),
    } as IncidentCtx;
    const d = loadScenarioFile(repo("fixtures/scenario-A.compact.json"));
    runId = (
      await scenarios.createRun({
        scenarioId: d.id, title: d.title, description: d.description, seed: 42, windowStartMs: d.windowStartMs, windowEndMs: d.windowEndMs,
        evaluationMs: d.evaluationMs, context: d.context, requests: d.requests, metrics: d.metrics, logs: d.logs, spans: d.spans, revisions: d.revisions,
      })
    ).id;
    const auth = new PgAuthStore(sql);
    await auth.upsertUser({ id: eng, displayName: "E", role: "engineer", password: "test-pass-123" });
    await auth.upsertUser({ id: adm, displayName: "A", role: "admin", password: "test-pass-123" });
  }, 180_000);
  afterAll(async () => {
    if (db) await db.sql`DELETE FROM app_users WHERE id IN (${eng}, ${adm})`;
    await db?.close();
  });

  /** The worker's relay over this incident's messages (others are acknowledged untouched). */
  const relay = (incidentId: string) =>
    new PgOutbox(db.sql).drain("worker-test", 100, async (tx: any, m: ClaimedMessage) => {
      if (m.topic === "notification" && m.aggregateId === incidentId) await deliverNotification(tx, m, new ConsoleNotifier({ sink: () => {} }));
    });

  describe("background detection → in-app notification (Postgres)", () => {
    let incidentId: string;

    it("the worker's detection opens one incident for the burning run, labelled as a fixture replay found in the background", async () => {
      const r = await ensureIncidentForRun(ctx, runId, "worker");
      expect(r.created).toBe(true);
      incidentId = r.incident!.id;
      const loaded = (await ctx.incidents.load(incidentId))!;
      expect(loaded.events.find((e) => e.type === "incident_detected")!.payload).toMatchObject({ detectedBy: "worker", telemetryMode: "fixture", runId });
    }, 120_000);

    it("the relay turns its incident_detected outbox message into one in-app notification, unread for everyone", async () => {
      await relay(incidentId);
      const store = new PgNotificationStore(db.sql);
      const mine = (await store.list(eng, 100)).filter((n) => n.incidentId === incidentId && n.eventType === "incident_detected");
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ channel: "oncall", scenarioId: "A", detectedBy: "worker", telemetryMode: "fixture", read: false });
      expect(await store.unreadCount(eng)).toBeGreaterThanOrEqual(1);
    });

    it("read marks are per person", async () => {
      const store = new PgNotificationStore(db.sql);
      const [n] = (await store.list(eng, 100)).filter((x) => x.incidentId === incidentId && x.eventType === "incident_detected");
      expect(await store.markRead(eng, [n.id])).toBe(1);
      expect(await store.markRead(eng, [n.id])).toBe(0); // idempotent
      expect((await store.list(eng, 100)).find((x) => x.id === n.id)!.read).toBe(true);
      expect((await store.list(adm, 100)).find((x) => x.id === n.id)!.read).toBe(false);
    });

    it("detecting the same run again (worker or a request) opens no second incident and no second notification", async () => {
      expect((await ensureIncidentForRun(ctx, runId, "worker")).created).toBe(false);
      expect((await ensureIncidentForRun(ctx, runId, "request")).created).toBe(false);
      await relay(incidentId);
      const [{ n: incidents }] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM incidents WHERE run_id = ${runId}`;
      expect(incidents).toBe(1);
      const detected = (await new PgNotificationStore(db.sql).list(eng, 100)).filter((x) => x.incidentId === incidentId && x.eventType === "incident_detected");
      expect(detected).toHaveLength(1);
    });
  });
}
