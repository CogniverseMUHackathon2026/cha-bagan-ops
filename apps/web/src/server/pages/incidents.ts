// Incident list: one incident per replayed scenario run that shows a failure.
// Status is the real lifecycle status of the event-sourced incident API (the same record the detail page
// acts on), not something inferred from attribution; the analysis only fills in where the API says less.

import type { Severity } from "@ops/core";
import { getIncidentCtx } from "../incidents/context";
import { ensureIncidentForRun } from "../incidents/service";
import { readFixtureIndex } from "../scenarios";
import { getCtx } from "../context";
import { buildRunView, type RunView } from "../view";
import { runView } from "./data";

/** The API incident behind a replayed run: its id (INC-0xx) and lifecycle status. */
export type LiveIncident = { id: string; status: string } | null;

export interface IncidentStatus {
  label: string;
  tone: "ok" | "warn" | "info";
  /** resolved = closed after a verified fix; human = escalated, unproven or outside the mesh; active = the agent is on it. */
  key: "resolved" | "human" | "active";
}

const STAGES = ["Detected", "Attributed", "Planned", "Awaiting approval", "Executing", "Verifying", "Resolved"] as const;
/** Lifecycle status → stage, as on the incident page. */
const STATUS_STAGE: Record<string, number> = {
  DETECTED: 0,
  ATTRIBUTING: 0,
  ATTRIBUTED: 1,
  NEEDS_REVIEW: 1,
  PLANNING: 2,
  AWAITING_APPROVAL: 3,
  EXECUTING: 4,
  VERIFYING: 5,
  RESOLVED: 6,
  ESCALATED: 3,
};

/** Status pill for a run: the API lifecycle whenever there is a live incident; the analysis only when there is none. */
export function statusOf(v: RunView, live: LiveIncident): IncidentStatus {
  const att = v.attribution;
  if (live?.status === "RESOLVED") return { label: "Resolved", tone: "ok", key: "resolved" };
  if (live?.status === "ESCALATED") return { label: "Escalated to a human", tone: "warn", key: "human" };
  if (live?.status === "NEEDS_REVIEW" || att.status === "NEEDS_REVIEW") return { label: "Needs human review", tone: "warn", key: "human" };
  const firstGate = v.gates[0]?.decision;
  const derived = !v.plan ? 1 : firstGate?.outcome === "requires_approval" ? 3 : firstGate?.outcome === "execute" ? 4 : 2;
  const stage = live && live.status in STATUS_STAGE ? STATUS_STAGE[live.status] : derived;
  // A live PLANNING incident has a plan up for review (the detail page says "planning"), not yet a gate decision.
  const label = live?.status === "PLANNING" ? "Planning" : STAGES[stage];
  return { label, tone: "info", key: att.kind === "external" ? "human" : "active" };
}

/** Open (or reuse) the API incident for a run; null when the run opened none or the store is unavailable. */
export async function liveIncidentFor(runId: string, opts: { create?: boolean } = {}): Promise<LiveIncident> {
  try {
    const ctx = await getIncidentCtx();
    const row = opts.create === false ? await ctx.incidents.getByRun(runId) : (await ensureIncidentForRun(ctx, runId)).incident;
    return row ? { id: row.id, status: row.status } : null;
  } catch (err) {
    console.error("[incidents] lifecycle status unavailable for", runId, err);
    return null;
  }
}

/**
 * A live feed's newest incident with the view of the window it was opened on (that incident's own run, as
 * /incidents/INC-n shows it); null when the feed has opened none or the store is unavailable.
 */
async function latestLiveIncident(scenarioId: string): Promise<{ v: RunView; live: LiveIncident } | null> {
  try {
    const ictx = await getIncidentCtx();
    const [row] = await ictx.incidents.list({ scenarioId, limit: 1 });
    if (!row) return null;
    const ctx = await getCtx();
    const run = await ctx.scenarios.getRun(row.runId);
    if (!run) return null;
    const s = await ictx.settings.get().catch(() => null);
    const v = await buildRunView(ctx, scenarioId, s?.autonomy ?? "L2", { killSwitch: s?.killSwitch ?? false, run });
    return v ? { v, live: { id: row.id, status: row.status } } : null;
  } catch (err) {
    console.error("[incidents] newest live incident unavailable for", scenarioId, err);
    return null;
  }
}

export interface IncidentRow {
  id: string;
  /** Where the row opens: the scenario's incident (/incidents/A), or for a live feed the incident record itself. */
  href: string;
  title: string;
  summary: string;
  severity: Severity;
  severityReason: string;
  status: IncidentStatus;
  /** API incident id (INC-0xx) and raw lifecycle status; null when the incident API was unavailable. */
  incidentId: string | null;
  lifecycle: string | null;
  cause: { kind: "object"; objectKind: string; objectName: string; field: string; from: string; to: string; sha?: string } | { kind: "text"; text: string } | null;
  userErrorRate: number;
  userBad: number;
  userTotal: number;
  rawErrorRate: number;
  burn: number;
  threshold: number | null;
  decision: "page" | "ticket" | "none";
  startedMs: number;
  affected: number;
  series: number[];
  runId: string;
}

/**
 * A live feed's view (/incidents?s=LIVE): every incident the feed opened, newest first, each on the window it was
 * opened on. The recorded replay scenarios are not listed here; they are hidden, not deleted (the Replay menu and
 * /incidents without ?s= still show them).
 */
