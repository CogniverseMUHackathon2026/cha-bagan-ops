// Decision history for one entity (Section 11: GET /history/{entity_id} — "an incident, plan or action").
// Shared by GET /api/history/{entity} and GET /api/history?entity=, so both answer the same way: the entity is
// resolved first and an unknown id is a 404, never an empty list that looks like "nothing happened".

import type { HistoryEvent } from "@ops/core";
import type { IncidentCtx } from "@/server/incidents/context";
import { notFound } from "@/server/incidents/errors";

/** Platform-level entities that exist even before their first change. */
const CONFIG_ENTITIES = ["platform-settings", "platform-config"];

/* eslint-disable @typescript-eslint/no-explicit-any */
const toEvent = (r: any): HistoryEvent => ({
  id: r.id,
  entityId: r.entity_id,
  eventType: r.event_type,
  actor: r.actor,
  tsMs: r.ts.getTime(),
  payload: r.payload ?? {},
});

export interface EntityHistory {
  entity: string;
  kind: "incident" | "plan" | "action" | "run" | "config" | "other";
  incidentId: string | null;
  count: number;
  events: HistoryEvent[];
  plan?: unknown;
  /** For an unscoped action id that appears on several incidents. */
  incidents?: string[];
}

export async function entityHistory(ctx: IncidentCtx, entity: string, opts: { limit: number; incident?: string }): Promise<EntityHistory> {
  const { limit } = opts;
  const out = (kind: EntityHistory["kind"], incidentId: string | null, events: HistoryEvent[], extra: Partial<EntityHistory> = {}): EntityHistory => ({
    entity,
    kind,
    incidentId,
    count: events.length,
    events,
    ...extra,
  });

  if (/^INC-\d+$/.test(entity)) {
    if (!(await ctx.incidents.get(entity))) throw notFound("INCIDENT_NOT_FOUND", `Incident "${entity}" was not found`, "List incidents with GET /api/incidents");
    return out("incident", entity, await ctx.audit.list({ entityId: entity, limit }));
  }

  if (/^PLAN-/.test(entity)) {
    const found = await ctx.incidents.plan(entity);
    if (!found) throw notFound("PLAN_NOT_FOUND", `Plan "${entity}" was not found`, "Plans are listed with GET /api/incidents/{id}/plans");
    const rows = await ctx.sql`
      SELECT * FROM history_events
      WHERE entity_id = ${found.incidentId} AND (payload->>'planId' = ${entity} OR payload->>'replaces' = ${entity} OR payload->>'currentPlanId' = ${entity})
      ORDER BY seq DESC LIMIT ${limit}`;
    return out("plan", found.incidentId, rows.map(toEvent), { plan: found.plan });
  }

  if (/^ACT-/.test(entity)) {
    // Action ids are numbered per incident (ACT-<plan version>-<n>): scope with ?incident= to get one incident's action.
    const scope = opts.incident;
    if (scope && !(await ctx.incidents.get(scope))) throw notFound("INCIDENT_NOT_FOUND", `Incident "${scope}" was not found`, "List incidents with GET /api/incidents");
    const rows = await ctx.sql`
      SELECT * FROM history_events
      WHERE entity_id LIKE 'INC-%' ${scope ? ctx.sql`AND entity_id = ${scope}` : ctx.sql``}
        AND (payload->>'actionId' = ${entity} OR payload->>'pendingActionId' = ${entity} OR payload->'actions' @> ${ctx.sql.json([{ id: entity }])})
      ORDER BY seq DESC LIMIT ${limit}`;
    if (!rows.length) {
      throw notFound("ACTION_NOT_FOUND", `Action "${entity}" was not found${scope ? ` on ${scope}` : ""}`, "Action ids come from an incident's plan (GET /api/incidents/{id}); add ?incident=INC-… to scope them");
    }
    const incidents = [...new Set(rows.map((r: any) => r.entity_id as string))];
    return out("action", incidents.length === 1 ? incidents[0] : null, rows.map(toEvent), incidents.length > 1 ? { incidents } : {});
  }

  if (/^RUN-/.test(entity)) {
    if (!(await ctx.scenarios.getRun(entity))) throw notFound("RUN_NOT_FOUND", `Run "${entity}" was not found`, "List runs with GET /api/scenarios");
    return out("run", null, await ctx.audit.list({ entityId: entity, limit }));
  }

  const events = await ctx.audit.list({ entityId: entity, limit });
  if (!events.length && !CONFIG_ENTITIES.includes(entity)) {
    throw notFound("ENTITY_NOT_FOUND", `No entity "${entity}" has a history`, `Use an incident (INC-…), plan (PLAN-…), action (ACT-…, with ?incident=), run (RUN-…) or ${CONFIG_ENTITIES.join(" / ")}`);
  }
  return out(CONFIG_ENTITIES.includes(entity) ? "config" : "other", null, events);
}
