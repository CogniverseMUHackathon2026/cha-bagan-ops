// SLO policy page data: the stored policy, a recompute of the selected replay under any draft policy,
// and the config version history (config_changed events carry before/after).

import {
  classify,
  countOutcomes,
  EXCLUSION_RULES,
  evaluateSlo,
  resolveRules,
  type HistoryAssumption,
  type PlatformConfig,
  type RequestObservation,
  type ScenarioRun,
  type SloEvaluation,
} from "@ops/core";
import { cacheLife } from "next/cache";
import { getCtx } from "../context";
import { sloView } from "../slo";
import { requestsOf, runView } from "./data";

export interface DraftPolicy {
  objective: number;
  windowDays: number;
  exclusions: string[];
  historyAssumption: HistoryAssumption;
}

export interface RuleEffect {
  ruleId: string;
  label: string;
  reason: string;
  enabled: boolean;
  /** Requests this rule takes out of the indicator under the draft (0 when disabled). */
  removed: number;
  /** Requests it would take out if it were switched on (for disabled rules). */
  wouldRemove: number;
  /** The indicator if this one rule were flipped, every other rule as drafted. */
  flippedErrorRate: number;
  flippedBurn: number;
}

export interface SloPreview {
  scenarioId: string;
  runId: string;
  evaluation: SloEvaluation;
  rules: RuleEffect[];
}

export const RULE_ORDER = Object.keys(EXCLUSION_RULES);
export const canonical = (ids: string[]) => RULE_ORDER.filter((id) => ids.includes(id));

export function computePreview(run: ScenarioRun, rows: RequestObservation[], config: PlatformConfig, draft: DraftPolicy): SloPreview {
  const policy = { ...draft, exclusions: canonical(draft.exclusions) };
  const evaluation = evaluateSlo({
    rows,
    services: config.services,
    policy,
    ladder: config.burnLadder,
    nowMs: run.evaluationMs,
    dataStartMs: run.windowStartMs,
  });
  const allowed = 1 - policy.objective;
  const services = new Map(config.services.map((s) => [s.id, s]));
  const rules: RuleEffect[] = RULE_ORDER.map((id) => {
    const rule = EXCLUSION_RULES[id];
    const enabled = policy.exclusions.includes(id);
    const flipped = enabled ? policy.exclusions.filter((x) => x !== id) : canonical([...policy.exclusions, id]);
    const cls = classify(rows, resolveRules(flipped), { services });
    const c = countOutcomes(cls.kept);
    return {
      ruleId: id,
      label: rule.label,
      reason: rule.reason,
      enabled,
      removed: enabled ? (evaluation.exclusions.find((x) => x.ruleId === id)?.removed ?? 0) : 0,
      wouldRemove: enabled ? 0 : (cls.removed[id] ?? 0),
      flippedErrorRate: c.errorRate,
      flippedBurn: c.errorRate / allowed,
    };
  });
  return { scenarioId: run.scenarioId, runId: run.id, evaluation, rules };
}

export interface ConfigVersionChange {
  id: string;
  actor: string;
  tsMs: number;
  fromVersion: number | null;
  toVersion: number | null;
  changes: { field: string; before: string; after: string }[];
  kind: "changed" | "seeded";
  /** Why the human changed the policy, when they said. */
  reason?: string;
}

const fmtExcl = (v: unknown) => (Array.isArray(v) ? (v.length ? v.join(", ") : "(none)") : String(v));
const fmtObj = (v: unknown) => (typeof v === "number" ? `${+(v * 100).toFixed(4)}%` : String(v));

