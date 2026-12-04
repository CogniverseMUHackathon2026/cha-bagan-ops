import { getCtx } from "@/server/context";
import { apiError, handle, readJson } from "@/server/http";
import { playScenario } from "@/server/scenarios";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const { id } = await params;
    const body = await readJson(req);
    if (body instanceof Response) return body;
    const actor = typeof body?.actor === "string" && body.actor.trim() ? body.actor.trim() : "sre-demo";

    const result = await playScenario(await getCtx(), id, actor);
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
    return Response.json(
      { run: { ...result.run, context: undefined }, counts: result.counts, summary: result.summary },
      { status: 201 },
    );
  });
}
