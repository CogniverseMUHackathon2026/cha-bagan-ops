import { assertCleanParams } from "@/server/http";
import { getIncidentCtx } from "@/server/incidents/context";
import { respondJson } from "@/server/incidents/errors";
import { decideMerge } from "@/server/gitops/remediations";

/**
 * POST /api/incidents/{id}/gitops/{rid}/decision { decision: "approve" | "reject", head_sha, actor, reason }
 * The merge approval: a human with the action's approver role, bound to the PR head SHA and the diff digest.
 * 200 · 403 HUMAN_REQUIRED / ROLE_REQUIRED · 409 STALE_HEAD / DIFF_CHANGED / NOT_AWAITING / GUARD_REFUSED (kill switch).
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string; rid: string }> }) {
  const { id, rid } = await params;
  return respondJson(req, async (body) => {
    assertCleanParams({ id, rid });
    return decideMerge(await getIncidentCtx(), id, rid, body);
  });
}
