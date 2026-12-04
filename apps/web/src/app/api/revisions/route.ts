import { connection, type NextRequest } from "next/server";
import { getCtx } from "@/server/context";
import { apiError, assertCleanParams, handle } from "@/server/http";

/**
 * GET /api/revisions?path=&repository=&object=&run= — configuration revisions with author, merger and message.
 * Defaults to the latest run. An unknown path or repository is a 404, never a near match.
 */
export async function GET(req: NextRequest) {
  await connection();
  return handle(async () => {
    const q = req.nextUrl.searchParams;
    assertCleanParams(q, "query parameter");
    const path = q.get("path") ?? undefined;
    const repository = q.get("repository") ?? undefined;
    const object = q.get("object") ?? undefined; // e.g. DestinationRule/ledger-service
    const ctx = await getCtx();
    const runId = q.get("run");
    const run = runId ? await ctx.scenarios.getRun(runId) : await ctx.scenarios.latestRun();
    if (!run) {
      return runId
        ? apiError(404, "RUN_NOT_FOUND", `Run "${runId}" was not found`, "List runs with GET /api/scenarios")
        : apiError(404, "NO_RUNS", "No scenario has been replayed yet", "Replay one with POST /api/scenarios/A/play");
    }
    const all = await ctx.observations.listChanges(run.id);
    if (repository && !all.some((r) => r.repository === repository)) {
      return apiError(404, "REPOSITORY_NOT_FOUND", `Repository "${repository}" has no revisions in ${run.id}`, `Known repositories: ${[...new Set(all.map((r) => r.repository))].join(", ") || "none"}`);
    }
    const revisions = all.filter(
      (r) =>
        (!repository || r.repository === repository) &&
        (!path || r.path === path || r.path.startsWith(path.endsWith("/") ? path : `${path}/`)) &&
        (!object || `${r.objectKind}/${r.objectName}` === object),
    );
    if ((path || object) && revisions.length === 0) {
      return apiError(404, "REVISION_NOT_FOUND", `No revisions for ${path ? `path "${path}"` : `object "${object}"`}${repository ? ` in ${repository}` : ""}`, `Known paths: ${[...new Set(all.map((r) => `${r.repository}:${r.path}`))].join(", ") || "none"}`);
    }
    return Response.json({
      runId: run.id,
      scenarioId: run.scenarioId,
      count: revisions.length,
      revisions: revisions.map((r) => ({
        ...r,
        committedAt: new Date(r.committedAtMs).toISOString(),
        mergedAt: r.mergedAtMs ? new Date(r.mergedAtMs).toISOString() : null,
        syncedAt: r.syncedAtMs ? new Date(r.syncedAtMs).toISOString() : null,
      })),
    });
  });
}
