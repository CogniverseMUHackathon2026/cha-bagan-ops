// R14: the core's CorrectionStore port on Postgres. Corrections are recorded once per id (a repeat returns
// the stored one, like the in-memory reference) and listed oldest first, filtered in SQL by kind, incident,
// service, target object and failure mode.

import { CORRECTION_NEEDS_RATIONALE, type CorrectionFilter, type CorrectionStore, type OperatorCorrection } from "@ops/core";
import type { Sql } from "./client";

/* eslint-disable @typescript-eslint/no-explicit-any */

const clean = <T>(v: T): T => JSON.parse(JSON.stringify(v ?? null));

const targetOf = (c: OperatorCorrection) => (c.kind === "attribution_corrected" ? c.correctCause : c.kind === "candidate_rejected" ? c.rejected : undefined);

function toCorrection(r: any): OperatorCorrection {
  return { ...(r.body as OperatorCorrection), atMs: Number(r.at_ms) };
}

export class PgCorrectionStore implements CorrectionStore {
  constructor(private sql: Sql) {}

  async record(c: OperatorCorrection): Promise<OperatorCorrection> {
    if (!c.rationale?.trim()) throw new Error(CORRECTION_NEEDS_RATIONALE);
    const t = targetOf(c);
    const body = clean(c);
    const inserted = await this.sql`
      INSERT INTO operator_corrections (id, incident_id, kind, actor, at_ms, rationale, service, match_mode, match_upstream,
                                        target_kind, target_name, target_field, exclusion_rule, body)
      VALUES (${c.id}, ${c.incidentId}, ${c.kind}, ${this.sql.json(clean(c.actor) as any)}, ${c.atMs}, ${c.rationale},
              ${c.service ?? null}, ${c.match?.mode ?? null}, ${c.match?.upstream ?? null},
              ${t?.objectKind ?? null}, ${t?.objectName ?? null}, ${t?.field ?? null}, ${c.exclusion?.ruleId ?? null},
              ${this.sql.json(body as any)})
      ON CONFLICT (id) DO NOTHING
      RETURNING *`;
    if (inserted.length === 1) return toCorrection(inserted[0]);
    const [existing] = await this.sql`SELECT * FROM operator_corrections WHERE id = ${c.id}`;
    return toCorrection(existing);
  }

  async list(filter: CorrectionFilter = {}): Promise<OperatorCorrection[]> {
    const s = this.sql;
    const conds = [
      filter.kind ? s`kind = ${filter.kind}` : null,
      filter.incidentId ? s`incident_id = ${filter.incidentId}` : null,
      filter.service ? s`service = ${filter.service}` : null,
      filter.mode ? s`(match_mode IS NULL OR match_mode = ${filter.mode})` : null,
      filter.object ? s`target_name = ${filter.object.objectName}` : null,
      filter.object?.objectKind ? s`target_kind = ${filter.object.objectKind}` : null,
    ].filter((x): x is NonNullable<typeof x> => x !== null);
    const where = conds.length ? conds.reduce((acc, c, i) => (i === 0 ? s`WHERE ${c}` : s`${acc} AND ${c}`), s``) : s``;
    const rows = await s`SELECT * FROM operator_corrections ${where} ORDER BY at_ms, created_at, id`;
    return rows.map(toCorrection);
  }
}
