import { readJson } from "@/server/http";
import { decideApproval } from "@/server/incidents/commands";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";

/** POST /api/incidents/{id}/approvals { decision: request|approve|reject|escalate, action_id?, plan_id?, actor, role?, reason? } — binds the exact args digest; the core approval guard checks the approver role */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return respond(async () => {
    const { id } = await params;
    const body = await readJson(req);
    if (body instanceof Response) return body;
    return Response.json(await decideApproval(await getIncidentCtx(), id, body));
  });
}
