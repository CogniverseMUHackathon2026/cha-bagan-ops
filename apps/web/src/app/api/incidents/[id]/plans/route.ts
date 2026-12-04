import { connection } from "next/server";
import { readJson } from "@/server/http";
import { createPlan } from "@/server/incidents/commands";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";
import { gateView, loadIncident } from "@/server/incidents/service";

/** GET /api/incidents/{id}/plans — every plan version, the current one with its per-action safety-gate trace. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  await connection();
  return respond(async () => {
    const { id } = await params;
    const l = await loadIncident(await getIncidentCtx(), id);
    return Response.json({
      incidentId: id,
      currentPlanId: l.plan?.id ?? null,
      autonomy: l.settings.autonomy,
      effectiveAutonomy: l.settings.effectiveAutonomy,
      plans: l.plans.map((p) => ({ ...p, current: p.id === l.plan?.id, gates: p.id === l.plan?.id ? p.actions.map((a) => gateView(l, a)) : undefined })),
    });
  });
}

/** POST /api/incidents/{id}/plans { actor?, edits?: [{action_id, args}], reason? } — a ladder plan (edits recorded as corrections). */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return respond(async () => {
    const { id } = await params;
    const body = await readJson(req);
    if (body instanceof Response) return body;
    return Response.json(await createPlan(await getIncidentCtx(), id, body), { status: 201 });
  });
}
