// Read helpers for the workspace pages (SLO, changes, topology, agent, audit, incidents).
// Server-only: every function reads stored state or fixtures through the existing server modules.

import { existsSync, readFileSync } from "node:fs";
import { cacheLife, io } from "next/cache";
import { cache } from "react";
import type { AutonomyLevel, RequestObservation } from "@ops/core";
import { getCtx } from "../context";
import { getIncidentCtx } from "../incidents/context";
import { repoPath } from "../paths";
import { isLiveFeed, readFixtureIndex } from "../scenarios";
import { buildRunView, type RunView } from "../view";

export type Loaded<T> = { ok: true; data: T } | { ok: false; error: string; hint: string };

const UNAVAILABLE = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "CONNECT_TIMEOUT", "CONNECTION_CLOSED", "ENOTFOUND"]);

/** Turns a failure into a message a person can act on, instead of a stack trace. */
export function explain(err: unknown): { error: string; hint: string } {
  const code = (err as { code?: string })?.code ?? "";
  const msg = err instanceof Error ? err.message : String(err);
  if (UNAVAILABLE.has(code) || /ECONNREFUSED|connect/i.test(msg)) {
    return { error: "The state store is unreachable", hint: "Start Postgres with pnpm db:up, then reload this page. Nothing was changed." };
  }
  if (/DATABASE_URL/.test(msg)) return { error: "No database is configured", hint: "Copy .env.example to .env at the repository root and set DATABASE_URL." };
  return { error: "This view could not be built", hint: msg.slice(0, 240) };
}

/** Runs a page loader at request time (never in the static shell) and turns failures into a readable state. */
export async function attempt<T>(fn: () => Promise<T>): Promise<Loaded<T>> {
  await io();
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    console.error("[pages]", err);
    return { ok: false, ...explain(err) };
  }
}

/** Whether an id names a replayable scenario or a live feed in the catalog (exact match; R8-72H and missing advanced fixtures are not). */
export function isKnownScenario(id: string): boolean {
  return readFixtureIndex().scenarios.some((x) => x.id === id && (x.replayable !== false || x.live === true));
}

/**
 * The scenario named by ?s= (upper-cased). With no ?s= it is the first scenario in the replay catalog. An id the
 * catalog does not hold is returned as given, never replaced with another one: the loaders then return their
 * not-found result (Section 8: an unknown identifier is never guessed).
 */
export function scenarioFrom(sp: Record<string, string | string[] | undefined>): string {
  const raw = Array.isArray(sp.s) ? sp.s[0] : sp.s;
  // No ?s=: the live feed when there is one (real traffic first; replays are opened from the Replay menu).
  if (raw === undefined || raw.trim() === "") {
    const all = readFixtureIndex().scenarios;
    return all.find((x) => x.live)?.id ?? all[0]?.id ?? "A";
  }
  return raw.trim().toUpperCase();
}

export const param = (sp: Record<string, string | string[] | undefined>, k: string) => {
  const v = sp[k];
  return Array.isArray(v) ? v[0] : v;
};

/**
 * The run view of a scenario's latest replay, gated at the server's configured autonomy and kill switch (or the
 * given ones). A stored run never changes (its observations are written once, in one transaction), so the view
 * is a pure function of (run id, config version, autonomy, kill switch) with fixture telemetry; it is cached
 * across requests under exactly that key. The run id and config version are read fresh on every call, so a
 * replay or a policy save is picked up on the next request. The scenario tabs (latest run per scenario)
 * are recomputed every time. Incident lifecycle status is not part of the view: callers read it live.
 */
export const runView = cache(async (scenarioId: string, autonomyArg?: AutonomyLevel, killSwitchArg?: boolean): Promise<RunView | null> => {
  // Not in the replay catalog: not found (no replay is attempted, no other scenario substituted).
  if (!isKnownScenario(scenarioId)) return null;
  const [{ runs, version }, settings] = await Promise.all([cacheKeys(), autonomyArg ? null : gateSettings()]);
  const autonomy = autonomyArg ?? settings!.autonomy;
  const killSwitch = killSwitchArg ?? settings?.killSwitch ?? false;
  const run = runs.find((r) => r.scenarioId === scenarioId);
  const ctx = await getCtx();
  // Never played: buildRunView replays the fixture into the store; the next request finds the run and caches.
  // Live telemetry (TELEMETRY_ADAPTER=live) is not immutable: an outage or recovery must show, so the view is
  // rebuilt every time (the run analysis underneath keeps its own short live TTL).
  if (!run || ctx.telemetry.name === "live") return buildRunView(ctx, scenarioId, autonomy, { killSwitch });
  const v = await storedRunView(scenarioId, run.id, version, autonomy, killSwitch);
  if (!v) return null;
  const latest = new Map<string, string>();
  for (const r of runs) if (!latest.has(r.scenarioId)) latest.set(r.scenarioId, r.id);
  return { ...v, scenarios: v.scenarios.map((s) => ({ ...s, runId: latest.get(s.id) ?? null })) };
});

/** The server's configured autonomy + kill switch, as the action route gates them; L2 when settings can't be read. */
const gateSettings = cache(async (): Promise<{ autonomy: AutonomyLevel; killSwitch: boolean }> => {
  try {
    const s = await (await getIncidentCtx()).settings.get();
    return { autonomy: s.autonomy, killSwitch: s.killSwitch };
  } catch (err) {
    console.error("[pages] settings unavailable, gating at L2", err);
    return { autonomy: "L2", killSwitch: false };
  }
});

/** Latest runs + config version, read once per request (the incidents list asks for eight views at once). */
const cacheKeys = cache(async () => {
  const ctx = await getCtx();
  const [runs, { version }] = await Promise.all([ctx.scenarios.latestPerScenario(), ctx.config.current()]);
  return { runs, version };
});

async function storedRunView(
  scenarioId: string,
  runId: string,
  configVersion: number,
  autonomy: AutonomyLevel,
  killSwitch: boolean,
): Promise<RunView | null> {
  "use cache";
  const v = await buildRunView(await getCtx(), scenarioId, autonomy, { killSwitch });
  // A replay or config save landed between the key read and the build: serve it, but don't keep it under this key.
  if (!v || v.run.id !== runId || v.health.configVersion !== configVersion) cacheLife("seconds");
  // A live feed publishes a new run every 30 s: keep each snapshot's view briefly instead of forever.
  else if (isLiveFeed(scenarioId)) cacheLife("minutes");
  else cacheLife("max");
  return v;
}

/* ---------------- stored request rows, memoised per run (runs are immutable) ---------------- */
const g = globalThis as unknown as { __pagesRows?: Map<string, Promise<RequestObservation[]>> };
export function requestsOf(runId: string): Promise<RequestObservation[]> {
  g.__pagesRows ??= new Map();
  let p = g.__pagesRows.get(runId);
  if (!p) {
    p = getCtx().then((ctx) => ctx.observations.requests(runId));
    p.catch(() => g.__pagesRows?.delete(runId));
    if (g.__pagesRows.size > 24) g.__pagesRows.clear();
    g.__pagesRows.set(runId, p);
  }
  return p;
}

/* ---------------- advanced fixtures (Q, R…) ---------------- */
export interface AdvancedEntry {
  id: string;
  title: string;
  file: string;
  expected?: string;
}
export function readAdvancedIndex(): AdvancedEntry[] {
  const path = repoPath("fixtures/advanced/index.json");
  if (!existsSync(path)) return [];
  try {
    const doc = JSON.parse(readFileSync(path, "utf-8"));
    return (doc.scenarios ?? []) as AdvancedEntry[];
  } catch {
    return [];
  }
}
