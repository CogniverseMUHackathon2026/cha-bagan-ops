import { connection } from "next/server";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";
import { appInstallations } from "@/server/gitops/githubApp";

/** GET /api/gitops/github/installations?credential= — the App's installations and repositories, so the user picks exactly one. */
export async function GET(req: Request) {
  await connection();
  return respond(async () => appInstallations(await getIncidentCtx(), req));
}
