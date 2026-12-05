import { connection } from "next/server";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";
import { appCallback } from "@/server/gitops/githubApp";

/** GET /api/gitops/github/callback?code&state — exchanges the manifest code, stores the App key encrypted, redirects to Settings → GitOps. */
export async function GET(req: Request) {
  await connection();
  return respond(async () => appCallback(await getIncidentCtx(), req));
}
