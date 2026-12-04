import { assertCleanParams, assertKnownFields } from "@/server/http";
import { runAgentForIncident } from "@/server/incidents/agent";
import { getIncidentCtx } from "@/server/incidents/context";
import { respondJson } from "@/server/incidents/errors";

/** POST /api/incidents/{id}/agent/run { actor? } — run the bounded agent; it proposes, it never changes incident state. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return respondJson(req, async (body) => {
    assertCleanParams({ id });
    assertKnownFields(body, ["actor", "role", "actor_kind"]);
    return Response.json(await runAgentForIncident(await getIncidentCtx(), id, body));
  });
}
