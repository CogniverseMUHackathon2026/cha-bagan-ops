// The worker relays every outbox notification to the configured Notifier (apps/worker/src/notifications.ts), inside
// the claim's savepoint, against the real outbox (chabagan_test) and a real HTTP receiver:
//   - NOTIFIER=webhook really POSTs, once per message, with Idempotency-Key outbox:<id>, and the row is recorded;
//   - a failing receiver rolls the recorded row back, the message stays, backs off 5 s and is delivered on retry;
//   - a message already recorded is not sent again; the worker refuses NOTIFIER=outbox; console is the default.
// Skips with a reason when Postgres is not reachable.

import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConsoleNotifier, WebhookNotifier, type Sql } from "@ops/adapters";
import { PgOutbox, type ClaimedMessage } from "@ops/adapters/src/db/incidentStore";
import type { Notifier } from "@ops/core";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "../contracts/pg";
import { deliverNotification, workerNotifier } from "../../apps/worker/src/notifications";

/* eslint-disable @typescript-eslint/no-explicit-any */

const PG = await pgAvailable();
const TAG = `NRL-${Math.random().toString(36).slice(2, 8)}`;

interface Received {
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}

/** A webhook receiver that answers `status()` and records what it got. */
async function receiver(status: () => number): Promise<{ server: Server; url: string; got: Received[] }> {
  const got: Received[] = [];
  const server = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const code = status();
      if (code < 300) got.push({ headers: req.headers, body: JSON.parse(data) });
      res.writeHead(code, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`, got };
}

async function enqueue(sql: Sql, label: string): Promise<number> {
  const [{ id }] = await sql<{ id: string }[]>`
    INSERT INTO outbox (topic, aggregate_id, dedupe_key, payload)
    VALUES ('notification', ${`${TAG}-${label}`}, ${`notify:${TAG}-${label}`}, ${sql.json({ channel: "incident", subject: `${label} subject`, body: `${label} body`, eventType: "attributed", severity: "SEV-1" })})
    RETURNING id`;
  return Number(id);
}

/** The worker's dispatch for this test's messages; other test files' messages are acknowledged untouched. */
const dispatchWith = (notifier: Notifier) => async (tx: any, m: ClaimedMessage) => {
  if (m.topic === "notification" && m.aggregateId.startsWith(TAG)) await deliverNotification(tx, m, notifier);
};

const recorded = async (sql: Sql, id: number) => (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM notifications WHERE outbox_id = ${id}`)[0].n;
const outboxRow = async (sql: Sql, id: number) =>
  (await sql<{ dispatched: boolean; attempts: number; last_error: string | null; due_in_s: number }[]>`
    SELECT dispatched_at IS NOT NULL AS dispatched, attempts, last_error, EXTRACT(EPOCH FROM available_at - now())::float AS due_in_s FROM outbox WHERE id = ${id}`)[0];

describe("worker notifier selection", () => {
  it("console by default, webhook by NOTIFIER, and refuses NOTIFIER=outbox (the worker is the outbox's relay)", () => {
    expect(workerNotifier({})).toBeInstanceOf(ConsoleNotifier);
    expect(workerNotifier({ NOTIFIER: "webhook", NOTIFY_WEBHOOK_URL: "http://127.0.0.1:9/hook" })).toBeInstanceOf(WebhookNotifier);
    expect(() => workerNotifier({ NOTIFIER: "webhook" })).toThrow(/NOTIFY_WEBHOOK_URL/);
    expect(() => workerNotifier({ NOTIFIER: "outbox" })).toThrow(/worker relays the outbox/);
  });
});

if (!PG) {
  describe("worker notification relay (Postgres)", () => {
    it.skip(`skipped: ${PG_SKIP_REASON}`, () => {});
  });
} else {
  let db: TestDb;
  beforeAll(async () => {
    db = await openTestDb();
    // Test database only: acknowledge messages left by other test files so each drain here sees only its own.
    await db.sql`UPDATE outbox SET dispatched_at = now(), dispatched_by = 'test-reset' WHERE dispatched_at IS NULL`;
  });
  afterAll(async () => {
    await db?.close();
  });

  describe("worker notification relay (Postgres)", () => {
    it("NOTIFIER=webhook: the drained message is POSTed once with Idempotency-Key outbox:<id> and recorded", async () => {
      const hook = await receiver(() => 200);
      try {
        const id = await enqueue(db.sql, "ok");
        const notifier = workerNotifier({ NOTIFIER: "webhook", NOTIFY_WEBHOOK_URL: hook.url });
        const r = await new PgOutbox(db.sql).drain("w-relay", 10, dispatchWith(notifier));
        expect(r.failed).toBe(0);
        expect(hook.got).toHaveLength(1);
        expect(hook.got[0].headers["idempotency-key"]).toBe(`outbox:${id}`);
        expect(hook.got[0].body).toMatchObject({ channel: "incident", subject: "ok subject", body: "ok body", entityId: `${TAG}-ok`, eventType: "attributed", severity: "SEV-1", dedupeKey: `outbox:${id}` });
        expect(await recorded(db.sql, id)).toBe(1);
        expect((await outboxRow(db.sql, id)).dispatched).toBe(true);
      } finally {
        hook.server.close();
      }
    });

    it("a failing receiver rolls the record back, keeps the message with a 5 s backoff, and the retry delivers it once", async () => {
      let code = 503;
      const hook = await receiver(() => code);
      try {
        const id = await enqueue(db.sql, "retry");
        const notifier = new WebhookNotifier({ url: hook.url, retriesPerCall: 0, failureThreshold: 100 });
        const outbox = new PgOutbox(db.sql);
        const first = await outbox.drain("w-relay", 10, dispatchWith(notifier));
        expect(first.failed).toBe(1);
        expect(await recorded(db.sql, id)).toBe(0); // the row written before the POST failed was rolled back
        const row = await outboxRow(db.sql, id);
        expect(row).toMatchObject({ dispatched: false, attempts: 1 });
        expect(row.last_error).toMatch(/HTTP 503/);
        expect(row.due_in_s).toBeGreaterThan(3);
        expect(row.due_in_s).toBeLessThanOrEqual(5);

        code = 200;
        await db.sql`UPDATE outbox SET available_at = now() WHERE id = ${id}`; // fast-forward the backoff
        const second = await outbox.drain("w-relay", 10, dispatchWith(notifier));
        expect(second.failed).toBe(0);
        expect(hook.got).toHaveLength(1);
        expect(hook.got[0].headers["idempotency-key"]).toBe(`outbox:${id}`);
        expect(await recorded(db.sql, id)).toBe(1);
        expect(await outboxRow(db.sql, id)).toMatchObject({ dispatched: true, attempts: 2 });
      } finally {
        hook.server.close();
      }
    });

    it("a message whose delivery was already recorded is not sent again", async () => {
      const hook = await receiver(() => 200);
      try {
        const id = await enqueue(db.sql, "again");
        await db.sql`INSERT INTO notifications (outbox_id, channel, subject, body, entity_id) VALUES (${id}, 'incident', 'again subject', '', ${`${TAG}-again`})`;
        const notifier = new WebhookNotifier({ url: hook.url });
        const r = await new PgOutbox(db.sql).drain("w-relay", 10, dispatchWith(notifier));
        expect(r.failed).toBe(0);
        expect(hook.got).toHaveLength(0);
        expect(await recorded(db.sql, id)).toBe(1);
      } finally {
        hook.server.close();
      }
    });
  });
}
