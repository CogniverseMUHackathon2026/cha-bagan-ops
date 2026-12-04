// Contract tests for the Notifier port (Section 19 "Notification"; Observer subscribers; Transactional Outbox).
// One suite runs against every adapter: console/log, in-memory, webhook (against a fake HTTP receiver on
// 127.0.0.1, never the network) and the outbox-backed notifier (in memory; Postgres when reachable).
// The webhook's resilience is tested against that receiver: retry then success, no retry on 4xx, timeout, the
// breaker opening after consecutive failures and failing fast, and recovering through a half-open trial.

import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Notification, NotificationMessage, Notifier } from "@ops/core";
import {
  ConsoleNotifier,
  FanoutNotifier,
  InMemoryOutbox,
  MemoryNotifier,
  NotificationDeliveryError,
  OutboxNotifier,
  PgOutbox,
  PgOutboxWriter,
  WebhookNotifier,
  asNotification,
  notifierFromEnv,
  relayOutboxNotification,
  type Sql,
} from "@ops/adapters";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "./pg";

const NOW = Date.parse("2026-12-03T02:05:00+06:00");
const msg = (p: Partial<NotificationMessage> = {}): NotificationMessage => ({
  channel: "approvers",
  subject: "INC-001: approval requested",
  body: "Action ACT-003 needs a platform-engineer",
  entityId: "INC-001",
  eventType: "approval_requested",
  dedupeKey: `notify:EV-${Math.random().toString(36).slice(2, 10)}`,
  atMs: NOW,
  ...p,
});

// ---------- a fake webhook receiver ----------

interface Received {
  headers: IncomingMessage["headers"];
  body: string;
}
type Behaviour = (n: number, req: Received, res: ServerResponse) => void | Promise<void>;

class FakeReceiver {
  readonly received: Received[] = [];
  behaviour: Behaviour = (_n, _r, res) => void res.writeHead(200).end("ok");
  private server!: Server;
  url = "";

