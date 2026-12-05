// What a scenario id (?s=, or /incidents/<id>) names, and the one message every page shows when it names no
// replayable run: an id the catalog does not hold, a catalog entry that is a data set rather than a run (R8-72H),
// a Part II scenario whose fixture is not generated, or a live feed that has not published yet. Pure: it reads
// only the catalog it is given (readFixtureIndex() on the server), so the wording is the same on every page.

import type { FixtureEntry, FixtureIndex } from "../scenarios";

export type ScenarioState =
  | { kind: "replay"; id: string; entry: FixtureEntry }
  | { kind: "live"; id: string; entry: FixtureEntry }
  | { kind: "not-replayable"; id: string; entry: FixtureEntry }
  | { kind: "unknown"; id: string };

/** Exact match only: an unknown id is reported, never replaced with a near match. */
export function scenarioState(index: Pick<FixtureIndex, "scenarios">, id: string): ScenarioState {
  const entry = index.scenarios.find((s) => s.id === id);
  if (!entry) return { kind: "unknown", id };
  if (entry.live) return { kind: "live", id, entry };
  if (entry.replayable) return { kind: "replay", id, entry };
  return { kind: "not-replayable", id, entry };
}

/** The sentence the overview has always shown for an id the catalog does not hold. */
export const unknownScenarioMessage = (id: string) => `Scenario "${id}" is not in the fixture index.`;

/** Catalog entries that are data sets, not runs: what they are and where the console uses them. */
const DATASETS: Record<string, { noun: string; usedAt: { href: string; label: string }[] }> = {
  "R8-72H": { noun: "a 72-hour SLO data set", usedAt: [{ href: "/reliability", label: "Open the 72-hour SLO (Reliability · R8)" }] },
};

export interface ScenarioNotice {
  /** "error" for an id that names nothing (or a replay that failed to load); "info" for a known id with no run. */
  tone: "error" | "info";
  title: string;
  detail: string;
  links: { href: string; label: string }[];
}

/**
 * Why a page has no run to show for this id. `hrefFor(id)` is the same page for another scenario (so the way out
 * stays on the page the person is on); `fallbackId` is the scenario offered instead (the first replayable one).
 */
export function scenarioNotice(state: ScenarioState, hrefFor: (id: string) => string, fallbackId = "A"): ScenarioNotice {
  const other = state.id === fallbackId ? [] : [{ href: hrefFor(fallbackId), label: `Open scenario ${fallbackId}` }];
  switch (state.kind) {
    case "unknown":
      return {
        tone: "error",
        title: unknownScenarioMessage(state.id),
        detail:
          "Scenario ids are matched exactly and never guessed. Pick one from the scenario menu; if the catalog is empty, generate fixtures with pnpm fixtures (and pnpm fixtures:advanced for I–R).",
        links: other,
      };
    case "not-replayable": {
      const ds = DATASETS[state.id];
      const reason = state.entry.reason ?? "It has no run window to replay.";
      if (ds) {
        return {
          tone: "info",
          title: `${state.id} is ${ds.noun}, not a replayable incident scenario.`,
          detail: `${state.entry.title}: ${reason}`,
          links: [...ds.usedAt, ...other],
        };
      }
      return { tone: "info", title: `Scenario ${state.id} (${state.entry.title}) cannot be replayed yet.`, detail: reason, links: other };
    }
    case "live":
      return {
        tone: "info",
        title: `Live feed ${state.id} has not published a snapshot yet.`,
        detail:
          state.entry.note ?? "Start the demo mesh with pnpm mesh; it posts a snapshot of real traffic to POST /api/live/runs every 30 s.",
        links: other,
      };
    case "replay":
      return {
        tone: "error",
        title: `Replay ${state.id} could not be loaded`,
        detail: `The fixture for this scenario (fixtures/${state.entry.file}) is missing or unreadable. Regenerate fixtures, then reload.`,
        links: other,
      };
  }
}

/** The first scenario that can be replayed (what a page with no ?s= shows), else "A". */
export function firstReplayable(index: Pick<FixtureIndex, "scenarios">): string {
  return index.scenarios.find((s) => s.replayable)?.id ?? "A";
}

/**
 * /incidents/<id>: an incident id as the API returns it (INC-482, digits only) names that incident; anything else
 * names a scenario, with an optional INC- prefix (INC-A and A both name scenario A's incident, as before).
 */
export function incidentRoute(raw: string): { kind: "incident"; id: string } | { kind: "scenario"; id: string } {
  const id = raw.trim().toUpperCase();
  if (/^INC-\d+$/.test(id)) return { kind: "incident", id };
  return { kind: "scenario", id: id.replace(/^INC-/, "") };
}
