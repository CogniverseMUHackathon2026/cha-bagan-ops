import { connection, type NextRequest } from "next/server";
import type { ObservationKind } from "@ops/core";
import { getCtx } from "@/server/context";
import { apiError, handle, intParam } from "@/server/http";

const KINDS: ObservationKind[] = ["requests", "metrics", "logs", "spans", "revisions"];

export async function GET(req: NextRequest) {
  await connection();
  return handle(async () => {
    const q = req.nextUrl.searchParams;
    const kind = (q.get("kind") ?? "requests") as ObservationKind;
    if (!KINDS.includes(kind)) {
      return apiError(422, "INVALID_KIND", `Unknown observation kind "${kind}"`, `Use one of: ${KINDS.join(", ")}`);
    }
    const limit = intParam(q.get("limit"), 100, 1, 1000);
    const offset = intParam(q.get("offset"), 0, 0, 10_000_000);
    if (limit === null || offset === null) {
      return apiError(422, "INVALID_PAGING", "limit or offset is invalid", "limit must be 1..1000 and offset a whole number >= 0");
    }

    const ctx = await getCtx();
    const runId = q.get("run");
    const run = runId ? await ctx.scenarios.getRun(runId) : await ctx.scenarios.latestRun();
    if (!run) {
      return runId
        ? apiError(404, "RUN_NOT_FOUND", `Run "${runId}" was not found`, "List runs with GET /api/scenarios")
        : apiError(404, "NO_RUNS", "No scenario has been replayed yet", "Replay one with POST /api/scenarios/A/play");
    }
    const page = await ctx.observations.page(run.id, kind, limit, offset);
    return Response.json({ runId: run.id, kind, ...page });
  });
}
