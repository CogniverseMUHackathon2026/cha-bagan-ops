// Feature 2: background incident detection.
//  - The worker's detection pass runs every DETECT_MS (default 10 s, 0 off), never throws (a failed pass is logged
//    and retried), and logs what it created with the telemetry mode.
//  - The detection itself is the API's own triage (triageRecentRuns): a run that burns budget opens one incident whose
//    incident_detected event records who detected it (the worker in the background) and whether the telemetry was a
//    replay ("fixture") or live; the same run detected again, or by two detectors at once, opens no second incident;
//    a healthy run opens none.
// Runs against an in-memory IncidentCtx (no Postgres): the analysis comes from the analysis cache.

import { describe, expect, it } from "vitest";
import type { IncidentEvent } from "@ops/core";
import { detectIfDue, detectionIntervalMs, newDetectionState, type DetectionDeps } from "../../apps/worker/src/detection";
import type { IncidentCtx } from "../../apps/web/src/server/incidents/context";
import { triageRecentRuns } from "../../apps/web/src/server/incidents/service";

/* eslint-disable @typescript-eslint/no-explicit-any */

describe("worker detection schedule", () => {
  it("DETECT_MS: 10 s by default, 0 (or nonsense) turns it off", () => {
    expect(detectionIntervalMs({})).toBe(10_000);
    expect(detectionIntervalMs({ DETECT_MS: "2500" })).toBe(2500);
    expect(detectionIntervalMs({ DETECT_MS: "0" })).toBe(0);
    expect(detectionIntervalMs({ DETECT_MS: "soon" })).toBe(0);
  });

  function deps(triage: DetectionDeps["triage"]) {
    let now = 1_000_000;
    const logs: [string, Record<string, unknown> | undefined][] = [];
    const d: DetectionDeps = { triage, mode: async () => "fixture", now: () => now, log: (m, x) => logs.push([m, x]) };
    return { d, logs, advance: (ms: number) => (now += ms) };
  }

  it("runs when due, not again inside the interval, again after it; logs what it created", async () => {
    let calls = 0;
    const { d, logs, advance } = deps(async () => (++calls === 1 ? ["INC-001"] : []));
    const st = newDetectionState();
    expect(await detectIfDue(d, st, 10_000)).toEqual(["INC-001"]);
    expect(await detectIfDue(d, st, 10_000)).toEqual([]);
    expect(calls).toBe(1);
    advance(10_000);
    await detectIfDue(d, st, 10_000);
    expect(calls).toBe(2);
    expect(logs).toContainEqual(["incidents_detected", { incidents: ["INC-001"], telemetryMode: "fixture", detectedBy: "worker" }]);
    expect(st).toMatchObject({ runs: 2, created: 1, lastError: null });
  });

  it("off at 0: never triages", async () => {
    let calls = 0;
    const { d } = deps(async () => (calls++, []));
    await detectIfDue(d, newDetectionState(), 0);
    expect(calls).toBe(0);
  });

  it("a failed pass is logged and retried later; it never throws into the worker loop", async () => {
    let fail = true;
    const { d, logs, advance } = deps(async () => {
      if (fail) throw new Error("ECONNREFUSED");
      return ["INC-002"];
    });
    const st = newDetectionState();
    await expect(detectIfDue(d, st, 1000)).resolves.toEqual([]);
    expect(st.lastError).toBe("ECONNREFUSED");
    expect(logs[0][0]).toBe("detection_error");
    fail = false;
    advance(1000);
    expect(await detectIfDue(d, st, 1000)).toEqual(["INC-002"]);
    expect(st.lastError).toBeNull();
  });
});

// ---------- the triage the worker runs ----------

const VERSION = "cfg-detect";
const burning = (scenarioId: string) => ({
  health: { edge: { decision: "page" } },
  attribution: {
    kind: "none",
    summary: "no change explains it",
    cause: null,
    candidates: [],
    unknowns: [],
    ruledOut: [],
    missingEvidence: ["a change that explains the mechanism"],
    evidence: { metrics: [], logs: [], spans: [] },
    mechanism: null,
  },
  failingService: "payments-api",
  blast: { userVisible: { errorRate: 0.142, bad: 4260, total: 30000 }, subset: null },
  severity: { severity: "SEV-1", reason: "14% of payments fail" },
  indicator: { scenarioId },
});
const healthy = { ...burning("Z"), health: { edge: { decision: "none" } } };

function stubAnalysis(runId: string, mode: "fixture" | "live", a: unknown) {
  const g = globalThis as any;
  g.__opsAnalysisV3 ??= new Map();
  g.__opsAnalysisV3.set(`${runId}@${VERSION}@${mode}`, { p: Promise.resolve(a), expiresAtMs: Number.POSITIVE_INFINITY });
}

