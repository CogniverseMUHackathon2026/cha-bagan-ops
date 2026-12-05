import { connection } from "next/server";
import { assertCleanParams } from "@/server/http";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";
import { remediationDetail } from "@/server/gitops/remediations";

/** GET /api/gitops/remediations/{rid} — one remediation PR with its transition log. */
export async function GET(_req: Request, { params }: { params: Promise<{ rid: string }> }) {
  await connection();
  const { rid } = await params;
  return respond(async () => {
    assertCleanParams({ rid });
    return remediationDetail(await getIncidentCtx(), rid);
  });
}
