import { connection, type NextRequest } from "next/server";
import { assertCleanParams } from "@/server/http";
import { getIncidentCtx } from "@/server/incidents/context";
import { notFound, respond, respondJson, unprocessable } from "@/server/incidents/errors";
import { SEVERITIES } from "@/server/incidents/commands";
import { ensureIncidentForRun, listItem, triageRecentRuns } from "@/server/incidents/service";
import { playScenario } from "@/server/scenarios";

const STATUSES = ["DETECTED", "ATTRIBUTING", "ATTRIBUTED", "NEEDS_REVIEW", "PLANNING", "AWAITING_APPROVAL", "EXECUTING", "VERIFYING", "RESOLVED", "ESCALATED"];

/**
 * GET /api/incidents?status=&severity=&service=&run=&scenario= — lazily triages recently replayed runs first.
 * An unknown service is a 404 (Section 8: never silently converted into a valid one), not an empty list.
 */
export async function GET(req: NextRequest) {
  await connection();
  return respond(async () => {
    const q = req.nextUrl.searchParams;
    assertCleanParams(q, "query parameter");
    const status = q.get("status") ?? undefined;
    const severity = q.get("severity") ?? undefined;
    if (status && !STATUSES.includes(status)) throw unprocessable("INVALID_FILTER", `Unknown status "${status}"`, `Use one of: ${STATUSES.join(", ")}`);
    if (severity && ![...SEVERITIES, "UNATTRIBUTED", "NONE"].includes(severity)) {
      throw unprocessable("INVALID_FILTER", `Unknown severity "${severity}"`, `Use one of: ${[...SEVERITIES, "UNATTRIBUTED", "NONE"].join(", ")}`);
    }
    const ctx = await getIncidentCtx();
    const service = q.get("service") ?? undefined;
    const runId = q.get("run") ?? undefined;
    const newlyCreated = runId ? [] : await triageRecentRuns(ctx);
    if (runId) {
      if (!(await ctx.scenarios.getRun(runId))) throw notFound("RUN_NOT_FOUND", `Run "${runId}" was not found`, "List runs with GET /api/scenarios");
      await ensureIncidentForRun(ctx, runId);
    }
    const rows = await ctx.incidents.list({
      status,
      severity,
      service,
      runId,
      scenarioId: q.get("scenario") ?? undefined,
    });
    if (service && rows.length === 0) {
      const { config } = await ctx.config.current();
      const known = config.services.map((s) => s.id);
      if (!known.includes(service)) {
        throw notFound("SERVICE_NOT_FOUND", `Service "${service}" was not found`, `Known services: ${known.join(", ")} (GET /api/services)`, { knownServices: known });
      }
    }
    return Response.json({ count: rows.length, newlyCreated, incidents: rows.map(listItem) });
  });
}

/**
 * POST /api/incidents { run_id } — ensure the incident for a stored run (idempotent).
 * POST /api/incidents { scenario_id, actor? } — replay the scenario, then ensure its incident.
 */
export async function POST(req: Request) {
  return respondJson(req, async (body) => {
    for (const f of ["run_id", "scenario_id", "actor"]) {
      const v = body?.[f];
      if (v !== undefined && v !== null && (typeof v !== "string" || !v.trim() || v.length > 200)) {
        throw unprocessable("INVALID_FIELD", `${f} must be a non-empty string`, `Got ${JSON.stringify(v)}`, { field: f });
      }
    }
    const runIdIn = typeof body?.run_id === "string" ? body.run_id.trim() : undefined;
    const scenarioId = typeof body?.scenario_id === "string" ? body.scenario_id.trim() : undefined;
    if (!runIdIn && !scenarioId) throw unprocessable("FIELD_REQUIRED", "run_id or scenario_id is required", 'Send {"run_id": "RUN-A-…"} or {"scenario_id": "A"}');
    const ctx = await getIncidentCtx();
    let runId = runIdIn;
    if (!runId) {
      const actor = typeof body?.actor === "string" && body.actor.trim() ? body.actor.trim() : "sre-demo";
      const played = await playScenario(ctx, scenarioId!, actor);
      if (!played.ok && played.notReplayable) {
        throw unprocessable("NOT_REPLAYABLE", `Scenario "${played.notReplayable.id}" exists but cannot be replayed`, played.notReplayable.reason, { scenarioId: played.notReplayable.id });
      }
      if (!played.ok) throw notFound("SCENARIO_NOT_FOUND", `Scenario "${scenarioId}" was not found`, `Known scenarios: ${played.known.join(", ") || "none (run: pnpm fixtures)"}`);
      runId = played.run.id;
    } else if (!(await ctx.scenarios.getRun(runId))) {
      throw notFound("RUN_NOT_FOUND", `Run "${runId}" was not found`, "List runs with GET /api/scenarios");
    }
    const r = await ensureIncidentForRun(ctx, runId);
    return Response.json(
      { runId, created: r.created, decision: r.decision, reason: r.reason, incident: r.incident ? listItem(r.incident) : null },
      { status: r.created ? 201 : 200 },
    );
  });
}
