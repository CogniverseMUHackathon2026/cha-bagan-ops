"use server";

// SLO policy page actions: preview a draft policy against the stored replay without saving, and save through
// the same code path as PUT /api/slo (a new config version plus a config_changed history event).

import { refresh } from "next/cache";
import { getCtx } from "../context";
import { updateSlo } from "../slo";
import { explain, isKnownScenario, requestsOf } from "./data";
import { canonical, computePreview, type DraftPolicy, type SloPreview } from "./slo";

export async function previewSlo(scenarioId: string, draft: DraftPolicy): Promise<{ ok: true; preview: SloPreview } | { ok: false; error: string }> {
  try {
    if (!isKnownScenario(scenarioId)) return { ok: false, error: `No replay called ${scenarioId} in the replay catalog. Pick one from the scenario menu.` };
    const ctx = await getCtx();
    const runs = await ctx.scenarios.latestPerScenario();
    const run = runs.find((r) => r.scenarioId === scenarioId);
    if (!run) return { ok: false, error: `Replay ${scenarioId} has not been played yet. Open the Overview once to replay it.` };
    const [rows, { config }] = await Promise.all([requestsOf(run.id), ctx.config.current()]);
    return { ok: true, preview: computePreview(run, rows, config, draft) };
  } catch (err) {
    return { ok: false, error: explain(err).error };
  }
}

export async function saveSlo(draft: DraftPolicy): Promise<{ ok: true; version: number } | { ok: false; error: string }> {
  try {
    const res = await updateSlo(await getCtx(), {
      objective: draft.objective,
      windowDays: draft.windowDays,
      exclusions: canonical(draft.exclusions),
      historyAssumption: draft.historyAssumption,
      actor: "sre-demo",
    });
    if (!res.ok) return { ok: false, error: res.problems.map((p) => `${p.field}: ${p.problem}`).join("; ") };
    refresh();
    return { ok: true, version: res.view.version };
  } catch (err) {
    return { ok: false, error: explain(err).error };
  }
}
