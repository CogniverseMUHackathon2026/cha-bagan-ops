// In-app notifications: the rows the worker records when it relays an outbox notification (notifications, one per
// outbox message, UNIQUE outbox_id), joined with the incident event that raised it and the incident's current state,
// plus each person's read marks (notification_reads, one per person and notification).

import type { Sql } from "./client";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface InAppNotification {
  id: number;
  channel: string;
  subject: string;
  body: string;
  incidentId: string;
  eventType: string | null;
  scenarioId: string | null;
  incidentStatus: string | null;
  severity: string | null;
  /** From incident_detected: "worker" (background detection) or "request". */
  detectedBy: string | null;
  /** From incident_detected: "fixture" (a replay) or "live". */
  telemetryMode: string | null;
  createdAt: string;
  read: boolean;
}

export class PgNotificationStore {
  constructor(private readonly sql: Sql) {}

  /** Newest first, as seen by `userId` (read flags are per person). */
  async list(userId: string, limit = 20): Promise<InAppNotification[]> {
    const rows = await this.sql`
      SELECT n.id, n.channel, n.subject, n.body, n.entity_id, n.created_at,
             o.payload->>'eventType' AS event_type,
             i.scenario_id, i.status, i.severity,
             d.payload->>'detectedBy' AS detected_by,
             d.payload->>'telemetryMode' AS telemetry_mode,
             (r.user_id IS NOT NULL) AS read
      FROM notifications n
      JOIN outbox o ON o.id = n.outbox_id
      LEFT JOIN incidents i ON i.id = n.entity_id
      LEFT JOIN LATERAL (
        SELECT payload FROM incident_events e WHERE e.incident_id = n.entity_id AND e.event_type = 'incident_detected' LIMIT 1
      ) d ON true
      LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.user_id = ${userId}
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT ${Math.max(1, Math.min(100, limit))}`;
    return rows.map((r: any) => ({
      id: Number(r.id),
      channel: r.channel,
      subject: r.subject,
      body: r.body,
      incidentId: r.entity_id,
      eventType: r.event_type ?? null,
      scenarioId: r.scenario_id ?? null,
      incidentStatus: r.status ?? null,
      severity: r.severity ?? null,
      detectedBy: r.detected_by ?? null,
      telemetryMode: r.telemetry_mode ?? null,
      createdAt: new Date(r.created_at).toISOString(),
      read: Boolean(r.read),
    }));
  }

  async unreadCount(userId: string): Promise<number> {
    const [r] = await this.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM notifications n
      WHERE NOT EXISTS (SELECT 1 FROM notification_reads r WHERE r.notification_id = n.id AND r.user_id = ${userId})`;
    return r?.n ?? 0;
  }

  /** Marks the given notifications (or all of them) read for `userId`; idempotent. Returns how many were newly marked. */
  async markRead(userId: string, ids: number[] | "all"): Promise<number> {
    const rows =
      ids === "all"
        ? await this.sql`
            INSERT INTO notification_reads (user_id, notification_id)
            SELECT ${userId}, n.id FROM notifications n
            ON CONFLICT DO NOTHING RETURNING notification_id`
        : ids.length
          ? await this.sql`
              INSERT INTO notification_reads (user_id, notification_id)
              SELECT ${userId}, n.id FROM notifications n WHERE n.id = ANY(${ids}::bigint[])
              ON CONFLICT DO NOTHING RETURNING notification_id`
          : [];
    return rows.length;
  }
}
