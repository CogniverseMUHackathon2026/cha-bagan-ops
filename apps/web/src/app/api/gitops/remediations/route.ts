import { connection } from "next/server";
import { assertCleanParams } from "@/server/http";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";
import { listRemediations } from "@/server/gitops/remediations";

/** GET /api/gitops/remediations?incident=&state=&limit= — remediation PRs, newest first. */
export async function GET(req: Request) {
  await connection();
  return respond(async () => {
    const q = new URL(req.url).searchParams;
    assertCleanParams(q, "query parameter");
    return listRemediations(await getIncidentCtx(), q);
  });
}
