import { assertCleanParams } from "@/server/http";
import { decideApproval } from "@/server/incidents/commands";
import { getIncidentCtx } from "@/server/incidents/context";
import { respondJson } from "@/server/incidents/errors";

/**
 * POST /api/incidents/{id}/approvals { decision: request|approve|reject|escalate, action_id?, plan_id?, actor, role?, reason }
 * Binds the exact args digest; the core approval guard checks the approver role (from the directory, never the claim).
 * approve / reject / escalate are human checkpoints and need a non-empty reason ("note" is accepted as an alias).
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return respondJson(req, async (body) => {
    assertCleanParams({ id });
    return Response.json(await decideApproval(await getIncidentCtx(), id, body));
  });
}
