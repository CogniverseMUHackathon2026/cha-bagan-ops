// Transactional outbox, worker side (Section 19 "Transactional Outbox", R17): messages written with the state
// change are drained by the worker with FOR UPDATE SKIP LOCKED. Each message must be delivered exactly once
// across several workers; a failed delivery rolls back its own effect and backs off (5 s, 10 s, 20 s, 40 s),
// then parks after 5 attempts. The worker heartbeat feeds the dead-man's switch.
// The dispatch function here mirrors apps/worker/src/index.ts deliverNotification (it is not exported).

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Sql } from "@ops/adapters";
import { optionalModule } from "../helpers";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "./pg";

/* eslint-disable @typescript-eslint/no-explicit-any */
interface ClaimedMessage {
  id: number;
  topic: string;
  aggregateId: string;
  payload: Record<string, any>;
  attempts: number;
}
type Dispatch = (tx: any, m: ClaimedMessage) => Promise<void>;
interface OutboxModule {
  PgOutbox: new (sql: Sql) => {
    drain(workerId: string, limit: number, dispatch: Dispatch): Promise<{ dispatched: number; failed: number }>;
    stats(): Promise<{ pending: number; due: number; oldestPendingAgeS: number; parked: number; dispatched: number }>;
  };
  PgHeartbeat: new (sql: Sql) => {
    beat(workerId: string, info: Record<string, unknown>): Promise<void>;
    latest(): Promise<{ workerId: string; ageS: number; info: Record<string, unknown> } | null>;
  };
}

const mod = await optionalModule<OutboxModule>("packages/adapters/src/db/incidentStore.ts");
const PG = await pgAvailable();
const skip = !PG ? PG_SKIP_REASON : !mod.mod?.PgOutbox ? mod.reason || "PgOutbox not exported" : "";

const TAG = `OBX-${Math.random().toString(36).slice(2, 8)}`;

/** Delivers a notification the way the worker does; messages from other tests are acknowledged untouched. */
function deliver(seen: number[] = [], opts: { failOn?: number; slowMs?: number } = {}): Dispatch {
  return async (tx, m) => {
    seen.push(m.id);
    if (!m.aggregateId.startsWith(TAG)) return;
    if (opts.slowMs) await new Promise((r) => setTimeout(r, opts.slowMs));
    await tx`
      INSERT INTO notifications (outbox_id, channel, subject, body, entity_id)
      VALUES (${m.id}, 'test', ${String(m.payload.subject ?? "event")}, '', ${m.aggregateId})
      ON CONFLICT (outbox_id) DO NOTHING`;
    if (opts.failOn === m.id) throw new Error("notifier down (HTTP 503)");
  };
}

async function enqueue(sql: Sql, n: number, label: string): Promise<number[]> {
  const ids: number[] = [];
  for (let i = 0; i < n; i++) {
    const [{ id }] = await sql<{ id: string }[]>`
      INSERT INTO outbox (topic, aggregate_id, dedupe_key, payload)
      VALUES ('notification', ${`${TAG}-${label}`}, ${`notify:${TAG}-${label}-${i}`}, ${sql.json({ subject: `${label} ${i}` })})
      RETURNING id`;
    ids.push(Number(id));
  }
  return ids;
}

async function drainUntilIdle(outbox: InstanceType<OutboxModule["PgOutbox"]>, worker: string, dispatch: Dispatch, batch = 5) {
  for (let i = 0; i < 100; i++) {
    const r = await outbox.drain(worker, batch, dispatch);
    if (r.dispatched + r.failed === 0) return;
  }
}

