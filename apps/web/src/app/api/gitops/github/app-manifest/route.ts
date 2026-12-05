import { connection } from "next/server";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";
import { appManifest } from "@/server/gitops/githubApp";

/**
 * GET /api/gitops/github/app-manifest?actor= — a GitHub App manifest with exactly the minimum permissions, and the URL
 * to create it on github.com (manifest flow). Needs GITOPS_GITHUB_ENABLED=1 and OPS_SECRET_KEY.
 */
export async function GET(req: Request) {
  await connection();
  return respond(async () => appManifest(await getIncidentCtx(), req));
}
