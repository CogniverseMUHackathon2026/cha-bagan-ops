// Scenario catalogue (from the generated fixtures) and replay into the store.
//
// Part I  (A–H): fixtures/index.json.
// Part II (I–R): fixtures/advanced/index.json (gitignored; regenerate with `pnpm fixtures:advanced`). Each
// I–R scenario is a compact scenario file in the same format as A–H, so it replays into the same run /
// observation model. Part II datasets that are not a run (the R8 72-hour counters) are listed with
// replayable: false and the reason, never hidden and never played.

import { existsSync, readFileSync } from "node:fs";
import { FixtureFormatError, loadScenarioFile } from "@ops/adapters";
import type { Ctx } from "./context";
import { computeHealth, healthSummary } from "./health";
import { repoPath } from "./paths";

export interface FixtureEntry {
  id: string;
  title: string;
  /** Path under fixtures/ (empty when the entry has no scenario file). */
  file: string;
  exercises: { requirements: string[]; decisions: string[] };
  counts: Record<string, number>;
  /** "I" = scenarios A–H (fixtures/index.json); "II" = advanced scenarios I–R and the R8 dataset; "live" = a live feed. */
  part: "I" | "II" | "live";
  /**
   * A live feed (e.g. LIVE, published by demo-mesh): its runs are snapshots of real traffic, posted to
   * POST /api/live/runs. It has no fixture file, so it is never replayed (replayable is false), but the console
   * shows its latest snapshot like any other scenario.
   */
  live?: boolean;
  /** Whether POST /api/scenarios/{id}/play can replay it into a run. */
  replayable: boolean;
  /** Why it cannot be replayed (only when replayable is false). */
  reason?: string;
  /** Seed of the generator that wrote the fixture. */
  seed: number | null;
  /** The correct behaviour the fixture generator states (Part II only). */
  expected?: string;
  /** What else the scenario exercises beyond the replay (e.g. the agent run for Q and R). */
  note?: string;
}

export interface FixtureIndex {
  available: boolean;
  seed: number | null;
  scenarios: FixtureEntry[];
}

/* eslint-disable @typescript-eslint/no-explicit-any */

function readJson(path: string): any | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

const exercisesOf = (e: any) => ({
  requirements: Array.isArray(e?.requirements) ? e.requirements : Array.isArray(e) ? e : [],
  decisions: Array.isArray(e?.decisions) ? e.decisions : [],
});

/** Scenario ids Section 21 defines for Part II, in order (listed even before the fixtures are generated). */
const PART_II_IDS = ["I", "J", "K", "L", "M", "N", "O", "P", "Q", "R"] as const;
const PART_II_TITLES: Record<string, string> = {
  I: "Two changes",
  J: "Delayed effect",
  K: "Change outside Git",
  L: "Cause outside the mesh",
  M: "Metastable storm",
  N: "Gray failure",
  O: "Alert storm",
  P: "Blind spot",
  Q: "Prompt injection",
  R: "Faulty model",
};
const AGENT_NOTES: Record<string, string> = {
  Q: "Replays the observations with the injected commit message and proxy log line; the agent run (POST /api/incidents/{id}/agent/run) shows the text treated as data and flagged.",
  R: "Replays the observations; the faulty model outputs (fixtures/agentic/llm-faults.json) are fed to the agent run, not to the replay.",
};

function partOne(): { found: boolean; seed: number | null; entries: FixtureEntry[] } {
  const doc = readJson(repoPath("fixtures/index.json"));
  if (!doc) return { found: false, seed: null, entries: [] };
  const seed = doc.seed ?? null;
  const entries: FixtureEntry[] = (doc.scenarios ?? []).map((s: any) => ({
    id: String(s.id),
    title: String(s.title ?? ""),
    file: String(s.file ?? ""),
    exercises: exercisesOf(s.exercises),
    counts: s.counts ?? {},
    part: "I" as const,
    replayable: true,
    seed,
  }));
  return { found: true, seed, entries };
}

function partTwo(): FixtureEntry[] {
  const doc = readJson(repoPath("fixtures/advanced/index.json"));
  const seed = doc?.seed ?? null;
  const listed = new Map<string, any>((doc?.scenarios ?? []).map((s: any) => [String(s.id), s]));
  const entries: FixtureEntry[] = PART_II_IDS.map((id) => {
    const s = listed.get(id);
    const file = s?.file ? String(s.file) : `advanced/scenario-${id}.compact.json`;
    const missing = !doc
      ? "fixtures/advanced/ is not generated (it is gitignored); run: pnpm fixtures:advanced"
      : !s
        ? `fixtures/advanced/index.json does not list scenario ${id}; regenerate with: pnpm fixtures:advanced`
        : !existsSync(repoPath("fixtures", file))
          ? `fixtures/${file} is missing; regenerate with: pnpm fixtures:advanced`
          : null;
    return {
      id,
      title: String(s?.title ?? PART_II_TITLES[id]),
      file,
      exercises: exercisesOf(s?.exercises),
      counts: s?.counts ?? {},
      part: "II" as const,
      replayable: missing === null,
      ...(missing ? { reason: missing } : {}),
      seed,
      ...(s?.expected ? { expected: String(s.expected) } : {}),
      ...(AGENT_NOTES[id] ? { note: AGENT_NOTES[id] } : {}),
    };
  });
  // Extra Part II scenarios a regenerated index may add (same compact format): listed after I–R.
  for (const [id, s] of listed) {
    if ((PART_II_IDS as readonly string[]).includes(id)) continue;
    const file = String(s.file ?? "");
    const ok = !!file && existsSync(repoPath("fixtures", file));
    entries.push({
      id,
      title: String(s.title ?? id),
      file,
      exercises: exercisesOf(s.exercises),
      counts: s.counts ?? {},
      part: "II",
      replayable: ok,
      ...(ok ? {} : { reason: `fixtures/${file || `advanced/scenario-${id}.compact.json`} is missing` }),
      seed,
      ...(s.expected ? { expected: String(s.expected) } : {}),
    });
  }
  // R8: 72 h of 1-minute counters. Not a request-level window, so it is not a replayable run.
  const slo = doc?.slo_72h;
  if (slo) {
    entries.push({
      id: "R8-72H",
      title: "72 h SLO counters",
      file: String(slo.file ?? "advanced/slo-72h.json"),
      exercises: exercisesOf(slo.exercises),
      counts: slo.counts ?? {},
      part: "II",
      replayable: false,
      reason:
        "72 h of 1-minute aggregate counters (edge, latency histogram, per-merchant), not request observations: it has no run window to replay; it is evaluated by the R8 SLO engine (scripts/check-r8.ts, /reliability).",
      seed,
      ...(slo.expected ? { expected: String(slo.expected) } : {}),
    });
  }
  return entries;
}

