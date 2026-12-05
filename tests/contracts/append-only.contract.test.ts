// The history tables are append-only in the database itself: UPDATE and DELETE (001/002, row triggers) and TRUNCATE
// (009, statement triggers) are refused, including a TRUNCATE ... CASCADE. The test-suite's own cleanup
// (resetScenarioTables) never reaches them and keeps working. Skips with a reason when Postgres is not reachable.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Sql } from "@ops/adapters";
import { PG_SKIP_REASON, openTestDb, pgAvailable, resetScenarioTables, type TestDb } from "./pg";

const PG = await pgAvailable();

if (!PG) {
  describe("append-only history tables", () => {
    it.skip(`skipped: ${PG_SKIP_REASON}`, () => {});
  });
} else {
  let db: TestDb;
  const tag = `AO-${Math.random().toString(36).slice(2, 8)}`;

  beforeAll(async () => {
    db = await openTestDb();
    await db.sql`INSERT INTO history_events (id, entity_id, event_type, actor, payload) VALUES (${`${tag}-h`}, ${tag}, 'test_event', 'test', '{}'::jsonb)`;
    await db.sql`INSERT INTO incident_events (incident_id, version, id, event_type, actor, ts_ms, payload)
                 VALUES (${tag}, 1, ${`${tag}-e`}, 'incident_detected', '{"id":"t","role":"platform","kind":"system"}'::jsonb, 0, '{}'::jsonb)`;
  });
  afterAll(async () => {
    await db?.close();
  });

  /**
   * Run `stmt` in a transaction that is always rolled back: if the database allowed it, the test fails with
   * "allowed" and nothing is lost even in the test database.
   */
  const attempt = (stmt: string) =>
    db.sql.begin(async (tx) => {
      await tx.unsafe(stmt);
      throw new Error(`allowed: ${stmt}`);
    });

  describe("append-only history tables", () => {
    it("migration 009 is recorded and both TRUNCATE triggers exist", async () => {
      const [m] = await db.sql`SELECT name FROM schema_migrations WHERE name = '009_append_only_truncate.sql'`;
      expect(m?.name).toBe("009_append_only_truncate.sql");
      const t = await db.sql<{ tgname: string }[]>`SELECT tgname FROM pg_trigger WHERE tgname IN ('history_events_no_truncate', 'incident_events_no_truncate') ORDER BY tgname`;
      expect(t.map((r) => r.tgname)).toEqual(["history_events_no_truncate", "incident_events_no_truncate"]);
    });

    for (const table of ["incident_events", "history_events"]) {
      it(`${table}: TRUNCATE is refused`, async () => {
        await expect(attempt(`TRUNCATE ${table}`)).rejects.toThrow(new RegExp(`${table} is append-only: TRUNCATE is not allowed`));
        await expect(attempt(`TRUNCATE ${table} RESTART IDENTITY CASCADE`)).rejects.toThrow(/append-only: TRUNCATE/);
        await expect(attempt(`TRUNCATE scenario_runs, ${table} CASCADE`)).rejects.toThrow(/append-only: TRUNCATE/);
      });

      it(`${table}: UPDATE and DELETE are still refused`, async () => {
        const idCol = "id";
        await expect(db.sql.unsafe(`UPDATE ${table} SET payload = '{"x":1}'::jsonb WHERE ${idCol} LIKE '${tag}-%'`)).rejects.toThrow(/append-only: UPDATE/);
        await expect(db.sql.unsafe(`DELETE FROM ${table} WHERE ${idCol} LIKE '${tag}-%'`)).rejects.toThrow(/append-only: DELETE/);
      });
    }

    it("the rows are still there, and INSERT still works", async () => {
      const [{ n }] = await db.sql<{ n: number }[]>`SELECT (SELECT count(*) FROM history_events WHERE entity_id = ${tag}) + (SELECT count(*) FROM incident_events WHERE incident_id = ${tag}) AS n`;
      expect(Number(n)).toBe(2);
    });

    it("the test-suite cleanup (TRUNCATE of the scenario tables, CASCADE) is unaffected", async () => {
      // Rolled back afterwards (sentinel), so other test files' rows are not wiped by this check.
      await expect(
        db.sql.begin(async (tx) => {
          await resetScenarioTables(tx as unknown as Sql);
          const [{ n }] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM incident_events WHERE incident_id = ${tag}`;
          throw new Error(`rollback-sentinel incident_events=${n}`);
        }),
      ).rejects.toThrow("rollback-sentinel incident_events=1");
    });
  });
}
