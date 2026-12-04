import { readJson } from "@/server/http";
import { recordVerification } from "@/server/incidents/commands";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";

/** POST /api/incidents/{id}/verification { actor?, snapshots?: [{at_ms, error_rate, total}], hold_ms? } — cause removed vs symptom resolved */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return respond(async () => {
    const { id } = await params;
    const body = await readJson(req);
    if (body instanceof Response) return body;
    return Response.json(await recordVerification(await getIncidentCtx(), id, body));
  });
}