function diffPolicy(before: Record<string, unknown> | undefined, after: Record<string, unknown> | undefined) {
  const out: ConfigVersionChange["changes"] = [];
  if (!before || !after) return out;
  const b = (before.slo ?? {}) as Record<string, unknown>;
  const a = (after.slo ?? {}) as Record<string, unknown>;
  if (b.objective !== a.objective) out.push({ field: "objective", before: fmtObj(b.objective), after: fmtObj(a.objective) });
  if (b.windowDays !== a.windowDays) out.push({ field: "windowDays", before: `${b.windowDays} d`, after: `${a.windowDays} d` });
  if (b.historyAssumption !== a.historyAssumption)
    out.push({ field: "historyAssumption", before: String(b.historyAssumption), after: String(a.historyAssumption) });
  const be = (b.exclusions as string[]) ?? [];
  const ae = (a.exclusions as string[]) ?? [];
  if (be.join() !== ae.join()) {
    const removed = be.filter((x) => !ae.includes(x));
    const added = ae.filter((x) => !be.includes(x));
    if (!removed.length && !added.length) out.push({ field: "exclusions (order)", before: fmtExcl(be), after: fmtExcl(ae) });
    for (const r of removed) out.push({ field: "exclusions", before: r, after: "" });
    for (const r of added) out.push({ field: "exclusions", before: "", after: r });
  }
  if (JSON.stringify(before.burnLadder) !== JSON.stringify(after.burnLadder)) {
    out.push({ field: "burnLadder", before: `${(before.burnLadder as unknown[])?.length ?? 0} tiers`, after: `${(after.burnLadder as unknown[])?.length ?? 0} tiers (edited)` });
  }
  return out;
}

const draftOf = (slo: ReturnType<typeof sloView>): DraftPolicy => ({
  objective: slo.objective,
  windowDays: slo.windowDays,
  exclusions: slo.exclusions,
  historyAssumption: slo.historyAssumption,
});

/**
 * The preview of a stored run under the stored policy: a pure function of (run id, config version), since a run's
 * request rows never change. Cached across requests; a new config version is a new key.
 */
async function storedPreview(runId: string, configVersion: number): Promise<{ version: number; preview: SloPreview } | null> {
  "use cache";
  const ctx = await getCtx();
  const [run, rows, { version, config }] = await Promise.all([ctx.scenarios.getRun(runId), requestsOf(runId), ctx.config.current()]);
  if (!run || version !== configVersion) {
    cacheLife("seconds");
    return null;
  }
  cacheLife("max");
  return { version, preview: computePreview(run, rows, config, draftOf(sloView(version, config))) };
}

export async function loadSloPage(scenarioId: string) {
  const ctx = await getCtx();
  const [{ version, config }, view, events] = await Promise.all([
    ctx.config.current(),
    runView(scenarioId),
    ctx.audit.list({ entityId: "platform-config", limit: 60 }),
  ]);
  const slo = sloView(version, config);
  let preview: SloPreview | null = null;
  if (view) {
    const stored = await storedPreview(view.run.id, version);
    // A policy save landed between the two config reads: compute against the config this page shows.
    preview = stored?.version === version ? stored.preview : computePreview(view.run, await requestsOf(view.run.id), config, draftOf(slo));
  }
  const history: ConfigVersionChange[] = events
    .filter((e) => e.eventType === "config_changed" || e.eventType === "config_seeded")
    .map((e) => {
      const p = e.payload as Record<string, unknown>;
      if (e.eventType === "config_seeded") {
        return { id: e.id, actor: e.actor, tsMs: e.tsMs, fromVersion: null, toVersion: (p.version as number) ?? 1, changes: [], kind: "seeded" as const };
      }
      return {
        id: e.id,
        actor: e.actor,
        tsMs: e.tsMs,
        fromVersion: (p.fromVersion as number) ?? null,
        toVersion: (p.toVersion as number) ?? null,
        changes: diffPolicy(p.before as Record<string, unknown>, p.after as Record<string, unknown>),
        kind: "changed" as const,
        ...(typeof p.reason === "string" && p.reason.trim() ? { reason: p.reason.trim() } : {}),
      };
    });
  return { slo, preview, history, title: view?.run.title ?? null, nowMs: Date.now() };
}
