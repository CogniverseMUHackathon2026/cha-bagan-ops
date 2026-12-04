import { readJson } from "@/server/http";
import { closeIncident } from "@/server/incidents/commands";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";

/** POST /api/incidents/{id}/closure { actor, recovery?, budget_consumed? } — 409 until a verified recovery is recorded */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return respond(async () => {
    const { id } = await params;
    const body = await readJson(req);
    if (body instanceof Response) return body;
    return Response.json(await closeIncident(await getIncidentCtx(), id, body));
  });
}
