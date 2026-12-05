import { assertCleanParams } from "@/server/http";
import { getIncidentCtx } from "@/server/incidents/context";
import { respondJson } from "@/server/incidents/errors";
import { cancelRemediationRequest } from "@/server/gitops/remediations";

/**
 * POST /api/incidents/{id}/gitops/{rid}/cancel { actor, reason } — a human cancels: before the merge the PR is closed
 * and its branch deleted; after the merge a compensating PR is proposed (it needs its own approval). 409 while merging.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string; rid: string }> }) {
  const { id, rid } = await params;
  return respondJson(req, async (body) => {
    assertCleanParams({ id, rid });
    return cancelRemediationRequest(await getIncidentCtx(), id, rid, body);
  });
}
