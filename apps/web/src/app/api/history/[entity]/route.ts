import { connection, type NextRequest } from "next/server";
import { apiError, assertCleanParams, intParam } from "@/server/http";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";
import { entityHistory } from "../entity";

/**
 * GET /api/history/{entity_id}?incident=&limit= — the decision history of an incident (INC-…), a plan (PLAN-…), an
 * action (ACT-…; action ids are per incident, so ?incident=INC-… scopes them), a run (RUN-…) or a platform config
 * entity (platform-settings, platform-config). Newest first. An unknown entity is a 404.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ entity: string }> }) {
  await connection();
  return respond(async () => {
    const { entity } = await params;
    assertCleanParams({ entity });
    const q = req.nextUrl.searchParams;
    assertCleanParams(q, "query parameter");
    const limit = intParam(q.get("limit"), 200, 1, 1000);
    if (limit === null) return apiError(422, "INVALID_LIMIT", "limit is invalid", "limit must be a whole number 1..1000");
    return Response.json(await entityHistory(await getIncidentCtx(), entity, { limit, incident: q.get("incident") ?? undefined }));
  });
}
