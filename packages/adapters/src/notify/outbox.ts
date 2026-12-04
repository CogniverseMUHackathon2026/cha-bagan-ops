// Outbox-backed Notifier (Section 19 "Transactional Outbox: action dispatch and notifications"): notify() does not
// send anything; it stores the message in the outbox, in the caller's transaction when one is given, so it is
// committed with the state change or not at all. The worker drains the outbox (FOR UPDATE SKIP LOCKED) and relays
// each message to a downstream Notifier (console, webhook ...) with relayOutboxNotification(); a failure there rolls
// back and is retried with backoff, so a message is never lost and never delivered twice.

import { digestOf, type NotificationMessage, type NotificationReceipt, type Notifier } from "@ops/core";
import type postgres from "postgres";
import type { Sql } from "../db/client";

export interface OutboxEntry {
  topic: "notification";
  aggregateId: string;
  dedupeKey: string;
  payload: Record<string, unknown>;
}

/** Where outbox rows go: the Postgres `outbox` table, or memory in tests. */
export interface OutboxWriter {
  /** Inserts once per dedupe key; `inserted: false` means the key was already there (nothing new stored). */
  enqueue(entry: OutboxEntry): Promise<{ id: string; inserted: boolean }>;
}

/** The notification payload the worker reads (same fields db/incidentStore.ts writes for lifecycle events). */
export function outboxPayloadOf(m: NotificationMessage): Record<string, unknown> {
  return {
    channel: m.channel,
    subject: m.subject,
    body: m.body,
    ...(m.eventType ? { eventType: m.eventType } : {}),
    ...(m.severity ? { severity: m.severity } : {}),
    ...(m.atMs !== undefined ? { atMs: m.atMs } : {}),
  };
}

/** A content-derived dedupe key when the caller gave none (the same message is stored once). */
export function dedupeKeyOf(m: NotificationMessage): string {
  return m.dedupeKey ?? `notify:${m.entityId}:${digestOf({ c: m.channel, s: m.subject, b: m.body, e: m.eventType ?? null, t: m.atMs ?? null })}`;
}

export class OutboxNotifier implements Notifier {
  readonly name: string;
  constructor(
    private readonly writer: OutboxWriter,
    name = "outbox",
  ) {
    this.name = name;
  }

  async notify(m: NotificationMessage): Promise<NotificationReceipt> {
    const dedupeKey = dedupeKeyOf(m);
    const r = await this.writer.enqueue({ topic: "notification", aggregateId: m.entityId, dedupeKey, payload: outboxPayloadOf(m) });
    return {
      notifier: this.name,
      delivered: false,
      queued: true,
      duplicate: !r.inserted,
      dedupeKey,
      detail: r.inserted ? `stored as outbox #${r.id}; the worker delivers it` : `already in the outbox (#${r.id})`,
    };
  }
}

type SqlLike = Sql | postgres.TransactionSql;

/** Writes to the shared `outbox` table. Pass the transaction (`tx`) of the state change to commit both together. */
export class PgOutboxWriter implements OutboxWriter {
  constructor(private readonly sql: SqlLike) {}

  async enqueue(e: OutboxEntry): Promise<{ id: string; inserted: boolean }> {
    const sql = this.sql as Sql;
    const rows = await sql<{ id: string }[]>`
      INSERT INTO outbox (topic, aggregate_id, dedupe_key, payload)
      VALUES (${e.topic}, ${e.aggregateId}, ${e.dedupeKey}, ${sql.json(e.payload as postgres.JSONValue)})
      ON CONFLICT (dedupe_key) DO NOTHING
      RETURNING id`;
    if (rows.length) return { id: String(rows[0].id), inserted: true };
    const [existing] = await sql<{ id: string }[]>`SELECT id FROM outbox WHERE dedupe_key = ${e.dedupeKey}`;
    return { id: String(existing?.id ?? "?"), inserted: false };
  }
}

/** A message as the worker claims it from the outbox. */
export interface ClaimedNotification {
  id: number | string;
  aggregateId: string;
  payload: Record<string, unknown>;
}

/** Worker side: turn a claimed outbox row into a NotificationMessage and hand it to the downstream notifier. */
export function relayOutboxNotification(m: ClaimedNotification, downstream: Notifier): Promise<NotificationReceipt> {
  const p = m.payload;
  return downstream.notify({
    channel: String(p.channel ?? "incident"),
    subject: String(p.subject ?? p.eventType ?? "event"),
    body: String(p.body ?? ""),
    entityId: m.aggregateId,
    ...(p.eventType ? { eventType: String(p.eventType) } : {}),
    ...(p.severity ? { severity: String(p.severity) } : {}),
    ...(typeof p.atMs === "number" ? { atMs: p.atMs } : {}),
    // One delivery per outbox row: a re-claimed row (worker died after sending) carries the same key downstream.
    dedupeKey: `outbox:${m.id}`,
  });
}

interface MemoryRow extends OutboxEntry {
  id: string;
  attempts: number;
  dispatched: boolean;
  lastError?: string;
  availableAtMs: number;
}

/**
 * In-memory outbox with the worker semantics of PgOutbox (claim due rows, mark dispatched on success, back off
 * 5 s · 2^n on failure, park after 5 attempts). Used by tests and by the demo without Postgres.
 */
export class InMemoryOutbox implements OutboxWriter {
  readonly rows: MemoryRow[] = [];
  private seq = 0;
  constructor(private readonly now: () => number = () => Date.now()) {}

  async enqueue(e: OutboxEntry): Promise<{ id: string; inserted: boolean }> {
    const hit = this.rows.find((r) => r.dedupeKey === e.dedupeKey);
    if (hit) return { id: hit.id, inserted: false };
    const id = String(++this.seq);
    this.rows.push({ ...e, payload: structuredClone(e.payload), id, attempts: 0, dispatched: false, availableAtMs: this.now() });
    return { id, inserted: true };
  }

  async drain(downstream: Notifier, limit = 25): Promise<{ dispatched: number; failed: number }> {
    let dispatched = 0;
    let failed = 0;
    const due = this.rows.filter((r) => !r.dispatched && r.attempts < 5 && r.availableAtMs <= this.now()).slice(0, limit);
    for (const r of due) {
      try {
        await relayOutboxNotification({ id: r.id, aggregateId: r.aggregateId, payload: r.payload }, downstream);
        r.attempts++;
        r.dispatched = true;
        dispatched++;
      } catch (e) {
        r.attempts++;
        r.lastError = e instanceof Error ? e.message : String(e);
        r.availableAtMs = this.now() + 5_000 * 2 ** (r.attempts - 1);
        failed++;
      }
    }
    return { dispatched, failed };
  }

  pending(): MemoryRow[] {
    return this.rows.filter((r) => !r.dispatched);
  }
}