  async start() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const r = { headers: req.headers, body: Buffer.concat(chunks).toString("utf-8") };
        this.received.push(r);
        void this.behaviour(this.received.length, r, res);
      });
    });
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/hook`;
  }
  reset(b: Behaviour) {
    this.received.length = 0;
    this.behaviour = b;
  }
  stop() {
    this.server.closeAllConnections?.();
    return new Promise<void>((done) => this.server.close(() => done()));
  }
}

const receiver = new FakeReceiver();
beforeAll(() => receiver.start());
afterAll(() => receiver.stop());

// ---------- the shared contract ----------

function notifierContract(label: string, make: () => Promise<{ notifier: Notifier; delivered: () => Promise<NotificationMessage[]> }>) {
  describe(`Notifier contract: ${label}`, () => {
    let n: Notifier;
    let delivered: () => Promise<NotificationMessage[]>;
    beforeAll(async () => {
      ({ notifier: n, delivered } = await make());
    });

    it("has a name and returns a receipt naming it, delivered or queued, with the dedupe key", async () => {
      const m = msg();
      const r = await n.notify(m);
      expect(n.name).toMatch(/\S/);
      expect(r.notifier).toBe(n.name);
      expect(r.delivered || r.queued).toBe(true);
      expect(r.dedupeKey).toBe(m.dedupeKey);
    });
    it("what arrives carries the channel, subject, body and entity unchanged (incl. non-ASCII)", async () => {
      const m = msg({ subject: "INC-002: cause attributed", body: "DestinationRule/ledger-service maxConnections: 200 → 20 (a41f9c2)", entityId: "INC-002" });
      await n.notify(m);
      const got = (await delivered()).find((x) => x.dedupeKey === m.dedupeKey);
      expect(got).toMatchObject({ channel: m.channel, subject: m.subject, body: m.body, entityId: m.entityId });
    });
    it("the same dedupe key is delivered once", async () => {
      const m = msg();
      await n.notify(m);
      await n.notify(m);
      expect((await delivered()).filter((x) => x.dedupeKey === m.dedupeKey)).toHaveLength(1);
    });
    it("works through the minimal Notification port the spec names (asNotification)", async () => {
      const port: Notification = asNotification(n);
      const m = msg();
      await expect(port.notify(m)).resolves.toBeUndefined();
      expect((await delivered()).filter((x) => x.dedupeKey === m.dedupeKey)).toHaveLength(1);
      const r = await n.notify(msg());
      expect(r.notifier).toBe(n.name);
    });
  });
}

notifierContract("ConsoleNotifier (structured log line)", async () => {
  const lines: string[] = [];
  return {
    notifier: new ConsoleNotifier({ sink: (l) => lines.push(l) }),
    delivered: async () =>
      lines.map((l) => JSON.parse(l)).map((j) => ({ channel: j.channel, subject: j.subject, body: j.body, entityId: j.entity, dedupeKey: j.dedupeKey })),
  };
});

notifierContract("MemoryNotifier", async () => {
  const n = new MemoryNotifier();
  return { notifier: n, delivered: async () => n.sent };
});

notifierContract("WebhookNotifier (fake receiver on 127.0.0.1; the receiver dedupes on Idempotency-Key)", async () => {
  const seen = new Map<string, NotificationMessage>();
  return {
    notifier: new WebhookNotifier({ url: receiver.url, retriesPerCall: 0 }),
    delivered: async () => {
      for (const r of receiver.received) {
        const j = JSON.parse(r.body);
        const key = String(r.headers["idempotency-key"]);
        if (!seen.has(key)) seen.set(key, { channel: j.channel, subject: j.subject, body: j.body, entityId: j.entityId, dedupeKey: key });
      }
      return [...seen.values()];
    },
  };
});

notifierContract("OutboxNotifier (in-memory outbox, relayed by a worker drain)", async () => {
  const outbox = new InMemoryOutbox(() => NOW);
  const downstream = new MemoryNotifier();
  // Delivered = what the worker relays; the original dedupe key is the outbox row's dedupe_key.
  return {
    notifier: new OutboxNotifier(outbox),
    delivered: async () => {
      await outbox.drain(downstream);
      return downstream.sent.map((s) => ({ ...s, dedupeKey: outbox.rows.find((r) => `outbox:${r.id}` === s.dedupeKey)?.dedupeKey }));
    },
  };
});

// ---------- webhook: resilience against the fake receiver ----------

describe("WebhookNotifier: retries, timeout and circuit breaker (resilience module)", () => {
  it("posts JSON with Idempotency-Key and an HMAC signature", async () => {
    receiver.reset((_n, _r, res) => void res.writeHead(204).end());
    const w = new WebhookNotifier({ url: receiver.url, secret: "s3cret" });
    const m = msg();
    const r = await w.notify(m);
    expect(r).toMatchObject({ delivered: true, detail: "HTTP 204" });
    const [got] = receiver.received;
    expect(got.headers["content-type"]).toBe("application/json");
    expect(got.headers["idempotency-key"]).toBe(m.dedupeKey);
    expect(got.headers["x-signature"]).toBe(`sha256=${createHmac("sha256", "s3cret").update(got.body).digest("hex")}`);
    expect(JSON.parse(got.body)).toMatchObject({ channel: "approvers", eventType: "approval_requested", text: `${m.subject}\n${m.body}` });
  });

  it("a 503 is retried with the same Idempotency-Key, then succeeds", async () => {
    receiver.reset((n, _r, res) => void res.writeHead(n <= 2 ? 503 : 200).end(n <= 2 ? "busy" : "ok"));
    const w = new WebhookNotifier({ url: receiver.url, retriesPerCall: 2 });
    const r = await w.notify(msg());
    expect(r.delivered).toBe(true);
    expect(receiver.received).toHaveLength(3);
    expect(new Set(receiver.received.map((x) => x.headers["idempotency-key"])).size).toBe(1);
    expect(w.snapshot().breaker.state).toBe("closed");
  });

  it("a 4xx is not retried (the receiver answered) and does not count against the breaker", async () => {
    receiver.reset((_n, _r, res) => void res.writeHead(400).end("bad payload"));
    const w = new WebhookNotifier({ url: receiver.url, retriesPerCall: 2 });
    const e = await w.notify(msg()).catch((x) => x);
    expect(e).toBeInstanceOf(NotificationDeliveryError);
    expect(e).toMatchObject({ kind: "http", status: 400, retryable: false });
    expect(receiver.received).toHaveLength(1);
    expect(w.snapshot().breaker.state).toBe("closed");
  });

  it("a receiver slower than the timeout fails as a retryable timeout", async () => {
    receiver.reset((_n, _r, res) => void setTimeout(() => res.writeHead(200).end("late"), 400));
    const w = new WebhookNotifier({ url: receiver.url, retriesPerCall: 0, timeoutMs: 80 });
    const e = await w.notify(msg()).catch((x) => x);
    expect(e).toMatchObject({ kind: "timeout", retryable: true });
  });

  it("consecutive failures open the breaker; it then fails fast without calling the receiver, and a half-open trial closes it", async () => {
    let now = NOW;
    const clock = { now: () => now };
    receiver.reset((_n, _r, res) => void res.writeHead(503).end("down"));
    const w = new WebhookNotifier({ url: receiver.url, retriesPerCall: 0, failureThreshold: 3, cooldownMs: 30_000, clock });
    for (let i = 0; i < 3; i++) await expect(w.notify(msg())).rejects.toMatchObject({ kind: "http", status: 503 });
    expect(w.snapshot().breaker.state).toBe("open");
    expect(receiver.received).toHaveLength(3);

    const fast = await w.notify(msg()).catch((x) => x);
    expect(fast).toMatchObject({ kind: "circuit_open", retryable: true });
    expect(receiver.received).toHaveLength(3); // not called while open

    receiver.reset((_n, _r, res) => void res.writeHead(200).end("ok"));
    now += 30_000; // cooldown over: one trial call goes through
    expect((await w.notify(msg())).delivered).toBe(true);
    expect(w.snapshot().breaker.state).toBe("closed");
    expect(receiver.received).toHaveLength(1);
  });

  it("an unreachable receiver is a retryable network failure (no external network is touched)", async () => {
    const w = new WebhookNotifier({ url: "http://127.0.0.1:1/hook", retriesPerCall: 0, timeoutMs: 2_000 });
    await expect(w.notify(msg())).rejects.toMatchObject({ retryable: true });
  });
});

// ---------- outbox-backed delivery ----------

describe("OutboxNotifier + worker relay (in memory): never lost, never twice", () => {
  it("notify only stores; the worker relays with backoff after a downstream failure, then delivers once", async () => {
    let now = NOW;
    const outbox = new InMemoryOutbox(() => now);
    const n = new OutboxNotifier(outbox);
    const receipt = await n.notify(msg({ dedupeKey: "notify:EV-1" }));
    expect(receipt).toMatchObject({ delivered: false, queued: true, duplicate: false, dedupeKey: "notify:EV-1" });
    expect((await n.notify(msg({ dedupeKey: "notify:EV-1" }))).duplicate).toBe(true);
    expect(outbox.rows).toHaveLength(1);

    const flaky = new MemoryNotifier({ failFirst: 1 });
    expect(await outbox.drain(flaky)).toEqual({ dispatched: 0, failed: 1 });
    expect(outbox.rows[0]).toMatchObject({ attempts: 1, dispatched: false, lastError: "memory: receiver unavailable" });
    expect(await outbox.drain(flaky)).toEqual({ dispatched: 0, failed: 0 }); // backing off (5 s)
    now += 5_000;
    expect(await outbox.drain(flaky)).toEqual({ dispatched: 1, failed: 0 });
    expect(await outbox.drain(flaky)).toEqual({ dispatched: 0, failed: 0 });
    expect(flaky.sent).toHaveLength(1);
    expect(flaky.sent[0]).toMatchObject({ channel: "approvers", entityId: "INC-001", eventType: "approval_requested", dedupeKey: "outbox:1" });
  });

  it("a message without a dedupe key gets a content-derived one (the same message is stored once)", async () => {
    const outbox = new InMemoryOutbox(() => NOW);
    const n = new OutboxNotifier(outbox);
    const a = await n.notify(msg({ dedupeKey: undefined }));
    const b = await n.notify(msg({ dedupeKey: undefined }));
    expect(a.dedupeKey).toMatch(/^notify:INC-001:/);
    expect(b).toMatchObject({ duplicate: true, dedupeKey: a.dedupeKey });
  });

  it("relayOutboxNotification reads the payload the incident store writes for lifecycle events", async () => {
    const down = new MemoryNotifier();
    await relayOutboxNotification({ id: 42, aggregateId: "INC-009", payload: { channel: "oncall", eventType: "incident_escalated", eventId: "EV-9", actor: "platform", subject: "INC-009: incident escalated", body: "approval timed out" } }, down);
    expect(down.sent[0]).toMatchObject({ channel: "oncall", subject: "INC-009: incident escalated", body: "approval timed out", entityId: "INC-009", eventType: "incident_escalated", dedupeKey: "outbox:42" });
  });
});

describe("notifier selection by configuration and fan-out", () => {
  it("NOTIFIER picks the adapter; incomplete settings fail loudly", () => {
    expect(notifierFromEnv({}).name).toBe("console");
    expect(notifierFromEnv({ NOTIFIER: "webhook", NOTIFY_WEBHOOK_URL: "http://127.0.0.1:9/x" })).toBeInstanceOf(WebhookNotifier);
    expect(() => notifierFromEnv({ NOTIFIER: "webhook" })).toThrow(/NOTIFY_WEBHOOK_URL/);
    expect(() => notifierFromEnv({ NOTIFIER: "outbox" })).toThrow(/DATABASE_URL/);
    expect(() => notifierFromEnv({ NOTIFIER: "pager" })).toThrow(/Unknown NOTIFIER/);
  });

  it("FanoutNotifier succeeds when one target delivers and reports the failed one; fails when all fail", async () => {
    const ok = new MemoryNotifier({ name: "ok" });
    const bad = new MemoryNotifier({ name: "bad", failFirst: 10 });
    const r = await new FanoutNotifier([ok, bad]).notify(msg());
    expect(r.detail).toMatch(/partial: bad/);
    expect(ok.sent).toHaveLength(1);
    await expect(new FanoutNotifier([bad]).notify(msg())).rejects.toThrow(/every notifier failed/);
  });
});

// ---------- Postgres outbox ----------

const PG = await pgAvailable();
if (PG) {
  describe("OutboxNotifier contract: PgOutboxWriter (Postgres, drained by PgOutbox)", () => {
    let db: TestDb;
    const TAG = `NTF-${Math.random().toString(36).slice(2, 8)}`;
    beforeAll(async () => {
      db = await openTestDb();
    });
    afterAll(async () => {
      await db?.close();
    });

    it("a notification written in a rolled-back transaction is never stored; a committed one is stored once", async () => {
      const sql = db.sql;
      await sql
        .begin(async (tx) => {
          await new OutboxNotifier(new PgOutboxWriter(tx)).notify(msg({ entityId: `${TAG}-rb`, dedupeKey: `notify:${TAG}-rb` }));
          throw new Error("state change failed");
        })
        .catch(() => {});
      expect((await sql`SELECT count(*)::int AS n FROM outbox WHERE dedupe_key = ${`notify:${TAG}-rb`}`)[0].n).toBe(0);

      const n = new OutboxNotifier(new PgOutboxWriter(sql));
      const first = await n.notify(msg({ entityId: `${TAG}-ok`, dedupeKey: `notify:${TAG}-ok` }));
      const second = await n.notify(msg({ entityId: `${TAG}-ok`, dedupeKey: `notify:${TAG}-ok` }));
      expect(first).toMatchObject({ queued: true, duplicate: false });
      expect(second).toMatchObject({ queued: true, duplicate: true });
      expect((await sql`SELECT count(*)::int AS n FROM outbox WHERE dedupe_key = ${`notify:${TAG}-ok`}`)[0].n).toBe(1);
    });

    it("the worker drain relays the stored message to the downstream notifier exactly once", async () => {
      const sql: Sql = db.sql;
      const down = new MemoryNotifier();
      const outbox = new PgOutbox(sql);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const dispatch = async (_tx: any, m: { id: number; aggregateId: string; payload: Record<string, unknown> }) => {
        if (!m.aggregateId.startsWith(TAG)) return; // other tests' rows are acknowledged untouched
        await relayOutboxNotification(m, down);
      };
      for (let i = 0; i < 50; i++) {
        const r = await outbox.drain("worker-notifier-test", 25, dispatch);
        if (r.dispatched + r.failed === 0) break;
      }
      for (let i = 0; i < 3; i++) await outbox.drain("worker-notifier-test-2", 25, dispatch);
      const mine = down.sent.filter((s) => s.entityId === `${TAG}-ok`);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ channel: "approvers", subject: "INC-001: approval requested", eventType: "approval_requested" });
      expect(mine[0].dedupeKey).toMatch(/^outbox:\d+$/);
    });
  });
} else {
  describe("OutboxNotifier contract: PgOutboxWriter (Postgres)", () => {
    it.skip(`skipped: ${PG_SKIP_REASON}`, () => {});
  });
}
