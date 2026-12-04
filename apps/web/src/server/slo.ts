// Read and change the SLO policy. Every change is a new config version plus a config_changed event; an optional
// "reason" (why the policy changed, e.g. "errata 11: tiers 3-4 open a ticket") rides inside that event's payload so
// the SLO history shows it next to the before/after diff.

import { applySloPatch, EXCLUSION_RULES, validateSloPatch, type BurnTier, type PlatformConfig, type SloPatch } from "@ops/core";
import type { Ctx } from "./context";

export function sloView(version: number, config: PlatformConfig) {
  const d = config.slo.defaults;
  return {
    version,
    objective: d.objective,
    windowDays: d.windowDays,
    exclusions: d.exclusions,
    historyAssumption: d.historyAssumption,
    burnLadder: config.burnLadder,
    perService: config.slo.perService,
    safety: config.safety,
    availableExclusions: Object.values(EXCLUSION_RULES).map((r) => ({ id: r.id, label: r.label, reason: r.reason })),
    historyAssumptions: [
      { id: "sustained", label: "Observed condition held for the whole long window (Part I, Appendix C)" },
      { id: "clean_prior", label: "Time before the observed data was healthy (Part II errata #5)" },
    ],
  };
}

export const SLO_FIELDS = ["objective", "windowDays", "exclusions", "historyAssumption", "burnLadder", "actor", "reason"];

const REASON_MAX = 500;

/** A reason is optional; when given it must be a non-empty string of at most 500 characters. */
function reasonProblems(reason: unknown): { field: string; problem: string }[] {
  if (reason === undefined) return [];
  return typeof reason === "string" && reason.trim() && reason.length <= REASON_MAX
    ? []
    : [{ field: "reason", problem: `must be a non-empty string of at most ${REASON_MAX} characters` }];
}

export type SloUpdate =
  | { ok: true; view: ReturnType<typeof sloView> }
  | { ok: false; problems: { field: string; problem: string }[] };

/**
 * Apply an SLO patch. The reason may come in the body (`reason`) or, for callers that strip it from the patch
 * first (PUT /api/slo), in `opts.reason`; the body wins when both are set.
 */
export async function updateSlo(ctx: Ctx, input: Record<string, unknown>, opts: { reason?: unknown } = {}): Promise<SloUpdate> {
  const { reason: bodyReason, ...body } = input;
  const reasonIn = bodyReason !== undefined ? bodyReason : opts.reason;
  const unknown = Object.keys(body).filter((k) => !SLO_FIELDS.includes(k));
  const problems = [
    ...unknown.map((k) => ({ field: k, problem: `unknown field; allowed: ${SLO_FIELDS.join(", ")}` })),
    ...reasonProblems(reasonIn),
    ...validateSloPatch(body as SloPatch),
  ];
  if (problems.length) return { ok: false, problems };
  const reason = typeof reasonIn === "string" ? reasonIn.trim() : undefined;

  const { version, config } = await ctx.config.current();
  const actor = typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "sre-demo";
  const next: PlatformConfig = {
    ...config,
    slo: { ...config.slo, defaults: applySloPatch(config.slo.defaults, body as SloPatch) },
    burnLadder: (body.burnLadder as BurnTier[] | undefined) ?? config.burnLadder,
  };
  const saved = await ctx.config.save(next, actor);
  await ctx.audit.append({
    entityId: "platform-config",
    eventType: "config_changed",
    actor,
    payload: {
      fromVersion: version,
      toVersion: saved.version,
      before: { slo: config.slo.defaults, burnLadder: config.burnLadder },
      after: { slo: next.slo.defaults, burnLadder: next.burnLadder },
      ...(reason ? { reason } : {}),
    },
  });
  return { ok: true, view: sloView(saved.version, next) };
}
