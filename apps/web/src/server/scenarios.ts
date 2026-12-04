// Scenario catalogue (from the generated fixtures) and replay into the store.

import { existsSync, readFileSync } from "node:fs";
import { loadScenarioFile } from "@ops/adapters";
import type { Ctx } from "./context";
import { computeHealth, healthSummary } from "./health";
import { repoPath } from "./paths";

export interface FixtureEntry {
  id: string;
  title: string;
  file: string;
  exercises: { requirements: string[]; decisions: string[] };
  counts: Record<string, number>;
}

export interface FixtureIndex {
  available: boolean;
  seed: number | null;
  scenarios: FixtureEntry[];
}

export function readFixtureIndex(): FixtureIndex {
  const path = repoPath("fixtures/index.json");
  if (!existsSync(path)) return { available: false, seed: null, scenarios: [] };
  const doc = JSON.parse(readFileSync(path, "utf-8"));
  return { available: true, seed: doc.seed ?? null, scenarios: doc.scenarios ?? [] };
}

export type PlayResult =
  | { ok: true; run: Awaited<ReturnType<Ctx["scenarios"]["createRun"]>>; counts: Record<string, number>; summary: ReturnType<typeof healthSummary> }
  | { ok: false; known: string[]; fixturesAvailable: boolean };

export async function playScenario(ctx: Ctx, scenarioId: string, actor: string): Promise<PlayResult> {
  const index = readFixtureIndex();
  // Exact match only: an unknown id is reported, never substituted with a near match.
  const entry = index.scenarios.find((s) => s.id === scenarioId);
  if (!entry) return { ok: false, known: index.scenarios.map((s) => s.id), fixturesAvailable: index.available };

  const data = loadScenarioFile(repoPath("fixtures", entry.file));
  const run = await ctx.scenarios.createRun({
    scenarioId: data.id,
    title: data.title,
    description: data.description,
    seed: index.seed,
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
    payload: { scenarioId: data.id, title: data.title, file: entry.file, seed: index.seed, counts },
  });

  const summary = healthSummary(await computeHealth(ctx, run));
  await ctx.audit.append({ entityId: run.id, eventType: "indicator_computed", actor: "platform", payload: summary });
  return { ok: true, run, counts, summary };
}
