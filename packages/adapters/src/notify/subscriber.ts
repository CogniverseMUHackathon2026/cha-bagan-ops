// Observer / Domain Events (Section 19): the notifier subscribes to the incident event stream; no stage or command
// calls a notifier directly. notificationForEvent() is the routing table (which events notify whom, on which
// channel) and NotifyingSubscriber forwards appended events to any Notifier (console, webhook, outbox).
// The table mirrors the one db/incidentStore.ts uses when it writes outbox rows in the append transaction.

import type { IncidentEvent, NotificationMessage, NotificationReceipt, Notifier } from "@ops/core";

/** Which lifecycle events notify someone, and on which channel. */
export const NOTIFY_CHANNELS: Readonly<Record<string, string>> = {
  incident_detected: "oncall",
  cause_attributed: "incident",
  cause_declined: "oncall",
  severity_changed: "incident",
  approval_requested: "approvers",
  approval_decided: "incident",
  action_executed: "incident",
  action_refused: "incident",
  recovery_verified: "incident",
  verification_failed: "oncall",
  incident_escalated: "oncall",
  incident_resolved: "incident",
  incident_reopened: "oncall",
  transition_refused: "incident",
};

function bodyOf(e: IncidentEvent): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const p = e.payload as Record<string, any>;
  switch (e.type) {
    case "incident_detected":
      return String(p.summary ?? "");
    case "cause_attributed":
      return p.cause ? `${p.cause.objectKind}/${p.cause.objectName} ${p.cause.field}: ${p.cause.previousValue} → ${p.cause.currentValue} (${p.cause.changeEvent})` : "";
    case "approval_requested":
      return `Action ${p.actionId} needs a ${p.approverRole}: ${p.reason ?? ""}`;
    case "action_executed":
      return `Action ${p.actionId} applied: ${p.before ?? "?"} → ${p.after ?? "?"}`;
    case "action_refused":
      return `Action ${p.actionId ?? ""} refused: ${p.reason ?? p.detail ?? ""}`;
    default:
      return String(p.reason ?? p.summary ?? p.note ?? "");
  }
}

/** The notification for one event, or null when the event notifies nobody. Keyed by event id (sent once). */
export function notificationForEvent(e: IncidentEvent, channels: Readonly<Record<string, string>> = NOTIFY_CHANNELS): NotificationMessage | null {
  const channel = channels[e.type];
  if (!channel) return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const p = e.payload as Record<string, any>;
  return {
    channel,
    subject: `${e.entityId}: ${e.type.replace(/_/g, " ")}`,
    body: bodyOf(e),
    entityId: e.entityId,
    eventType: e.type,
    dedupeKey: `notify:${e.id}`,
    atMs: e.ts,
    ...(e.type === "severity_changed" && typeof p.to === "string" ? { severity: p.to } : {}),
  };
}

/**
 * Forwards events to a notifier. Delivery failures are collected (never thrown into the publisher): with an outbox
 * notifier a failure means the store is down, and the caller decides; with a direct notifier they are reported.
 */
export class NotifyingSubscriber {
  readonly receipts: NotificationReceipt[] = [];
  readonly failures: { eventId: string; error: string }[] = [];
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly notifier: Notifier,
    private readonly channels: Readonly<Record<string, string>> = NOTIFY_CHANNELS,
  ) {}

  /** Observer callback: queue the events' notifications in order. */
  readonly onEvents = (events: IncidentEvent[]): void => {
    for (const e of events) {
      const m = notificationForEvent(e, this.channels);
      if (!m) continue;
      this.chain = this.chain.then(
        () =>
          this.notifier.notify(m).then(
            (r) => void this.receipts.push(r),
            (err) => void this.failures.push({ eventId: e.id, error: err instanceof Error ? err.message : String(err) }),
          ),
      );
    }
  };

  /** Resolves once every queued notification has been attempted. */
  idle(): Promise<void> {
    return this.chain;
  }
}
