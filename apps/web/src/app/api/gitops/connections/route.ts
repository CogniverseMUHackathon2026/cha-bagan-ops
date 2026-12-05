import { connection } from "next/server";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond, respondJson } from "@/server/incidents/errors";
import { createConnection, listConnections } from "@/server/gitops/connections";

/** GET /api/gitops/connections — every connection; auth shows only its kind and the env var NAME, never a secret. */
export async function GET() {
  await connection();
  return respond(async () => listConnections(await getIncidentCtx()));
}

/**
 * POST /api/gitops/connections { provider, repository_id, locator, target_branch, managed_paths[], controller, auth,
 * merge_mode?, required_checks?, ci_timeout_s?, sync_timeout_s?, enabled?, allow_platform_merge?, actor, reason }
 * 201 {connection} · 422 {validation} when the repository does not validate · 403 unless a human platform-engineer or
 * engineering-manager · 422 SECRET_IN_BODY for any token-shaped value.
 */
export async function POST(req: Request) {
  return respondJson(req, async (body) => createConnection(await getIncidentCtx(), body));
}
