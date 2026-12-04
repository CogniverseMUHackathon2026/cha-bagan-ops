import { connection, type NextRequest } from "next/server";
import type { ObservationKind } from "@ops/core";
import { getCtx } from "@/server/context";
import { apiError, assertCleanParams, handle, intParam } from "@/server/http";

const KINDS: ObservationKind[] = ["requests", "metrics", "logs", "spans", "revisions"];

/** A window bound: epoch milliseconds or an ISO-8601 timestamp. null = invalid. */
function parseTime(v: string): number | null {
  const t = v.trim();
  if (/^\d{1,16}$/.test(t)) return Number(t);
  if (!/^\d{4}-\d{2}-\d{2}/.test(t)) return null;
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * GET /api/observations?kind=&run=&from=&to=&limit=&offset= — request observations, metric series, log lines, spans or
 * revisions of a run (default: the latest). from/to (epoch ms or ISO-8601) narrow it to a window: requests and logs by
 * timestamp, metric samples whose window overlaps it, revisions by commit time. Spans carry no timestamp.
 */
export async function GET(req: NextRequest) {
  await connection();
  return handle(async () => {
    const q = req.nextUrl.searchParams;
    assertCleanParams(q, "query parameter");
    const kind = (q.get("kind") ?? "requests") as ObservationKind;
    if (!KINDS.includes(kind)) {
      return apiError(422, "INVALID_KIND", `Unknown observation kind "${kind}"`, `Use one of: ${KINDS.join(", ")}`);
    }
    const limit = intParam(q.get("limit"), 100, 1, 1000);
    const offset = intParam(q.get("offset"), 0, 0, 10_000_000);
    if (limit === null || offset === null) {
      return apiError(422, "INVALID_PAGING", "limit or offset is invalid", "limit must be 1..1000 and offset a whole number >= 0");
    }
    const fromIn = q.get("from");
    const toIn = q.get("to");
    const from = fromIn ? parseTime(fromIn) : undefined;
    const to = toIn ? parseTime(toIn) : undefined;
    for (const [name, raw, v] of [["from", fromIn, from], ["to", toIn, to]] as const) {
      if (raw && v === null) {
        return apiError(422, "INVALID_FIELD", `${name} "${raw}" is not a time`, "Use epoch milliseconds (e.g. 1796428800000) or ISO-8601 (e.g. 2026-12-04T02:00:00Z)", { field: name });
      }
    }
    if (from != null && to != null && from > to) {
      return apiError(422, "INVALID_FIELD", "from is after to", "The window must start before it ends", { field: "from" });
    }
    const windowed = from != null || to != null;
    if (windowed && kind === "spans") {
      return apiError(422, "INVALID_FILTER", "Spans carry no timestamp, so they cannot be filtered by from/to", "Drop from/to for kind=spans, or filter requests/logs by time and follow their trace ids");
    }

    const ctx = await getCtx();
    const runId = q.get("run");
    const run = runId ? await ctx.scenarios.getRun(runId) : await ctx.scenarios.latestRun();
    if (!run) {
      return runId
        ? apiError(404, "RUN_NOT_FOUND", `Run "${runId}" was not found`, "List runs with GET /api/scenarios")
        : apiError(404, "NO_RUNS", "No scenario has been replayed yet", "Replay one with POST /api/scenarios/A/play");
    }
    if (!windowed) {
      const page = await ctx.observations.page(run.id, kind, limit, offset);
      return Response.json({ runId: run.id, kind, window: null, ...page });
    }

    const lo = from ?? -Infinity;
    const hi = to ?? Infinity;
    const inWindow = (t: number) => t >= lo && t <= hi;
    const items: unknown[] =
      kind === "requests"
        ? (await ctx.observations.requests(run.id)).filter((r) => inWindow(r.tsMs))
        : kind === "metrics"
          ? (await ctx.observations.metrics(run.id)).filter((m) => m.windowEndMs >= lo && m.windowStartMs <= hi)
          : kind === "logs"
            ? (await ctx.observations.queryLogs(run.id)).filter((x) => inWindow(x.tsMs))
            : await ctx.observations.listChanges(run.id, { sinceMs: from ?? undefined, untilMs: to ?? undefined });
    return Response.json({
      runId: run.id,
      kind,
      window: { from: from != null ? new Date(from).toISOString() : null, to: to != null ? new Date(to).toISOString() : null },
      total: items.length,
      limit,
      offset,
      items: items.slice(offset, offset + limit),
    });
  });
}
