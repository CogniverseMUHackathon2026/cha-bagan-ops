// Read and change the SLO policy. Every change is a new config version plus a config_changed event.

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

export const SLO_FIELDS = ["objective", "windowDays", "exclusions", "historyAssumption", "burnLadder", "actor"];

export type SloUpdate =
  | { ok: true; view: ReturnType<typeof sloView> }
  | { ok: false; problems: { field: string; problem: string }[] };

export async function updateSlo(ctx: Ctx, body: Record<string, unknown>): Promise<SloUpdate> {
  const unknown = Object.keys(body).filter((k) => !SLO_FIELDS.includes(k));
  const problems = [
    ...unknown.map((k) => ({ field: k, problem: `unknown field; allowed: ${SLO_FIELDS.join(", ")}` })),
    ...validateSloPatch(body as SloPatch),
  ];
  if (problems.length) return { ok: false, problems };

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
    },
  });
  return { ok: true, view: sloView(saved.version, next) };
}
