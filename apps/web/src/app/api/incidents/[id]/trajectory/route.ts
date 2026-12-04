import { connection, type NextRequest } from "next/server";
import { trajectoryOf } from "@/server/incidents/agent";
import { getIncidentCtx } from "@/server/incidents/context";
import { notFound, respond } from "@/server/incidents/errors";

/** GET /api/incidents/{id}/trajectory?run=AGR-… — agent runs rebuilt step by step from the event stream. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  await connection();
  return respond(async () => {
    const { id } = await params;
    const t = await trajectoryOf(await getIncidentCtx(), id, req.nextUrl.searchParams.get("run"));
    if (!t) throw notFound("INCIDENT_NOT_FOUND", `Incident "${id}" was not found`, "List incidents with GET /api/incidents");
    return Response.json(t);
  });
}