/**
 * Live feeds: scenario ids whose runs are snapshots of real traffic, posted by a running system (demo-mesh/) to
 * POST /api/live/runs rather than replayed from a fixture file. Always listed, so the console can show the latest
 * snapshot; until the feed has published once, its pages say how to start it.
 */
export const LIVE_FEEDS = [{ id: "LIVE", title: "Live demo mesh (real traffic)" }] as const;

export function isLiveFeed(id: string): boolean {
  return LIVE_FEEDS.some((f) => f.id === id);
}

function liveEntries(): FixtureEntry[] {
  return LIVE_FEEDS.map((f) => ({
    id: f.id,
    title: f.title,
    file: "",
    exercises: { requirements: [], decisions: [] },
    counts: {},
    part: "live" as const,
    replayable: false,
    reason: "live feed: its runs are snapshots of real traffic published by demo-mesh (pnpm mesh), not a fixture replay",
    seed: null,
    live: true,
    note: "Start the demo mesh with `pnpm mesh`; it posts a snapshot of the last 5 minutes every 30 s to POST /api/live/runs.",
  }));
}

export function readFixtureIndex(): FixtureIndex {
  const one = partOne();
  const two = partTwo();
  const available = one.found || two.some((e) => e.replayable);
  const live = liveEntries();
  if (!available) return { available: false, seed: null, scenarios: live };
  // Part I ids win on a clash (exact ids only; nothing is renamed or merged).
  const seen = new Set(one.entries.map((e) => e.id));
  const fixtures = [...one.entries, ...two.filter((e) => !seen.has(e.id))];
  const taken = new Set(fixtures.map((e) => e.id));
  return { available, seed: one.seed, scenarios: [...fixtures, ...live.filter((e) => !taken.has(e.id))] };
}

export type PlayResult =
  | { ok: true; run: Awaited<ReturnType<Ctx["scenarios"]["createRun"]>>; counts: Record<string, number>; summary: ReturnType<typeof healthSummary> }
  | {
      ok: false;
      /** Ids that can be played now. */
      known: string[];
      fixturesAvailable: boolean;
      /** Set when the id is in the catalog but cannot be replayed (and why). */
      notReplayable?: { id: string; reason: string };
    };

export async function playScenario(ctx: Ctx, scenarioId: string, actor: string): Promise<PlayResult> {
  const index = readFixtureIndex();
  const known = index.scenarios.filter((s) => s.replayable).map((s) => s.id);
  // Exact match only: an unknown id is reported, never substituted with a near match.
  const entry = index.scenarios.find((s) => s.id === scenarioId);
  if (!entry) return { ok: false, known, fixturesAvailable: index.available };
  if (!entry.replayable) {
    return { ok: false, known, fixturesAvailable: index.available, notReplayable: { id: entry.id, reason: entry.reason ?? "not a replayable run" } };
  }

  let data;
  try {
    data = loadScenarioFile(repoPath("fixtures", entry.file));
  } catch (e) {
    // A malformed or vanished file is reported as not replayable (with the parser's reason), never guessed.
    if (e instanceof FixtureFormatError || (e as NodeJS.ErrnoException)?.code === "ENOENT" || e instanceof SyntaxError) {
      return { ok: false, known, fixturesAvailable: index.available, notReplayable: { id: entry.id, reason: `fixtures/${entry.file}: ${(e as Error).message}` } };
    }
    throw e;
  }
  const run = await ctx.scenarios.createRun({
    scenarioId: data.id,
    title: data.title,
    description: data.description,
    seed: entry.seed,
    windowStartMs: data.windowStartMs,
    windowEndMs: data.windowEndMs,
    evaluationMs: data.evaluationMs,
    context: data.context,
    requests: data.requests,
    metrics: data.metrics,
    logs: data.logs,
    spans: data.spans,
    revisions: data.revisions,
  });
  const counts = {
    requestObservations: data.requests.length,
    metricSeries: data.metrics.length,
    logLines: data.logs.length,
    traceSpans: data.spans.length,
    configRevisions: data.revisions.length,
  };
  await ctx.audit.append({
    entityId: run.id,
    eventType: "scenario_replayed",
    actor,
    payload: { scenarioId: data.id, title: data.title, file: entry.file, part: entry.part, seed: entry.seed, counts },
  });

  const summary = healthSummary(await computeHealth(ctx, run));
  await ctx.audit.append({ entityId: run.id, eventType: "indicator_computed", actor: "platform", payload: summary });
  return { ok: true, run, counts, summary };
}
