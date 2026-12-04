import { connection } from "next/server";
import { AUTONOMY_LABEL, type AutonomyLevel } from "@ops/core";
import { assertKnownFields } from "@/server/http";
import { holdersOf, parseActor, requireHuman } from "@/server/incidents/actors";
import { getIncidentCtx } from "@/server/incidents/context";
import { badRequest, respond, respondJson, unprocessable } from "@/server/incidents/errors";

const LEVELS: AutonomyLevel[] = ["L0", "L1", "L2", "L3"];
const FIELDS = ["autonomy", "kill_switch", "git_ci_delay_ms", "actor", "role", "actor_kind", "reason"];

/**
 * Who may change the platform's controls (Section 20: "lower the autonomy level or press the kill switch" is a human
 * checkpoint; "no model output can raise the autonomy level"). The statement names no role for these, so:
 *  - making the platform SAFER (engage the kill switch, lower autonomy) — any human in the directory;
 *  - making it LESS safe (raise autonomy, release the kill switch) or changing the Git CI delay — the on-call SRE or
 *    the engineering manager.
 * Agents, system actors and ids outside the directory can do neither. Every change needs a reason.
 */
const RAISE_ROLES = ["sre-on-call", "engineering-manager"];

function view(s: Awaited<ReturnType<Awaited<ReturnType<typeof getIncidentCtx>>["settings"]["get"]>>) {
  return {
    ...s,
    updatedAt: s.updatedAtMs ? new Date(s.updatedAtMs).toISOString() : null,
    levels: LEVELS.map((l) => ({ id: l, label: AUTONOMY_LABEL[l] })),
    note: s.killSwitch ? "Kill switch is ON: every incident is at L0 (observe only)" : `Autonomy ${s.autonomy}: ${AUTONOMY_LABEL[s.autonomy]}`,
    policy: {
      engageKillSwitchOrLowerAutonomy: "any human in the directory",
      raiseAutonomyReleaseKillSwitchOrCiDelay: RAISE_ROLES,
      holders: Object.fromEntries(RAISE_ROLES.map((r) => [r, holdersOf(r)])),
    },
  };
}

/** GET /api/settings — autonomy level, kill switch and the effective level. */
export async function GET() {
  await connection();
  return respond(async () => Response.json(view(await (await getIncidentCtx()).settings.get())));
}

/** PUT /api/settings { autonomy?: L0..L3, kill_switch?: boolean, git_ci_delay_ms?: number, actor, role?, reason } — humans only; audited. */
export async function PUT(req: Request) {
  return respondJson(req, async (body) => {
    if (!body || (body.autonomy === undefined && body.kill_switch === undefined && body.git_ci_delay_ms === undefined)) {
      throw badRequest("EMPTY_BODY", "Nothing to change", 'Send "autonomy" (L0..L3), "kill_switch" (true/false) and/or "git_ci_delay_ms", with "actor" and "reason"');
    }
    assertKnownFields(body, FIELDS);
    const delay = body.git_ci_delay_ms;
    if (delay !== undefined && (typeof delay !== "number" || !Number.isInteger(delay) || delay < 0 || delay > 600_000)) {
      throw unprocessable("INVALID_FIELD", "git_ci_delay_ms must be a whole number 0..600000", "0 runs the revert saga inline; > 0 lets the worker run CI, merge and sync after the delay", { field: "git_ci_delay_ms" });
    }
    if (body.autonomy !== undefined && !LEVELS.includes(body.autonomy as AutonomyLevel)) {
      throw unprocessable("INVALID_FIELD", `autonomy "${String(body.autonomy)}" is not a level`, `Use one of: ${LEVELS.join(", ")}`, { field: "autonomy" });
    }
    if (body.kill_switch !== undefined && typeof body.kill_switch !== "boolean") {
      throw unprocessable("INVALID_FIELD", "kill_switch must be true or false", 'e.g. "kill_switch": true', { field: "kill_switch" });
    }
    const actor = parseActor(body);
    const r = body.reason;
    if (r !== undefined && r !== null && typeof r !== "string") throw unprocessable("INVALID_FIELD", "reason must be a string", `Got ${JSON.stringify(r)}`, { field: "reason" });
    const reason = typeof r === "string" ? r.trim() : "";
    if (reason.length > 500) throw unprocessable("INVALID_FIELD", "reason is too long", "At most 500 characters", { field: "reason" });

    // No model output can raise the autonomy level; only a named human in the directory changes these controls.
    const ctx = await getIncidentCtx();
    const cur = await ctx.settings.get();
    const autonomy = body.autonomy as AutonomyLevel | undefined;
    const kill = body.kill_switch as boolean | undefined;
    const raises: string[] = [];
    if (autonomy !== undefined && LEVELS.indexOf(autonomy) > LEVELS.indexOf(cur.autonomy)) raises.push(`raising autonomy ${cur.autonomy} → ${autonomy}`);
    if (kill === false && cur.killSwitch) raises.push("releasing the kill switch");
    if (delay !== undefined && delay !== cur.gitCiDelayMs) raises.push("changing the Git CI delay");
    if (raises.length) requireHuman(actor, raises.join(" and ").replace(/^./, (c) => c.toUpperCase()), RAISE_ROLES);
    else requireHuman(actor, "Changing the autonomy level or the kill switch", undefined, { verified: true });
    if (!reason) {
      throw unprocessable("FIELD_REQUIRED", "reason is required: a change to the platform's controls is recorded with its rationale", 'Send "reason", e.g. "kill switch engaged: suspected bad plan"', { field: "reason" });
    }

    const { before, after } = await ctx.settings.update({ autonomy, killSwitch: kill, gitCiDelayMs: delay as number | undefined }, actor, reason);
    return Response.json({ before: view(before), ...view(after) });
  });
}
