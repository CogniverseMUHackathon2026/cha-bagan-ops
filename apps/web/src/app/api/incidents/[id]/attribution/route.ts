import { readJson } from "@/server/http";
import { decideAttribution } from "@/server/incidents/commands";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";

/** POST /api/incidents/{id}/attribution { decision: confirm|decline|request_review, actor, [object_kind, object_name, field, previous_value, current_value, change_event, ruled_out, evidence], reason } */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return respond(async () => {
    const { id } = await params;
    const body = await readJson(req);
    if (body instanceof Response) return body;
    return Response.json(await decideAttribution(await getIncidentCtx(), id, body));
  });
}
