import { connection } from "next/server";
import { assertCleanParams } from "@/server/http";
import { patchIncident } from "@/server/incidents/commands";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond, respondJson } from "@/server/incidents/errors";
import { incidentDetail, loadIncident } from "@/server/incidents/service";

/** GET /api/incidents/{id} — indicator, attribution, evidence, blast radius, plan with gate traces, history. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  await connection();
  return respond(async () => {
    const { id } = await params;
    assertCleanParams({ id });
    const ctx = await getIncidentCtx();
    return Response.json(await incidentDetail(ctx, await loadIncident(ctx, id)));
  });
}

/**
 * PATCH /api/incidents/{id} { severity, reason, actor } | { status: "NEEDS_REVIEW" | "ESCALATED" | "PLANNING" (resume) | "ATTRIBUTING" (reopen), reason, actor }
 * Concurrent PATCHes are serialised by the incident version: each is retried against the fresh state, and one that
 * still loses gets 409 CONCURRENT_UPDATE (never a 500).
 */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return respondJson(req, async (body) => {
    assertCleanParams({ id });
    return Response.json(await patchIncident(await getIncidentCtx(), id, body));
  });
}
