import { getIncidentCtx } from "@/server/incidents/context";
import { respondJson } from "@/server/incidents/errors";
import { validateConnectionRequest } from "@/server/gitops/connections";

/**
 * POST /api/gitops/connections/validate — validate a repository before connecting it (nothing is persisted), or
 * { connection_id } to re-validate a saved connection (its stored validation is updated).
 * Body: { provider, locator, repository_id, target_branch, managed_paths[], controller, auth, probe_write? }
 * 200 { validation: ConnectionValidation } (ok or not) · 422 on malformed input or a token-shaped value.
 */
export async function POST(req: Request) {
  return respondJson(req, async (body) => validateConnectionRequest(await getIncidentCtx(), body));
}
