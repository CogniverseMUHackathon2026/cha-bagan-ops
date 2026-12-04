import { connection } from "next/server";
import { getCtx } from "@/server/context";
import { apiError, handle, readJson } from "@/server/http";
import { getIncidentCtx } from "@/server/incidents/context";
import { ensureIncidentForRun } from "@/server/incidents/service";
import { liveAuthorised, liveUnauthorised } from "@/server/liveAuth";
import { ingestLiveSnapshot, LIVE_LIMITS, LiveSnapshotError } from "@/server/live";
import { isLiveFeed, LIVE_FEEDS } from "@/server/scenarios";

/**
 * POST /api/live/runs — ingest one snapshot of a live feed (demo-mesh posts the last 5 minutes every 30 s).
 * Body: a compact scenario document (the fixture format) whose scenario.id names a live feed (LIVE).
 * It becomes a new run; the incident is ensured right away, the way an alert would open it (a failing snapshot
 * joins the feed's open incident instead of opening another).
 */
export async function POST(req: Request) {
  return handle(async () => {
    if (!liveAuthorised(req)) return liveUnauthorised();
    const body = await readJson(req, LIVE_LIMITS.bytes);
    if (body instanceof Response) return body;
    if (!body) return apiError(422, "FIELD_REQUIRED", "A snapshot body is required", "POST a compact scenario document with scenario.id = LIVE");
    const actor = typeof body.publisher === "string" && body.publisher.trim() ? body.publisher.trim().slice(0, 100) : "demo-mesh";

    let result;
    try {
      result = await ingestLiveSnapshot(await getCtx(), body, actor);
    } catch (e) {
      if (e instanceof LiveSnapshotError) return apiError(e.code === "SNAPSHOT_TOO_LARGE" ? 413 : 422, e.code, e.message, e.detail);
      throw e;
    }

    let incident: { id: string; status: string; created: boolean } | null = null;
    let triage: string | null = null;
    try {
      const ensured = await ensureIncidentForRun(await getIncidentCtx(), result.run.id);
      incident = ensured.incident ? { id: ensured.incident.id, status: ensured.incident.status, created: ensured.created } : null;
      triage = ensured.reason;
    } catch (err) {
      // The snapshot is stored either way; GET /api/incidents triages it lazily later.
      console.error("[live] could not triage", result.run.id, err);
    }
    return Response.json(
      { run: { ...result.run, context: undefined }, counts: result.counts, summary: result.summary, incident, triage },
      { status: 201 },
    );
  });
}

/** GET /api/live/runs?feed=LIVE — the feed's most recent snapshot runs (newest first). */
export async function GET(req: Request) {
  await connection();
  return handle(async () => {
    const feed = new URL(req.url).searchParams.get("feed") ?? LIVE_FEEDS[0].id;
    if (!isLiveFeed(feed)) return apiError(404, "UNKNOWN_FEED", `"${feed}" is not a live feed`, `Known feeds: ${LIVE_FEEDS.map((f) => f.id).join(", ")}`);
    const ctx = await getCtx();
    const runs = (await ctx.scenarios.listRuns(200)).filter((r) => r.scenarioId === feed).slice(0, 20);
    return Response.json({
      feed,
      count: runs.length,
      runs: runs.map(({ context, ...r }) => ({ ...r, live: (context as Record<string, unknown>)?.live ?? null })),
      ...(runs.length ? {} : { hint: "Nothing published yet. Start the demo mesh: pnpm mesh" }),
    });
  });
}
