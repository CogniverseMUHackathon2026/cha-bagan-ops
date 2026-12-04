import { readJson } from "@/server/http";
import { runAgentForIncident } from "@/server/incidents/agent";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";

/** POST /api/incidents/{id}/agent/run { actor? } — run the bounded agent; it proposes, it never changes incident state. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return respond(async () => {
    const { id } = await params;
    const body = await readJson(req);
    if (body instanceof Response) return body;
    return Response.json(await runAgentForIncident(await getIncidentCtx(), id, body));
  });
}
