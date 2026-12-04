import { connection, type NextRequest } from "next/server";
import { assertCleanParams } from "@/server/http";
import { trajectoryOf } from "@/server/incidents/agent";
import { getIncidentCtx } from "@/server/incidents/context";
import { notFound, respond } from "@/server/incidents/errors";

/** GET /api/incidents/{id}/trajectory?run=AGR-… — agent runs rebuilt step by step from the event stream. An unknown run is a 404. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  await connection();
  return respond(async () => {
    const { id } = await params;
    assertCleanParams({ id });
    assertCleanParams(req.nextUrl.searchParams, "query parameter");
    const run = req.nextUrl.searchParams.get("run");
    const ctx = await getIncidentCtx();
    const t = await trajectoryOf(ctx, id, run);
    if (!t) throw notFound("INCIDENT_NOT_FOUND", `Incident "${id}" was not found`, "List incidents with GET /api/incidents");
    if (run && t.runs.length === 0) {
      const known = (await trajectoryOf(ctx, id))?.runs.map((r) => r.agentRunId) ?? [];
      throw notFound("RUN_NOT_FOUND", `Agent run "${run}" was not found on ${id}`, `Agent runs on ${id}: ${known.join(", ") || "none (start one with POST /api/incidents/{id}/agent/run)"}`, { knownRuns: known });
    }
    return Response.json(t);
  });
}
