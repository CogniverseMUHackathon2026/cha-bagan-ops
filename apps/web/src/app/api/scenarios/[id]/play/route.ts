import { getCtx } from "@/server/context";
import { apiError, assertCleanParams, handle, readJson } from "@/server/http";
import { getIncidentCtx } from "@/server/incidents/context";
import { ensureIncidentForRun } from "@/server/incidents/service";
import { playScenario } from "@/server/scenarios";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const { id } = await params;
    assertCleanParams({ id });
    const body = await readJson(req);
    if (body instanceof Response) return body;
    if (body?.actor !== undefined && (typeof body.actor !== "string" || !body.actor.trim() || body.actor.length > 200)) {
      return apiError(422, "INVALID_FIELD", "actor must be a non-empty string", `Got ${JSON.stringify(body.actor)}`, { field: "actor" });
    }
    const actor = typeof body?.actor === "string" && body.actor.trim() ? body.actor.trim() : "sre-demo";

    const result = await playScenario(await getCtx(), id, actor);
    if (!result.ok && result.notReplayable) {
      return apiError(422, "NOT_REPLAYABLE", `Scenario "${result.notReplayable.id}" exists but cannot be replayed`, result.notReplayable.reason, { scenarioId: result.notReplayable.id });
    }
    if (!result.ok) {
      return apiError(
        404,
        "SCENARIO_NOT_FOUND",
        `Scenario "${id}" was not found`,
        result.fixturesAvailable
          ? `Known scenarios: ${result.known.join(", ")}`
          : "No fixtures are generated yet; run: pnpm fixtures",
      );
    }

    // Open (or reuse) the incident for the new run. The replay itself already succeeded, so a failure here is
    // reported as incident: null rather than failing the play; GET /api/incidents triages the run lazily later.
    let incident: { id: string; status: string } | null = null;
    try {
      const ensured = await ensureIncidentForRun(await getIncidentCtx(), result.run.id);
      incident = ensured.incident ? { id: ensured.incident.id, status: ensured.incident.status } : null;
    } catch (err) {
      console.error("[play] could not open the incident for", result.run.id, err);
    }

    return Response.json(
      { run: { ...result.run, context: undefined }, counts: result.counts, summary: result.summary, incident },
      { status: 201 },
    );
  });
}
