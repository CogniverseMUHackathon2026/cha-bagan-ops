// Remediation orders for live feeds (demo-mesh/runtime/PROTOCOL.md, "Real remediation"). The platform records an
// order when an approved fix runs on a live incident; the live system pulls pending orders, applies them to the real
// system and reports back exactly once. Plain Postgres adapter: no core port, the core never sees these rows.

import type { Sql } from "./client";

/* eslint-disable @typescript-eslint/no-explicit-any */

export type LiveRemediationStatus = "pending" | "applied" | "failed";

export interface LiveRemediation {
  id: string;
  feed: string;
  status: LiveRemediationStatus;
  incidentId: string;
  runId: string;
  actionId: string;
  idempotencyKey: string;
  channel: string;
  level: string;
  revisionId: string | null;
  objectKind: string;
  objectName: string;
  field: string;
  fromValue: string;
  toValue: string;
  approvedBy: string | null;
  actor: string;
  detail: string;
  revertRevisionId: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export type NewLiveRemediation = Omit<LiveRemediation, "id" | "status" | "detail" | "revertRevisionId" | "createdAt" | "finishedAt">;

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

function toRemediation(r: any): LiveRemediation {
  return {
    id: r.id,
    feed: r.feed,
    status: r.status,
    incidentId: r.incident_id,
    runId: r.run_id,
    actionId: r.action_id,
    idempotencyKey: r.idempotency_key,
    channel: r.channel,
    level: r.level,
    revisionId: r.revision_id ?? null,
    objectKind: r.object_kind,
    objectName: r.object_name,
    field: r.field,
    fromValue: r.from_value,
    toValue: r.to_value,
    approvedBy: r.approved_by ?? null,
    actor: r.actor,
    detail: r.detail ?? "",
    revertRevisionId: r.revert_revision_id ?? null,
    createdAt: iso(r.created_at)!,
    finishedAt: iso(r.finished_at),
  };
}

export type ReportResult =
  | { kind: "updated"; remediation: LiveRemediation }
  | { kind: "unchanged"; remediation: LiveRemediation }
  | { kind: "conflict"; remediation: LiveRemediation }
  | { kind: "not_found" };

export class PgLiveRemediationStore {
  constructor(private sql: Sql) {}

  /** One order per execution: a replayed idempotency key returns the order already recorded. */
  async create(o: NewLiveRemediation): Promise<LiveRemediation> {
    const inserted = await this.sql`
      INSERT INTO live_remediations (feed, incident_id, run_id, action_id, idempotency_key, channel, level, revision_id,
                                     object_kind, object_name, field, from_value, to_value, approved_by, actor)
      VALUES (${o.feed}, ${o.incidentId}, ${o.runId}, ${o.actionId}, ${o.idempotencyKey}, ${o.channel}, ${o.level},
              ${o.revisionId}, ${o.objectKind}, ${o.objectName}, ${o.field}, ${o.fromValue}, ${o.toValue},
              ${o.approvedBy}, ${o.actor})
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING *`;
    if (inserted.length === 1) return toRemediation(inserted[0]);
    const [existing] = await this.sql`SELECT * FROM live_remediations WHERE idempotency_key = ${o.idempotencyKey}`;
    return toRemediation(existing);
  }

  async get(id: string): Promise<LiveRemediation | null> {
    const [r] = await this.sql`SELECT * FROM live_remediations WHERE id = ${id}`;
    return r ? toRemediation(r) : null;
  }

  async byIdempotencyKey(key: string): Promise<LiveRemediation | null> {
    const [r] = await this.sql`SELECT * FROM live_remediations WHERE idempotency_key = ${key}`;
    return r ? toRemediation(r) : null;
  }

  async list(f: { feed?: string; status?: LiveRemediationStatus; incidentId?: string; limit?: number } = {}): Promise<LiveRemediation[]> {
    const rows = await this.sql`
      SELECT * FROM live_remediations WHERE true
      ${f.feed ? this.sql`AND feed = ${f.feed}` : this.sql``}
      ${f.status ? this.sql`AND status = ${f.status}` : this.sql``}
      ${f.incidentId ? this.sql`AND incident_id = ${f.incidentId}` : this.sql``}
      ORDER BY created_at, id LIMIT ${Math.min(Math.max(f.limit ?? 100, 1), 500)}`;
    return rows.map(toRemediation);
  }

  /**
   * The live system's report. A pending order moves to applied/failed once; the same report again changes nothing;
   * a different report for a finished order is a conflict.
   */
  async report(id: string, r: { status: "applied" | "failed"; detail: string; revertRevisionId: string | null }): Promise<ReportResult> {
    const updated = await this.sql`
      UPDATE live_remediations
      SET status = ${r.status}, detail = ${r.detail}, revert_revision_id = ${r.revertRevisionId}, finished_at = now()
      WHERE id = ${id} AND status = 'pending'
      RETURNING *`;
    if (updated.length === 1) return { kind: "updated", remediation: toRemediation(updated[0]) };
    const cur = await this.get(id);
    if (!cur) return { kind: "not_found" };
    const same = cur.status === r.status && cur.detail === r.detail && (cur.revertRevisionId ?? null) === (r.revertRevisionId ?? null);
    return { kind: same ? "unchanged" : "conflict", remediation: cur };
  }
}
