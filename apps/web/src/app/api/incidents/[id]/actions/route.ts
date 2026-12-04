import { assertCleanParams } from "@/server/http";
import { executeAction } from "@/server/incidents/commands";
import { getIncidentCtx } from "@/server/incidents/context";
import { respondJson } from "@/server/incidents/errors";

/**
 * POST /api/incidents/{id}/actions { action_id, idempotency_key, actor, plan_id?, action?, target?, dry_run? }
 * 201 first execution · 200 replay of the same key (original outcome, side effect applied once) · 409 refusals.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return respondJson(req, async (body) => {
    assertCleanParams({ id });
    const r = await executeAction(await getIncidentCtx(), id, body);
    return Response.json(r.body, { status: r.status });
  });
}
