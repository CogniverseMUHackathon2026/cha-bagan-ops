import { connection } from "next/server";
import { readJson } from "@/server/http";
import { patchIncident } from "@/server/incidents/commands";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";
import { incidentDetail, loadIncident } from "@/server/incidents/service";

/** GET /api/incidents/{id} — indicator, attribution, evidence, blast radius, plan with gate traces, history. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  await connection();
  return respond(async () => {
    const { id } = await params;
    const ctx = await getIncidentCtx();
    return Response.json(await incidentDetail(ctx, await loadIncident(ctx, id)));
  });
}

/** PATCH /api/incidents/{id} { severity, reason, actor } | { status: "NEEDS_REVIEW" | "ESCALATED" | "PLANNING" (resume) | "ATTRIBUTING" (reopen), reason, actor } */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return respond(async () => {
    const { id } = await params;
    const body = await readJson(req);
    if (body instanceof Response) return body;
    return Response.json(await patchIncident(await getIncidentCtx(), id, body));
  });
}