const delivered = async (sql: Sql, id: number) => (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM notifications WHERE outbox_id = ${id}`)[0].n;
const row = async (sql: Sql, id: number) =>
  (
    await sql<{ dispatched_at: Date | null; dispatched_by: string | null; attempts: number; last_error: string | null; due_in_s: number }[]>`
      SELECT dispatched_at, dispatched_by, attempts, last_error, EXTRACT(EPOCH FROM available_at - now())::float AS due_in_s FROM outbox WHERE id = ${id}`
  )[0];

if (skip) {
  describe("Outbox contract: PgOutbox (Postgres)", () => {
    it.skip(`skipped: ${skip}`, () => {});
  });
} else {
  const { PgOutbox, PgHeartbeat } = mod.mod!;
  let db: TestDb;
  beforeAll(async () => {
    db = await openTestDb();
    // Test database only: acknowledge messages left by other test files so each drain here sees only its own.
    await db.sql`UPDATE outbox SET dispatched_at = now(), dispatched_by = 'test-reset' WHERE dispatched_at IS NULL`;
  });
  afterAll(async () => {
    await db?.close();
  });

  describe("Outbox contract: PgOutbox (Postgres)", () => {
    it("a dedupe key is written once: the same event cannot enqueue two messages", async () => {
      await enqueue(db.sql, 1, "dedupe");
      const again = await db.sql`
        INSERT INTO outbox (topic, aggregate_id, dedupe_key, payload)
        VALUES ('notification', ${`${TAG}-dedupe`}, ${`notify:${TAG}-dedupe-0`}, '{}'::jsonb)
        ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`;
      expect(again).toHaveLength(0);
      await drainUntilIdle(new PgOutbox(db.sql), "w-dedupe", deliver());
    });

    it("two workers on separate pools drain 40 messages: each is dispatched exactly once (SKIP LOCKED)", async () => {
      const ids = await enqueue(db.sql, 40, "race");
      const second = createDb(db.url);
      try {
        const seenA: number[] = [];
        const seenB: number[] = [];
        await Promise.all([
          drainUntilIdle(new PgOutbox(db.sql), "w-A", deliver(seenA, { slowMs: 2 })),
          drainUntilIdle(new PgOutbox(second), "w-B", deliver(seenB, { slowMs: 2 })),
        ]);
        const all = [...seenA, ...seenB].filter((id) => ids.includes(id));
        expect(all.sort((a, b) => a - b)).toEqual(ids); // every message once: none lost, none twice
        for (const id of ids) {
          expect(await delivered(db.sql, id)).toBe(1);
          const r = await row(db.sql, id);
          expect(r.dispatched_at).not.toBeNull();
          expect(["w-A", "w-B"]).toContain(r.dispatched_by);
          expect(r.attempts).toBe(1);
        }
      } finally {
        await second.end({ timeout: 2 });
      }
    });

    it("a failed delivery rolls back its own effect, keeps the message, records the error and backs off 5 s", async () => {
      const [id] = await enqueue(db.sql, 1, "fail");
      const r = await new PgOutbox(db.sql).drain("w-fail", 10, deliver([], { failOn: id }));
      expect(r.failed).toBe(1);
      expect(await delivered(db.sql, id)).toBe(0); // the notification written before the throw was rolled back
      const after = await row(db.sql, id);
      expect(after).toMatchObject({ dispatched_at: null, attempts: 1, last_error: "notifier down (HTTP 503)" });
      expect(after.due_in_s).toBeGreaterThan(3);
      expect(after.due_in_s).toBeLessThanOrEqual(5);
      // not due yet: an immediate second drain does not touch it
      const seen: number[] = [];
      await new PgOutbox(db.sql).drain("w-fail", 10, deliver(seen));
      expect(seen).not.toContain(id);
    });

    it("backoff doubles (5, 10, 20, 40 s) and the message parks for a day after 5 failed attempts", async () => {
      const [id] = await enqueue(db.sql, 1, "park");
      const outbox = new PgOutbox(db.sql);
      const delays: number[] = [];
      for (let attempt = 0; attempt < 5; attempt++) {
        await db.sql`UPDATE outbox SET available_at = now() WHERE id = ${id}`; // time passes
        await outbox.drain("w-park", 10, deliver([], { failOn: id }));
        delays.push(Math.round((await row(db.sql, id)).due_in_s));
      }
      expect(delays.slice(0, 4)).toEqual([5, 10, 20, 40]);
      expect(delays[4]).toBeGreaterThan(86_000);
      expect((await row(db.sql, id)).attempts).toBe(5);
      expect((await outbox.stats()).parked).toBeGreaterThanOrEqual(1);
      expect(await delivered(db.sql, id)).toBe(0);
    });

    it("stats report pending, due and lag", async () => {
      const [id] = await enqueue(db.sql, 1, "stats");
      await db.sql`UPDATE outbox SET available_at = now() - interval '30 seconds' WHERE id = ${id}`;
      const s = await new PgOutbox(db.sql).stats();
      expect(s.pending).toBeGreaterThanOrEqual(1);
      expect(s.due).toBeGreaterThanOrEqual(1);
      expect(s.oldestPendingAgeS).toBeGreaterThanOrEqual(29);
      await drainUntilIdle(new PgOutbox(db.sql), "w-stats", deliver());
      expect(await delivered(db.sql, id)).toBe(1);
    });

    it("heartbeat: the freshest beat is reported with its age (dead-man's switch input)", async () => {
      const hb = new PgHeartbeat(db.sql);
      await hb.beat(`${TAG}-worker`, { loops: 3, outboxPending: 0 });
      const latest = await hb.latest();
      expect(latest?.workerId).toBe(`${TAG}-worker`);
      expect(latest?.ageS).toBeLessThan(5);
      expect(latest?.info).toMatchObject({ loops: 3 });
    });
  });
}
