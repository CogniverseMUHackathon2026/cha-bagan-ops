// Read helpers for the workspace pages (SLO, changes, topology, agent, audit, incidents).
// Server-only: every function reads stored state or fixtures through the existing server modules.

import { existsSync, readFileSync } from "node:fs";
import { io } from "next/cache";
import { cache } from "react";
import type { RequestObservation } from "@ops/core";
import { getCtx } from "../context";
import { repoPath } from "../paths";
import { readFixtureIndex } from "../scenarios";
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

/** The scenario named by ?s=, validated against the fixture index (never a near match). */
export function scenarioFrom(sp: Record<string, string | string[] | undefined>): string {
  const raw = sp.s;
  const s = (Array.isArray(raw) ? raw[0] : raw ?? "A").toUpperCase();
  const ids = readFixtureIndex().scenarios.map((x) => x.id);
  return ids.includes(s) ? s : (ids[0] ?? "A");
}

export const param = (sp: Record<string, string | string[] | undefined>, k: string) => {
  const v = sp[k];
  return Array.isArray(v) ? v[0] : v;
};

/** One run view per scenario per request (React cache dedupes across components). */
export const runView = cache(async (scenarioId: string): Promise<RunView | null> => {
  const ctx = await getCtx();
  return buildRunView(ctx, scenarioId, "L2");
});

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
