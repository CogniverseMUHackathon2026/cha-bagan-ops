import { handle, readJson } from "@/server/http";
import { getIncidentCtx } from "@/server/incidents/context";
import { liveAuthorised, liveUnauthorised } from "@/server/liveAuth";
import { ingestControllerReport } from "@/server/gitops/controllers";
import { recordSelfHealRevert } from "@/server/telemetry";

/**
 * POST /api/gitops/controllers/status — a GitOps controller's status after a reconcile (or a heartbeat), with an optional
 * sync report (design §7). Same Bearer auth as the live feed (LIVE_INGEST_TOKEN). 200 {accepted, duplicate,
 * matchedConnection}. Wakes remediations of that repository/branch that wait for the sync.
 */
export async function POST(req: Request) {
  return handle(async () => {
    if (!liveAuthorised(req)) return liveUnauthorised();
    const body = await readJson(req, 4_000_000);
    if (body instanceof Response) return body;
    return ingestControllerReport(await getIncidentCtx(), body, recordSelfHealRevert);
  });
}
