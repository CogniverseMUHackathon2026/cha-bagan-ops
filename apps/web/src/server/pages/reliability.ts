// Reliability workspace loaders. Heavy, file-only computations (R8 over 72 h, scenarios M/N/O, calibration over
// the replays the judges' ground-truth file names) run inside "use cache" scopes keyed by the platform policy and the fixture files' mtimes, so a
// regenerated fixture or a saved policy recomputes and nothing else does. The post-incident review reads the
// event-sourced incident store (read only) and is never cached.

import { existsSync, readFileSync, statSync } from "node:fs";
import { cacheLife } from "next/cache";
import { generatePostIncidentReview, reviewEventsFrom, type PlatformConfig, type PostIncidentReview } from "@ops/core";
import { getCtx } from "../context";
import { getIncidentCtx } from "../incidents/context";
import { loadIncident } from "../incidents/service";
import { repoPath, repoRoot } from "../paths";
import {
  computeAlertStorm,
  computeCalibration,
  computeFixtureReview,
  computeGray,
  computeR8,
  computeStorm,
  groundTruthPath,
} from "./reliability-compute";

export interface PolicySource {
  config: PlatformConfig;
  version: number | null;
  label: string;
}

/** The stored platform policy (what every other page uses); config/platform.json when the store is down. */
async function policy(): Promise<PolicySource> {
  try {
    const ctx = await getCtx();
    const { version, config } = await ctx.config.current();
    return { config, version, label: `policy v${version}` };
  } catch (err) {
    console.error("[reliability] stored policy unavailable, using config/platform.json", err);
    const config = JSON.parse(readFileSync(repoPath("config/platform.json"), "utf-8")) as PlatformConfig;
    return { config, version: null, label: "config/platform.json" };
  }
}

/** Cache stamp for a set of fixture files: their modification times (a regenerated fixture recomputes). */
function stamp(...rel: string[]): string {
  return rel.map((r) => (existsSync(repoPath(r)) ? Math.round(statSync(repoPath(r)).mtimeMs) : "missing")).join(":");
}

function scenarioFiles(ids: string[]): string[] {
  const files: string[] = [];
  for (const idx of ["fixtures/advanced/index.json", "fixtures/index.json"]) {
    if (!existsSync(repoPath(idx))) continue;
    files.push(idx);
    const doc = JSON.parse(readFileSync(repoPath(idx), "utf-8")) as { scenarios?: { id: string; file: string }[] };
    for (const s of doc.scenarios ?? []) if (ids.includes(s.id)) files.push(`fixtures/${s.file}`);
  }
  return files;
}

/* ---------------- cached computations (inputs are files + the policy) ---------------- */

async function r8Cached(config: PlatformConfig, key: string) {
  "use cache";
  cacheLife("max");
  void key;
  return computeR8(repoRoot(), config);
}

async function stormCached(config: PlatformConfig, key: string) {
  "use cache";
  cacheLife("max");
  void key;
  return computeStorm(repoRoot(), config);
}

async function grayCached(config: PlatformConfig, key: string) {
  "use cache";
  cacheLife("max");
  void key;
  return computeGray(repoRoot(), config);
}

async function alertStormCached(config: PlatformConfig, key: string) {
  "use cache";
  cacheLife("max");
  void key;
  return computeAlertStorm(repoRoot(), config);
}

async function calibrationCached(config: PlatformConfig, truthPath: string | null, key: string) {
  "use cache";
  cacheLife("max");
  void key;
  return computeCalibration(repoRoot(), config, truthPath);
}

/**
 * Cache stamp for calibration: the judges' ground-truth file and the fixtures it names (a new or edited file, or a
 * regenerated fixture, recomputes). Unreadable files stamp as such; computeCalibration reports why.
 */
