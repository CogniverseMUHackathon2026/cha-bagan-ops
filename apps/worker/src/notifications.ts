// Notification delivery for the outbox worker (Section 19 "Transactional Outbox"). A claimed `notification` message
// is recorded in `notifications` (UNIQUE outbox_id) and relayed to the configured Notifier (NOTIFIER: console by
// default, webhook with NOTIFY_WEBHOOK_URL) with relayOutboxNotification, inside the claim's savepoint. If the
// notifier throws, the savepoint rolls the row back and PgOutbox.drain keeps the message, records the error and backs
// off (5 s, 10 s, 20 s, 40 s, then parks): a message is never lost and is recorded once. The receiver sees the same
// `outbox:<id>` dedupe key (Idempotency-Key for webhooks) on every attempt, so a retry after a lost response is
// recognisable as a duplicate.

import { notifierFromEnv, relayOutboxNotification } from "@ops/adapters/src/notify";
import type { ClaimedMessage } from "@ops/adapters/src/db/incidentStore";
import type { NotificationReceipt, Notifier } from "@ops/core";

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * The worker's downstream notifier, chosen by NOTIFIER like everywhere else. `outbox` is refused here: the worker is
 * the outbox's relay, so relaying into the outbox again would re-enqueue every message forever.
 */
export function workerNotifier(env: Record<string, string | undefined> = process.env): Notifier {
  if ((env.NOTIFIER ?? "").toLowerCase() === "outbox") {
    throw new Error("NOTIFIER=outbox is where the API writes; the worker relays the outbox, so give it console or webhook");
  }
  return notifierFromEnv(env);
}

/**
 * Records and relays one claimed notification. Returns the notifier's receipt, or null when this outbox message was
 * already recorded (a re-claimed message whose earlier delivery committed): nothing is sent twice. Throws when the
 * notifier fails, so the caller's savepoint rolls the row back and the outbox retries with backoff.
 */
export async function deliverNotification(tx: any, m: ClaimedMessage, notifier: Notifier): Promise<NotificationReceipt | null> {
  const p = m.payload;
  const rows = await tx`
    INSERT INTO notifications (outbox_id, channel, subject, body, entity_id)
    VALUES (${m.id}, ${String(p.channel ?? "incident")}, ${String(p.subject ?? p.eventType ?? "event")}, ${String(p.body ?? "")}, ${m.aggregateId})
    ON CONFLICT (outbox_id) DO NOTHING RETURNING id`;
  if (!rows.length) return null;
  return relayOutboxNotification(m, notifier);
}
