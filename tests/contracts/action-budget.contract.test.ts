// Contract for PgIncidentStore.executedActionsSince (the Section 20 per-hour action budget's input): counts
// action_executed events platform-wide recorded after the given wall-clock time; older executions and other event
// types do not count. Measured as a delta, since the test database is shared. Skips when Postgres is not reachable.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgIncidentStore } from "@ops/adapters/src/db/incidentStore";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "./pg";

const PG = await pgAvailable();
const HOUR = 60 * 60_000;

if (!PG) {
  describe("PgIncidentStore.executedActionsSince", () => {
    it.skip(`skipped: ${PG_SKIP_REASON}`, () => {});
  });
} else {
  let db: TestDb;
  const tag = Math.random().toString(36).slice(2, 8);

  beforeAll(async () => {
    db = await openTestDb();
  });
  afterAll(async () => {
    await db?.close();
  });

  describe("PgIncidentStore.executedActionsSince", () => {
    it("counts executions recorded in the window, across incidents, and nothing else", async () => {
      const store = new PgIncidentStore(db.sql);
      const since = Date.now() - HOUR;
      const before = await store.executedActionsSince(since);
      const row = (inc: string, v: number, type: string, agoMs: number) =>
        db.sql`INSERT INTO incident_events (incident_id, version, id, event_type, actor, ts_ms, recorded_at, payload)
               VALUES (${inc}, ${v}, ${`EV-${tag}-${inc}-${v}`}, ${type}, ${db.sql.json({ id: "t" })}, 0, ${new Date(Date.now() - agoMs)}, ${db.sql.json({})})`;
      await row(`INC-AB${tag}1`, 1, "action_executed", 5 * 60_000);
      await row(`INC-AB${tag}2`, 1, "action_executed", 30 * 60_000);
      await row(`INC-AB${tag}3`, 1, "action_executed", 2 * HOUR); // outside the window
      await row(`INC-AB${tag}4`, 1, "action_refused", 60_000); // not an execution
      expect(await store.executedActionsSince(since)).toBe(before + 2);
    });
  });
}