function calibrationStamp(truthPath: string | null): string {
  if (!truthPath) return "no-truth";
  if (!existsSync(truthPath)) return `${truthPath}:missing`;
  let ids: string[] = [];
  try {
    const raw = JSON.parse(readFileSync(truthPath, "utf-8")) as { truth?: { scenarioId?: unknown }[] } | { scenarioId?: unknown }[];
    const list = Array.isArray(raw) ? raw : (raw.truth ?? []);
    ids = Array.isArray(list) ? list.map((t) => String(t?.scenarioId ?? "")) : [];
  } catch {
    // malformed: the file's own mtime below still changes the key when it is fixed
  }
  return `${truthPath}:${Math.round(statSync(truthPath).mtimeMs)}:${stamp(...scenarioFiles(ids))}`;
}

async function fixtureReviewCached(config: PlatformConfig, key: string) {
  "use cache";
  cacheLife("max");
  void key;
  return computeFixtureReview(repoRoot(), config, "A");
}

/* ---------------- page loaders ---------------- */

export async function loadR8Tab() {
  const p = await policy();
  return { view: await r8Cached(p.config, stamp("fixtures/advanced/slo-72h.json")), policy: p.label };
}

export async function loadStormTab() {
  const p = await policy();
  return { view: await stormCached(p.config, stamp(...scenarioFiles(["M"]))), policy: p.label };
}

export async function loadGrayTab() {
  const p = await policy();
  return { view: await grayCached(p.config, stamp(...scenarioFiles(["N"]))), policy: p.label };
}

export async function loadAlertStormTab() {
  const p = await policy();
  return { view: await alertStormCached(p.config, stamp(...scenarioFiles(["O"]))), policy: p.label };
}

export interface ReviewSource {
  kind: "incident" | "replay";
  incidentId: string;
  scenarioId: string;
  status: string;
  resolvedCount: number;
  note: string | null;
}

/** The newest RESOLVED incident from the event-sourced store, reviewed from its own records (read only). */
async function reviewOfResolvedIncident(): Promise<{ review: PostIncidentReview; source: ReviewSource } | { review: null; note: string }> {
  try {
    const ctx = await getIncidentCtx();
    const resolved = await ctx.incidents.list({ status: "RESOLVED", limit: 50 });
    const row = resolved[0];
    if (!row) return { review: null, note: "No incident has been resolved yet, so the review below is generated from the replay of scenario A." };
    const l = await loadIncident(ctx, row.id);
    const a = l.analysis;
    const edge = a.health.edge;
    const v = l.state.processing.verification;
    const review = generatePostIncidentReview({
      incidentId: row.id,
      title: a.run.title,
      service: row.service ?? undefined,
      events: reviewEventsFrom(l.events),
      attribution: a.attribution,
      slo: {
        decision: edge.decision,
        firingTier: edge.firing?.tier ?? null,
        burnLong: edge.firing?.long.burn ?? null,
        burnShort: edge.firing?.short.burn ?? null,
        budgetConsumedFraction: l.state.decisions.closure?.budgetConsumedFraction ?? edge.budget.consumedFraction,
        objective: edge.policy.objective,
      },
      blast: a.blast,
      severity: a.severity,
      verification: v ? { causeRemoved: v.causeRemoved, symptomResolved: v.symptomResolved, recovered: v.recovered, heldForMs: v.heldForMs, reason: v.reason } : null,
      status: row.status,
    });
    return {
      review,
      source: { kind: "incident", incidentId: row.id, scenarioId: row.scenarioId, status: row.status, resolvedCount: resolved.length, note: null },
    };
  } catch (err) {
    console.error("[reliability] incident store unavailable for the review", err);
    return { review: null, note: "The incident store is unreachable, so the review below is generated from the replay of scenario A." };
  }
}

export async function loadReviewTab() {
  const p = await policy();
  const truthPath = groundTruthPath(repoRoot());
  const [calibration, live] = await Promise.all([calibrationCached(p.config, truthPath, calibrationStamp(truthPath)), reviewOfResolvedIncident()]);
  if (live.review) return { calibration, review: live.review, source: live.source, policy: p.label };
  const review = await fixtureReviewCached(p.config, stamp(...scenarioFiles(["A"])));
  const source: ReviewSource = { kind: "replay", incidentId: review?.incidentId ?? "REPLAY-A", scenarioId: "A", status: "replay", resolvedCount: 0, note: live.note };
  return { calibration, review, source, policy: p.label };
}
