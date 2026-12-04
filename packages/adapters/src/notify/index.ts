// Notifier adapters behind the core's Notifier / Notification port, chosen by configuration (NOTIFIER):
//   console (default) · webhook (NOTIFY_WEBHOOK_URL) · outbox (Postgres, the worker relays) · memory.
import type { Notification, Notifier } from "@ops/core";
import type { Sql } from "../db/client";
import { ConsoleNotifier, MemoryNotifier } from "./console";
import { OutboxNotifier, PgOutboxWriter } from "./outbox";
import { WebhookNotifier } from "./webhook";

export * from "./console";
export * from "./webhook";
export * from "./outbox";
export * from "./subscriber";

export type NotifierKind = "console" | "webhook" | "outbox" | "memory";

/** Swap the notifier by configuration only (Section 19 "Swap live"). Unknown or incomplete settings fail loudly. */
export function notifierFromEnv(env: Record<string, string | undefined>, deps: { sql?: Sql } = {}): Notifier {
  const kind = (env.NOTIFIER ?? "console").toLowerCase() as NotifierKind;
  switch (kind) {
    case "console":
      return new ConsoleNotifier();
    case "memory":
      return new MemoryNotifier();
    case "webhook": {
      const url = env.NOTIFY_WEBHOOK_URL;
      if (!url) throw new Error("NOTIFIER=webhook needs NOTIFY_WEBHOOK_URL");
      return new WebhookNotifier({ url, secret: env.NOTIFY_WEBHOOK_SECRET, timeoutMs: Number(env.NOTIFY_WEBHOOK_TIMEOUT_MS) || undefined });
    }
    case "outbox":
      if (!deps.sql) throw new Error("NOTIFIER=outbox needs a database connection (DATABASE_URL)");
      return new OutboxNotifier(new PgOutboxWriter(deps.sql));
    default:
      throw new Error(`Unknown NOTIFIER "${String(env.NOTIFIER)}" (use console, webhook, outbox or memory)`);
  }
}

/** Any Notifier through the spec's minimal Notification port (the receipt is dropped; failures still throw). */
export function asNotification(notifier: Notifier): Notification {
  return {
    async notify(n) {
      await notifier.notify(n);
    },
  };
}