/** An incident store that, like PgIncidentStore, keeps one incident per run. */
function fakeCtx(mode: "fixture" | "live", runs: { id: string; scenarioId: string }[]) {
  const byRun = new Map<string, { id: string; events: IncidentEvent[] }>();
  const triaged = new Map<string, string>();
  let n = 0;
  let creates = 0;
  const ctx = {
    telemetry: { name: mode },
    config: { current: async () => ({ version: VERSION }) },
    corrections: { list: async () => [] },
    scenarios: { getRun: async (id: string) => ({ ...runs.find((r) => r.id === id)!, evaluationMs: Date.parse("2026-12-03T02:00:00+06:00"), startedAtMs: Date.now() }) },
    incidents: {
      latestUntriagedPerScenario: async () => runs.filter((r) => !byRun.has(r.id) && !triaged.has(r.id)).map((r) => r.id),
      getByRun: async (runId: string) => (byRun.has(runId) ? { id: byRun.get(runId)!.id } : null),
      recordTriage: async (runId: string, decision: string) => void triaged.set(runId, decision),
      nextNumber: async () => ++n,
      create: async (init: any, events: IncidentEvent[]) => {
        creates++;
        if (byRun.has(init.runId)) return { row: { id: byRun.get(init.runId)!.id }, created: false };
        byRun.set(init.runId, { id: init.id, events });
        return { row: { id: init.id }, created: true };
      },
    },
  } as unknown as IncidentCtx;
  return { ctx, byRun, triaged, creates: () => creates };
}

describe("background detection opens incidents with the API's triage", () => {
  it("a burning run opens one incident; incident_detected says the worker found it and the telemetry was a replay", async () => {
    stubAnalysis("RUN-D1", "fixture", burning("A"));
    const f = fakeCtx("fixture", [{ id: "RUN-D1", scenarioId: "A" }]);
    const created = await triageRecentRuns(f.ctx, 6, "worker");
    expect(created).toHaveLength(1);
    const detected = f.byRun.get("RUN-D1")!.events.find((e) => e.type === "incident_detected")!;
    expect(detected.payload).toMatchObject({ detectedBy: "worker", telemetryMode: "fixture", runId: "RUN-D1", scenarioId: "A" });
    expect(String(detected.payload.modeLabel)).toMatch(/Replay of scenario A \(fixture telemetry\)/);
  });

  it("live telemetry is labelled live, never as a replay", async () => {
    stubAnalysis("RUN-D2", "live", burning("A"));
    const f = fakeCtx("live", [{ id: "RUN-D2", scenarioId: "A" }]);
    await triageRecentRuns(f.ctx, 6, "worker");
    const detected = f.byRun.get("RUN-D2")!.events.find((e) => e.type === "incident_detected")!;
    expect(detected.payload).toMatchObject({ telemetryMode: "live" });
    expect(String(detected.payload.modeLabel)).toMatch(/^Live telemetry/);
  });

  it("detecting the same run again opens no second incident", async () => {
    stubAnalysis("RUN-D3", "fixture", burning("B"));
    const f = fakeCtx("fixture", [{ id: "RUN-D3", scenarioId: "B" }]);
    expect(await triageRecentRuns(f.ctx, 6, "worker")).toHaveLength(1);
    expect(await triageRecentRuns(f.ctx, 6, "worker")).toHaveLength(0);
    expect(await triageRecentRuns(f.ctx, 6, "request")).toHaveLength(0);
    expect(f.byRun.size).toBe(1);
  });

  it("two detectors racing on one run (worker + a page request) open one incident", async () => {
    stubAnalysis("RUN-D4", "fixture", burning("C"));
    const f = fakeCtx("fixture", [{ id: "RUN-D4", scenarioId: "C" }]);
    const [a, b] = await Promise.all([triageRecentRuns(f.ctx, 6, "worker"), triageRecentRuns(f.ctx, 6, "request")]);
    expect(new Set([...a, ...b]).size).toBe(1); // both may report the one incident they share
    expect(f.byRun.size).toBe(1);
    expect(f.creates()).toBe(1);
  });

  it("a healthy run opens no incident (recorded as no_incident)", async () => {
    stubAnalysis("RUN-D5", "fixture", healthy);
    const f = fakeCtx("fixture", [{ id: "RUN-D5", scenarioId: "Z" }]);
    expect(await triageRecentRuns(f.ctx, 6, "worker")).toEqual([]);
    expect(f.triaged.get("RUN-D5")).toBe("no_incident");
    expect(f.byRun.size).toBe(0);
  });
});