/** A live feed's list shows incidents opened in this window by default (older ones: ?all=1). */
export const LIVE_RECENT_MS = 60 * 60_000;

async function liveFeedViews(feedId: string, all: boolean, limit = 25): Promise<{ s: { id: string; title: string; live: true }; v: RunView | null; live: LiveIncident }[]> {
  const ictx = await getIncidentCtx();
  const since = Date.now() - LIVE_RECENT_MS;
  const records = (await ictx.incidents.list({ scenarioId: feedId, limit })).filter((r) => all || r.createdAtMs >= since);
  const ctx = await getCtx();
  const st = await ictx.settings.get().catch(() => null);
  return Promise.all(
    records.map(async (row) => {
      const s = { id: `${feedId}-${row.id.replace(/^INC-/, "")}`, title: feedId, live: true as const };
      try {
        const run = await ctx.scenarios.getRun(row.runId);
        const v = run ? await buildRunView(ctx, feedId, st?.autonomy ?? "L2", { killSwitch: st?.killSwitch ?? false, run }) : null;
        return { s, v, live: { id: row.id, status: row.status } };
      } catch {
        return { s, v: null, live: { id: row.id, status: row.status } };
      }
    }),
  );
}

export async function listIncidents(opts: { liveFeed?: string; all?: boolean } = {}): Promise<{ rows: IncidentRow[]; quiet: { id: string; title: string }[]; failed: { id: string; title: string }[] }> {
  const index = readFixtureIndex();
  // Sequential on first touch would replay 8 scenarios one by one; in parallel they share the DB pool.
  const views = opts.liveFeed ? await liveFeedViews(opts.liveFeed, opts.all === true) : await Promise.all(
    index.scenarios.filter((s) => s.replayable !== false || s.live).map(async (s) => {
      try {
        const v = await runView(s.id);
        if (!v) return { s, v, live: null };
        // Quiet windows open no incident: only look one up, so a page load doesn't re-triage them every time.
        const quiet = v.severity.severity === "NONE" || v.attribution.kind === "none";
        const live = await liveIncidentFor(v.run.id, { create: !quiet });
        // A live feed publishes a new window every 30 s: once it recovers, its newest window is quiet while the
        // incident it opened earlier is still the feed's incident (open or resolved). Show that incident, not a quiet window.
        if (!live && s.live) {
          const latest = await latestLiveIncident(s.id);
          if (latest) return { s, ...latest };
        }
        return { s, v, live };
      } catch {
        return { s, v: null, live: null };
      }
    }),
  );

  const rows: IncidentRow[] = [];
  const quiet: { id: string; title: string }[] = [];
  const failed: { id: string; title: string }[] = [];
  for (const { s, v, live } of views) {
    if (!v) {
      // A live feed that has not published yet is not a failure: there is simply nothing to show.
      if (!s.live) failed.push({ id: s.id, title: s.title });
      continue;
    }
    const a = v.attribution;
    if (!live && (v.severity.severity === "NONE" || a.kind === "none")) {
      quiet.push({ id: s.id, title: s.title });
      continue;
    }
    const e = v.health.edge;
    const status = statusOf(v, live);

    let cause: IncidentRow["cause"] = null;
    if (a.cause) {
      cause =
        a.cause.changeEvent.kind === "revision"
          ? {
              kind: "object",
              objectKind: a.cause.objectKind,
              objectName: a.cause.objectName,
              field: a.cause.field,
              from: a.cause.previousValue,
              to: a.cause.currentValue,
              sha: a.cause.changeEvent.commitSha,
            }
          : { kind: "text", text: `${a.cause.objectKind}/${a.cause.objectName} · ${a.cause.changeEvent.description}` };
    } else if (a.externalUpstream) {
      cause = { kind: "text", text: `Outside the mesh: ${a.externalUpstream}` };
    } else if (a.missingEvidence.length) {
      cause = { kind: "text", text: `Undetermined: ${a.missingEvidence[0]}` };
    }

    const tier = e.firing ?? e.tiers[0];
    rows.push({
      id: s.id,
      // A live feed's incident lives on a past window, so open the record by its id (the feed's newest window may be quiet).
      href: s.live && live ? `/incidents/${live.id}` : `/incidents/${s.id}`,
      title: v.run.title,
      summary: a.summary,
      severity: v.severity.severity,
      severityReason: v.severity.reason,
      status,
      incidentId: live?.id ?? null,
      lifecycle: live?.status ?? null,
      cause,
      userErrorRate: e.measured.errorRate,
      userBad: e.measured.bad,
      userTotal: e.measured.total,
      rawErrorRate: e.raw.errorRate,
      burn: tier ? Math.max(tier.long.burn, 0) : 0,
      threshold: tier?.threshold ?? null,
      decision: e.decision,
      startedMs: a.onsetMs ?? v.run.windowStartMs,
      affected: v.blast.affectedServices.length,
      series: v.series.map((p) => (p.userTotal ? p.userBad / p.userTotal : 0)),
      runId: v.run.id,
    });
  }
  const order: Record<string, number> = { "SEV-1": 0, "SEV-2": 1, UNATTRIBUTED: 2, "SEV-3": 3, NONE: 4 };
  // Open incidents first (worst first); resolved ones are history and sink to the bottom.
  const closed = (r: IncidentRow) => (r.status.key === "resolved" ? 1 : 0);
  rows.sort((x, y) => closed(x) - closed(y) || order[x.severity] - order[y.severity] || y.burn - x.burn);
  return { rows, quiet, failed };
}
