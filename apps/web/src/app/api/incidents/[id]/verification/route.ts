import { assertCleanParams } from "@/server/http";
import { recordVerification } from "@/server/incidents/commands";
import { getIncidentCtx } from "@/server/incidents/context";
import { respondJson } from "@/server/incidents/errors";

/** POST /api/incidents/{id}/verification { actor?, snapshots?: [{at_ms, error_rate, total}], hold_ms? } — cause removed vs symptom resolved */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return respondJson(req, async (body) => {
    assertCleanParams({ id });
    return Response.json(await recordVerification(await getIncidentCtx(), id, body));
  });
}
