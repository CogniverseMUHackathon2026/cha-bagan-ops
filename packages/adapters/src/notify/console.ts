// Notifier adapters with no external dependency: a structured-log notifier (one JSON line per message, the
// default in fixture mode) and an in-memory recorder (tests, demos, and the UI's "what would have been sent").

import type { NotificationMessage, NotificationReceipt, Notifier } from "@ops/core";

export type LogSink = (line: string) => void;

/** Writes one JSON line per notification. Never throws on delivery (a log line is the delivery). */
export class ConsoleNotifier implements Notifier {
  readonly name: string;
  private readonly sink: LogSink;
  private readonly service: string;
  private readonly seen = new Set<string>();

  constructor(opts: { name?: string; sink?: LogSink; service?: string } = {}) {
    this.name = opts.name ?? "console";
    this.sink = opts.sink ?? ((line) => console.log(line));
    this.service = opts.service ?? "cha-bagan-notifier";
  }

  async notify(m: NotificationMessage): Promise<NotificationReceipt> {
    if (m.dedupeKey && this.seen.has(m.dedupeKey)) return { notifier: this.name, delivered: true, duplicate: true, dedupeKey: m.dedupeKey, detail: "already logged" };
    if (m.dedupeKey) this.seen.add(m.dedupeKey);
    this.sink(
      JSON.stringify({
        ts: new Date(m.atMs ?? Date.now()).toISOString(),
        service: this.service,
        msg: "notification",
        channel: m.channel,
        entity: m.entityId,
        subject: m.subject,
        body: m.body,
        ...(m.eventType ? { eventType: m.eventType } : {}),
        ...(m.severity ? { severity: m.severity } : {}),
        ...(m.dedupeKey ? { dedupeKey: m.dedupeKey } : {}),
      }),
    );
    return { notifier: this.name, delivered: true, attempts: 1, dedupeKey: m.dedupeKey };
  }
}

/** Keeps every message (deduplicated by key). Optionally fails the first `failFirst` calls, for retry tests. */
export class MemoryNotifier implements Notifier {
  readonly name: string;
  readonly sent: NotificationMessage[] = [];
  private failuresLeft: number;
  calls = 0;

  constructor(opts: { name?: string; failFirst?: number } = {}) {
    this.name = opts.name ?? "memory";
    this.failuresLeft = opts.failFirst ?? 0;
  }

  async notify(m: NotificationMessage): Promise<NotificationReceipt> {
    this.calls++;
    if (this.failuresLeft > 0) {
      this.failuresLeft--;
      throw new Error(`${this.name}: receiver unavailable`);
    }
    if (m.dedupeKey && this.sent.some((s) => s.dedupeKey === m.dedupeKey)) return { notifier: this.name, delivered: true, duplicate: true, dedupeKey: m.dedupeKey };
    this.sent.push({ ...m });
    return { notifier: this.name, delivered: true, attempts: 1, dedupeKey: m.dedupeKey };
  }
}

/** Sends to every notifier; succeeds when at least one delivered, and reports which failed. */
export class FanoutNotifier implements Notifier {
  readonly name: string;
  constructor(
    private readonly targets: Notifier[],
    name = `fanout(${targets.map((t) => t.name).join(",")})`,
  ) {
    this.name = name;
  }

  async notify(m: NotificationMessage): Promise<NotificationReceipt> {
    const results = await Promise.allSettled(this.targets.map((t) => t.notify(m)));
    const failed = results.flatMap((r, i) => (r.status === "rejected" ? [`${this.targets[i].name}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`] : []));
    const ok = results.filter((r) => r.status === "fulfilled").length;
    if (ok === 0) throw new Error(`${this.name}: every notifier failed (${failed.join("; ")})`);
    return { notifier: this.name, delivered: true, dedupeKey: m.dedupeKey, detail: failed.length ? `partial: ${failed.join("; ")}` : `${ok} notifier(s)` };
  }
}
