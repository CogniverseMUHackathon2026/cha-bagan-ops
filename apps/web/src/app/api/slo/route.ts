import { connection } from "next/server";
import { getCtx } from "@/server/context";
import { apiError, handle, readJson } from "@/server/http";
import { sloView, updateSlo } from "@/server/slo";

export async function GET() {
  await connection();
  return handle(async () => {
    const ctx = await getCtx();
    const { version, config } = await ctx.config.current();
    return Response.json(sloView(version, config));
  });
}

export async function PUT(req: Request) {
  return handle(async () => {
    const body = await readJson(req);
    if (body instanceof Response) return body;
    if (body === null) {
      return apiError(400, "EMPTY_BODY", "No changes were sent", "Send at least one of: objective, windowDays, exclusions, historyAssumption, burnLadder");
    }
    // An optional "reason" (why the policy changes, e.g. "errata 11: tiers 3-4 open a ticket") is recorded with the
    // new version as a config_change_reason history event; the policy fields themselves go through updateSlo.
    const { reason, ...patch } = body as Record<string, unknown>;
    if (reason !== undefined && (typeof reason !== "string" || !reason.trim() || reason.length > 500)) {
      return apiError(422, "VALIDATION_FAILED", "The SLO configuration was not changed", "reason: must be a non-empty string of at most 500 characters", {
        problems: [{ field: "reason", problem: "must be a non-empty string of at most 500 characters" }],
      });
    }
    const ctx = await getCtx();
    const result = await updateSlo(ctx, patch);
    if (result.ok && typeof reason === "string") {
      const actor = typeof patch.actor === "string" && patch.actor.trim() ? patch.actor.trim() : "sre-demo";
      await ctx.audit.append({ entityId: "platform-config", eventType: "config_change_reason", actor, payload: { version: result.view.version, reason: reason.trim() } });
      return Response.json({ ...result.view, reason: reason.trim() });
    }
    if (!result.ok) {
      return apiError(
        422,
        "VALIDATION_FAILED",
        "The SLO configuration was not changed",
        result.problems.map((p) => `${p.field}: ${p.problem}`).join("; "),
        { problems: result.problems },
      );
    }
    return Response.json(result.view);
  });
}
