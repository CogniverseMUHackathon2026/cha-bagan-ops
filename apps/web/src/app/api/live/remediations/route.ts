import { connection } from "next/server";
import { assertCleanParams, handle } from "@/server/http";
import { getIncidentCtx } from "@/server/incidents/context";
import { liveAuthorised, liveUnauthorised } from "@/server/liveAuth";
import { listLiveRemediations } from "@/server/liveRemediations";

/**
 * GET /api/live/remediations?feed=LIVE&status=pending&incident=INC-… — remediation orders the live system applies to
 * the real system (demo-mesh polls the pending ones). Oldest first.
 */
export async function GET(req: Request) {
  await connection();
  return handle(async () => {
    if (!liveAuthorised(req)) return liveUnauthorised();
    const q = new URL(req.url).searchParams;
    assertCleanParams(q, "query parameter");
    return listLiveRemediations(await getIncidentCtx(), q);
  });
}
