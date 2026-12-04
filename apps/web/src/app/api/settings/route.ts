import { connection } from "next/server";
import { AUTONOMY_LABEL, type AutonomyLevel } from "@ops/core";
import { readJson } from "@/server/http";
import { parseActor, requireHuman } from "@/server/incidents/actors";
import { getIncidentCtx } from "@/server/incidents/context";
import { badRequest, respond, unprocessable } from "@/server/incidents/errors";

const LEVELS: AutonomyLevel[] = ["L0", "L1", "L2", "L3"];

function view(s: Awaited<ReturnType<Awaited<ReturnType<typeof getIncidentCtx>>["settings"]["get"]>>) {
  return {
    ...s,
    updatedAt: s.updatedAtMs ? new Date(s.updatedAtMs).toISOString() : null,
    levels: LEVELS.map((l) => ({ id: l, label: AUTONOMY_LABEL[l] })),
    note: s.killSwitch ? "Kill switch is ON: every incident is at L0 (observe only)" : `Autonomy ${s.autonomy}: ${AUTONOMY_LABEL[s.autonomy]}`,
  };
}

/** GET /api/settings — autonomy level, kill switch and the effective level. */
export async function GET() {
  await connection();
  return respond(async () => Response.json(view(await (await getIncidentCtx()).settings.get())));
}

/** PUT /api/settings { autonomy?: L0..L3, kill_switch?: boolean, git_ci_delay_ms?: number, actor, role?, reason? } — humans only; audited. */
export async function PUT(req: Request) {
  return respond(async () => {
    const body = await readJson(req);
    if (body instanceof Response) return body;
    if (!body || (body.autonomy === undefined && body.kill_switch === undefined && body.git_ci_delay_ms === undefined)) {
      throw badRequest("EMPTY_BODY", "Nothing to change", 'Send "autonomy" (L0..L3), "kill_switch" (true/false) and/or "git_ci_delay_ms"');
    }
    const delay = body.git_ci_delay_ms;
    if (delay !== undefined && (typeof delay !== "number" || !Number.isInteger(delay) || delay < 0 || delay > 600_000)) {
      throw unprocessable("INVALID_FIELD", "git_ci_delay_ms must be a whole number 0..600000", "0 runs the revert saga inline; > 0 lets the worker run CI, merge and sync after the delay");
    }
    if (body.autonomy !== undefined && !LEVELS.includes(body.autonomy as AutonomyLevel)) {
      throw unprocessable("INVALID_FIELD", `autonomy "${String(body.autonomy)}" is not a level`, `Use one of: ${LEVELS.join(", ")}`);
    }
    if (body.kill_switch !== undefined && typeof body.kill_switch !== "boolean") {
      throw unprocessable("INVALID_FIELD", "kill_switch must be true or false", 'e.g. "kill_switch": true');
    }
    const actor = parseActor(body);
    // No model output can raise the autonomy level; only a named human changes these controls.
    requireHuman(actor, "Changing the autonomy level or the kill switch");
    const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "no reason given";
    const ctx = await getIncidentCtx();
    const { before, after } = await ctx.settings.update(
      { autonomy: body.autonomy as AutonomyLevel | undefined, killSwitch: body.kill_switch as boolean | undefined, gitCiDelayMs: delay as number | undefined },
      actor,
      reason,
    );
    return Response.json({ before: view(before), ...view(after) });
  });
}
