import { connection, type NextRequest } from "next/server";
import { apiError, assertCleanParams, intParam } from "@/server/http";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";
import { entityHistory } from "./entity";

/** GET /api/history?entity=&incident=&limit= — the audit trail; with entity, the same answer as GET /api/history/{entity} (unknown → 404). */
export async function GET(req: NextRequest) {
  await connection();
  return respond(async () => {
    const q = req.nextUrl.searchParams;
    assertCleanParams(q, "query parameter");
    const limit = intParam(q.get("limit"), 200, 1, 1000);
    if (limit === null) return apiError(422, "INVALID_LIMIT", "limit is invalid", "limit must be a whole number 1..1000");
    const entity = q.get("entity")?.trim() || undefined;
    const ctx = await getIncidentCtx();
    if (entity) return Response.json(await entityHistory(ctx, entity, { limit, incident: q.get("incident") ?? undefined }));
    const events = await ctx.audit.list({ limit });
    return Response.json({ entity: null, count: events.length, events });
  });
}
