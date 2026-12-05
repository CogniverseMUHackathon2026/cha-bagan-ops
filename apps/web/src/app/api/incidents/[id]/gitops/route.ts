import { connection } from "next/server";
import { assertCleanParams } from "@/server/http";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";
import { incidentRemediations } from "@/server/gitops/remediations";

/** GET /api/incidents/{id}/gitops — the incident's GitOps remediation PRs with their transition timelines. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  await connection();
  const { id } = await params;
  return respond(async () => {
    assertCleanParams({ id });
    return incidentRemediations(await getIncidentCtx(), id);
  });
}
