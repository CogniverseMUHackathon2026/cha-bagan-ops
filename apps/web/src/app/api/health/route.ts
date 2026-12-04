import { connection, type NextRequest } from "next/server";
import { getCtx } from "@/server/context";
import { computeHealth } from "@/server/health";
import { apiError, assertCleanParams, handle } from "@/server/http";

export async function GET(req: NextRequest) {
  await connection();
  return handle(async () => {
    assertCleanParams(req.nextUrl.searchParams, "query parameter");
    const ctx = await getCtx();
    const runId = req.nextUrl.searchParams.get("run");
    const run = runId ? await ctx.scenarios.getRun(runId) : await ctx.scenarios.latestRun();
    if (!run) {
      return runId
        ? apiError(404, "RUN_NOT_FOUND", `Run "${runId}" was not found`, "List runs with GET /api/scenarios")
        : apiError(404, "NO_RUNS", "No scenario has been replayed yet", "Replay one with POST /api/scenarios/A/play");
    }
    return Response.json(await computeHealth(ctx, run));
  });
}
