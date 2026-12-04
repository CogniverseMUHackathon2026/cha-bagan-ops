import { assertCleanParams } from "@/server/http";
import { closeIncident } from "@/server/incidents/commands";
import { getIncidentCtx } from "@/server/incidents/context";
import { respondJson } from "@/server/incidents/errors";

/** POST /api/incidents/{id}/closure { actor, recovery?, budget_consumed? } — 409 until a verified recovery is recorded */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return respondJson(req, async (body) => {
    assertCleanParams({ id });
    return Response.json(await closeIncident(await getIncidentCtx(), id, body));
  });
}
