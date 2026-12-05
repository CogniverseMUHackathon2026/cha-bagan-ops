// What a scenario id names on the console pages (apps/web/src/server/pages/scenario-state.ts), and the one state
// every page shows when it names no run. Regressions from the UI smoke test:
//  - /incidents/INC-482 (an id from GET /api/incidents) was read as scenario "482" ("not in the replay library");
//  - R8-72H (72 h SLO counters, not a run) was parsed as a scenario on /agent ("request_observations.columns
//    missing") and called a missing fixture on /changes and /topology, and "not in the fixture index" on /;
//  - an unknown ?s= was "not in the fixture index" on /, silently rendered on /slo, "fixture is missing" elsewhere;
//  - a live feed that has not published was "No fixture ... Regenerate fixtures".

import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureFormatError, loadScenarioFile } from "@ops/adapters";
import type { FixtureEntry } from "../../apps/web/src/server/scenarios";
import { readFixtureIndex } from "../../apps/web/src/server/scenarios";
import { firstReplayable, incidentRoute, scenarioNotice, scenarioState, unknownScenarioMessage } from "../../apps/web/src/server/pages/scenario-state";
import { repo } from "../helpers";

const entry = (id: string, over: Partial<FixtureEntry> = {}): FixtureEntry => ({
  id,
  title: `Scenario ${id}`,
  file: `scenario-${id}.compact.json`,
  exercises: { requirements: [], decisions: [] },
  counts: {},
  part: "I",
  replayable: true,
  seed: 1,
  ...over,
});

const R8 = entry("R8-72H", {
  title: "72 h SLO counters",
  file: "advanced/slo-72h.json",
  part: "II",
  replayable: false,
  reason: "72 h of 1-minute aggregate counters (edge, latency histogram, per-merchant), not request observations: it has no run window to replay.",
});
const LIVE = entry("LIVE", { title: "Live demo mesh", file: "", part: "live", live: true, replayable: false, note: "Start the demo mesh with `pnpm mesh`." });
const P = entry("P", { part: "II", replayable: false, reason: "fixtures/advanced/ is not generated (it is gitignored); run: pnpm fixtures:advanced" });
const INDEX = { scenarios: [entry("A"), entry("B"), P, R8, LIVE] };
const href = (id: string) => `/topology?s=${id}`;

describe("incidentRoute: /incidents/<id> takes a scenario id or an incident id", () => {
  it("an incident id as the API returns it names that incident", () => {
    expect(incidentRoute("INC-482")).toEqual({ kind: "incident", id: "INC-482" });
    expect(incidentRoute("inc-7")).toEqual({ kind: "incident", id: "INC-7" });
  });
  it("anything else names a scenario, with or without the INC- prefix (unchanged behaviour)", () => {
    expect(incidentRoute("A")).toEqual({ kind: "scenario", id: "A" });
    expect(incidentRoute("INC-A")).toEqual({ kind: "scenario", id: "A" });
    expect(incidentRoute("r8-72h")).toEqual({ kind: "scenario", id: "R8-72H" });
    expect(incidentRoute("LIVE")).toEqual({ kind: "scenario", id: "LIVE" });
    expect(incidentRoute("INC-482X")).toEqual({ kind: "scenario", id: "482X" });
  });
});

describe("scenarioState: exact match against the catalog, never a near match", () => {
  it("classifies replayable, live, not-replayable and unknown ids", () => {
    expect(scenarioState(INDEX, "A").kind).toBe("replay");
    expect(scenarioState(INDEX, "LIVE").kind).toBe("live");
    expect(scenarioState(INDEX, "R8-72H").kind).toBe("not-replayable");
    expect(scenarioState(INDEX, "P").kind).toBe("not-replayable");
    expect(scenarioState(INDEX, "ZZZ").kind).toBe("unknown");
    expect(scenarioState(INDEX, "a").kind).toBe("unknown");
  });
  it("firstReplayable skips entries that are not runs", () => {
    expect(firstReplayable({ scenarios: [R8, LIVE, entry("C")] })).toBe("C");
    expect(firstReplayable({ scenarios: [] })).toBe("A");
  });
});

describe("scenarioNotice: one message per state, on every page", () => {
  it("an unknown id is 'not in the fixture index' (the overview's sentence), offering the first scenario on the same page", () => {
    const n = scenarioNotice(scenarioState(INDEX, "ZZZ"), href);
    expect(n.tone).toBe("error");
    expect(n.title).toBe(unknownScenarioMessage("ZZZ"));
    expect(n.title).toBe('Scenario "ZZZ" is not in the fixture index.');
    expect(n.detail).not.toMatch(/fixture (for this scenario )?is missing/);
    expect(n.links).toEqual([{ href: "/topology?s=A", label: "Open scenario A" }]);
  });

  it("R8-72H is a 72-hour SLO data set, not a replayable scenario, and links to where it is used", () => {
    const n = scenarioNotice(scenarioState(INDEX, "R8-72H"), href);
    expect(n.tone).toBe("info");
    expect(n.title).toBe("R8-72H is a 72-hour SLO data set, not a replayable incident scenario.");
    expect(n.detail).toContain("72 h SLO counters");
    expect(n.detail).toContain("not request observations");
    expect(n.title + n.detail).not.toMatch(/missing|not in the fixture index/);
    expect(n.links.map((l) => l.href)).toEqual(["/reliability", "/topology?s=A"]);
  });

  it("a Part II scenario whose fixture is not generated says so, with the catalog's reason", () => {
    const n = scenarioNotice(scenarioState(INDEX, "P"), href);
    expect(n.title).toBe("Scenario P (Scenario P) cannot be replayed yet.");
    expect(n.detail).toContain("pnpm fixtures:advanced");
  });

  it("a live feed with no run says to start the demo mesh, never to regenerate fixtures", () => {
    const n = scenarioNotice(scenarioState(INDEX, "LIVE"), href);
    expect(n.tone).toBe("info");
    expect(n.title).toBe("Live feed LIVE has not published a snapshot yet.");
    expect(n.detail).toContain("pnpm mesh");
    expect(n.title + n.detail).not.toMatch(/regenerate|fixture/i);
  });

  it("a replayable scenario that failed to load names its fixture file", () => {
    const n = scenarioNotice(scenarioState(INDEX, "B"), href);
    expect(n.title).toBe("Replay B could not be loaded");
    expect(n.detail).toContain("fixtures/scenario-B.compact.json");
  });

  it("does not offer the fallback scenario on its own page", () => {
    expect(scenarioNotice(scenarioState(INDEX, "ZZZ"), href, "ZZZ").links).toEqual([]);
  });
});

// The real catalog: R8-72H is listed but is not a replayable run, and its file is not a scenario file (why the agent
// page must not parse it). Skips when the advanced fixtures are not generated.
const SLO_72H = repo("fixtures/advanced/slo-72h.json");
describe.skipIf(!existsSync(SLO_72H))("R8-72H in the generated catalog", () => {
  it("is listed as not replayable, with the reason, and is classified as such", () => {
    const index = readFixtureIndex();
    const r8 = index.scenarios.find((s) => s.id === "R8-72H");
    expect(r8?.replayable).toBe(false);
    expect(r8?.reason).toMatch(/not request observations/);
    expect(scenarioState(index, "R8-72H").kind).toBe("not-replayable");
  });
  it("its file has no request observations, so parsing it as a scenario fails", () => {
    expect(() => loadScenarioFile(SLO_72H)).toThrow(FixtureFormatError);
  });
});
