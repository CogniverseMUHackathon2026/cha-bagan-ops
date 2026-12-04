// Webhook Notifier: POSTs a JSON message to an HTTP receiver (Slack/Teams/PagerDuty-style incoming webhook, or
// any HTTP endpoint). Every call goes through the shared resilience module (Section 19 "Circuit Breaker, Bulkhead,
// Retry Budget"): timeout, bounded retries spent from a retry budget, a breaker that opens after consecutive
// failures and fails fast while open, and a bulkhead so a slow receiver never blocks other adapters.
// The dedupe key travels as `Idempotency-Key`, so a retried POST is recognisable by the receiver.

import { createHmac } from "node:crypto";
import type { Clock, NotificationMessage, NotificationReceipt, Notifier } from "@ops/core";
import { HttpCallError, ResilientHttp, type ResilientHttpOptions } from "../resilience";

export interface WebhookNotifierOptions extends ResilientHttpOptions {
  url: string;
  name?: string;
  /** Optional shared secret: adds `X-Signature: sha256=<hex HMAC of the body>`. */
  secret?: string;
  headers?: Record<string, string>;
  clock?: Clock;
}

export class NotificationDeliveryError extends Error {
  constructor(
    message: string,
    readonly kind: HttpCallError["kind"] | "unknown",
    readonly status: number | null,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export class WebhookNotifier implements Notifier {
  readonly name: string;
  readonly http: ResilientHttp;

  constructor(private readonly opts: WebhookNotifierOptions) {
    this.name = opts.name ?? "webhook";
    // Notifications are best-effort but must not hammer a receiver: 2 retries per call, 3 failures open the breaker.
    this.http = new ResilientHttp(this.name, { retriesPerCall: 2, failureThreshold: 3, cooldownMs: 30_000, timeoutMs: 5_000, maxConcurrent: 2, ...opts });
  }

  /** The body sent to the receiver (stable field names; `text` is what chat webhooks display). */
  static body(m: NotificationMessage) {
    return {
      channel: m.channel,
      subject: m.subject,
      text: `${m.subject}${m.body ? `\n${m.body}` : ""}`,
      body: m.body,
      entityId: m.entityId,
      ...(m.eventType ? { eventType: m.eventType } : {}),
      ...(m.severity ? { severity: m.severity } : {}),
      ...(m.dedupeKey ? { dedupeKey: m.dedupeKey } : {}),
      ...(m.atMs !== undefined ? { at: new Date(m.atMs).toISOString() } : {}),
    };
  }

  async notify(m: NotificationMessage): Promise<NotificationReceipt> {
    const payload = JSON.stringify(WebhookNotifier.body(m));
    const headers: Record<string, string> = { "content-type": "application/json", ...(this.opts.headers ?? {}) };
    if (m.dedupeKey) headers["idempotency-key"] = m.dedupeKey;
    if (this.opts.secret) headers["x-signature"] = `sha256=${createHmac("sha256", this.opts.secret).update(payload).digest("hex")}`;
    try {
      const res = await this.http.request(this.opts.url, { method: "POST", headers, body: payload });
      await res.text().catch(() => "");
      return { notifier: this.name, delivered: true, dedupeKey: m.dedupeKey, detail: `HTTP ${res.status}` };
    } catch (e) {
      if (e instanceof HttpCallError) throw new NotificationDeliveryError(e.message, e.kind, e.status, e.retryable || e.kind === "circuit_open");
      throw new NotificationDeliveryError(e instanceof Error ? e.message : String(e), "unknown", null, true);
    }
  }

  snapshot() {
    return this.http.snapshot();
  }
}
