import { connection } from "next/server";
import { assertCleanParams } from "@/server/http";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond, respondJson } from "@/server/incidents/errors";
import { disableConnection, getConnection, patchConnection } from "@/server/gitops/connections";

type P = { params: Promise<{ id: string }> };

/** GET /api/gitops/connections/{id} */
export async function GET(_req: Request, { params }: P) {
  await connection();
  const { id } = await params;
  return respond(async () => {
    assertCleanParams({ id });
    return getConnection(await getIncidentCtx(), id);
  });
}

/**
 * PATCH /api/gitops/connections/{id} { enabled?, target_branch?, managed_paths?, merge_mode?, required_checks?,
 * ci_timeout_s?, sync_timeout_s?, controller?, auth?, allow_platform_merge?, expected_version, actor, reason }
 * Re-validates; 409 VERSION_CONFLICT on a stale expected_version; audited.
 */
export async function PATCH(req: Request, { params }: P) {
  const { id } = await params;
  return respondJson(req, async (body) => {
    assertCleanParams({ id });
    return patchConnection(await getIncidentCtx(), id, body);
  });
}

/** DELETE /api/gitops/connections/{id} { actor, reason } — soft disable; 409 while a remediation still uses it. */
export async function DELETE(req: Request, { params }: P) {
  const { id } = await params;
  return respondJson(req, async (body) => {
    assertCleanParams({ id });
    return disableConnection(await getIncidentCtx(), id, body);
  });
}
