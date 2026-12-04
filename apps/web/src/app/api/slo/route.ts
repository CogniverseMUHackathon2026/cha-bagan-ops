import { connection } from "next/server";
import { getCtx } from "@/server/context";
import { apiError, handle } from "@/server/http";
import { parseActor, requireHuman } from "@/server/incidents/actors";
import { respondJson } from "@/server/incidents/errors";
import { sloView, updateSlo } from "@/server/slo";

export async function GET() {
  await connection();
  return handle(async () => {
    const ctx = await getCtx();
    const { version, config } = await ctx.config.current();
    return Response.json(sloView(version, config));
  });
}

/**
 * PUT /api/slo { objective?, windowDays?, exclusions?, historyAssumption?, burnLadder?, actor, role?, reason? }
 * Changing the SLO policy changes what pages people: only a named human in the directory may do it (403 for agents,
 * system actors and unknown ids). An optional reason is stored in the config_changed history event.
 */
export async function PUT(req: Request) {
  return respondJson(req, async (body) => {
    if (body === null) {
      return apiError(400, "EMPTY_BODY", "No changes were sent", "Send at least one of: objective, windowDays, exclusions, historyAssumption, burnLadder, with \"actor\"");
    }
    const { reason, role: _role, actor_kind: _kind, ...patch } = body;
    const actor = parseActor(body);
    requireHuman(actor, "Changing the SLO policy", undefined, { verified: true });
    const ctx = await getCtx();
    const result = await updateSlo(ctx, { ...patch, actor: actor.id }, { reason });
    if (!result.ok) {
      return apiError(
        422,
        "VALIDATION_FAILED",
        "The SLO configuration was not changed",
        result.problems.map((p) => `${p.field}: ${p.problem}`).join("; "),
        { problems: result.problems },
      );
    }
    return Response.json(typeof reason === "string" ? { ...result.view, reason: reason.trim() } : result.view);
  });
}
