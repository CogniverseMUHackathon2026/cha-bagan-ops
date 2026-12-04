import { assertCleanParams, handle, readJson } from "@/server/http";
import { getIncidentCtx } from "@/server/incidents/context";
import { liveAuthorised, liveUnauthorised } from "@/server/liveAuth";
import { reportLiveRemediation } from "@/server/liveRemediations";

/**
 * POST /api/live/remediations/{id} { status: "applied" | "failed", detail, revertRevisionId|null } — the live system's
 * report. 200 {remediation} when a pending order finishes, and again (no-op) for the same report; 409 for a different
 * report of a finished order; 404 for an unknown id.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return handle(async () => {
    if (!liveAuthorised(req)) return liveUnauthorised();
    assertCleanParams({ id });
    const body = await readJson(req);
    if (body instanceof Response) return body;
    return reportLiveRemediation(await getIncidentCtx(), id, body);
  });
}
