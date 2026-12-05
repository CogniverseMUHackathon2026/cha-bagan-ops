// API parity for the Part II scenarios K, M, N, O (Section 21, Part II §17 errata). The incident API builds every
// incident from the core analysis chain (server/incidents/analysis.ts runs analysisPipeline; service.ts persists
// and serves its state). These tests run that same chain on the fixtures and assert it carries what
// scripts/check-advanced.ts proves with the standalone core functions:
//   K  every change source searched is listed (empty Git repositories with 0 results);
//   M  a fix already applied in the window: "cause removed, symptom persists", a HELD load-shedding step, no loop;
//   N  the latency SLI fires while availability does not; blast radius limited to the slow routes; slow pods named;
//   O  the alert storm grouped into ONE incident rooted at the attributed upstream.
// Expected values are derived from the records (as check-advanced does), never typed in per scenario.

import { describe, expect, it } from "vitest";
import {
  alertsFromMetrics,
  analysisPipeline,
  analyzeIncident,
  assignSeverity,
  factsFromRawContext,
  type AnalysisInput,
} from "@ops/core";
import type { ScenarioData } from "@ops/adapters";
import { config, scenario, steppingClock } from "../helpers";

const inputOf = (s: ScenarioData): AnalysisInput => ({
  windowStartMs: s.windowStartMs,
  windowEndMs: s.windowEndMs,
  evaluationMs: s.evaluationMs,
  requests: s.requests,
  metrics: s.metrics,
  logs: s.logs,
  spans: s.spans,
  revisions: s.revisions,
  context: s.context,
  config,
});

/** The chain exactly as the run analysis (server/incidents/analysis.ts) runs it. */
const analyse = (id: string) => {
  const s = scenario(id);
  const r = analysisPipeline().run(inputOf(s), steppingClock(s.evaluationMs));
  expect(r.stoppedAt).toBeNull();
  return { s, st: r.state };
};

describe("API parity: the analysis chain carries the Part II findings", () => {
  it("K: every declared change source is listed as searched, empty Git repositories with 0 results", () => {
    const { s, st } = analyse("K");
    const declared = factsFromRawContext(s.context).changeSources ?? [];
    const searched = st.attribution!.sourcesSearched;
    expect(declared.length).toBeGreaterThan(0);
    for (const d of declared) expect(searched.some((x) => x.source === d.source && x.name === d.name)).toBe(true);
    expect(searched.length).toBeGreaterThanOrEqual(declared.length);
    const git = searched.filter((x) => x.source === "git");
    expect(git.length).toBeGreaterThan(0);
    for (const g of git) expect(g.returned).toBe(s.revisions.filter((r) => r.source === "git" && r.repository === g.name).length);
    // The cause is the out-of-Git change whose new value equals the saturated limit.
    const limit = s.metrics.find((m) => m.labels.pool_max !== undefined && m.value >= Number(m.labels.pool_max))!;
    const expected = s.revisions.find((r) => r.currentValue === limit.labels.pool_max)!;
    expect(expected.source).not.toBe("git");
    expect(st.attribution!.kind).toBe("attributed");
    expect(st.attribution!.cause?.changeEvent.kind === "revision" && st.attribution!.cause.changeEvent.revisionId).toBe(expected.id);
    const hit = searched.find((x) => x.revisionIds.includes(expected.id))!;
    expect(hit.source).toBe(expected.source);
    expect(st.postRemediation ?? null).toBeNull();
  });

  it("M: cause removed, symptom persists; a held load-shedding step; re-running the fix is a loop", () => {
    const { s, st } = analyse("M");
    const p = st.postRemediation!;
    expect(p).toBeTruthy();
    // The fix is the revision that restores another revision's value, effective inside the window.
    const revert = s.revisions.find((r) => s.revisions.some((o) => o !== r && o.objectName === r.objectName && o.field === r.field && o.currentValue === r.previousValue && o.committedAtMs < r.committedAtMs))!;
    expect(p.remediation.revisionId).toBe(revert.id);
    expect(p.remediation.appliedAtMs).toBe(revert.syncedAtMs ?? revert.mergedAtMs ?? revert.committedAtMs);
    expect(p.beforeFix.mode).toBe("pool_overflow");
    expect(p.causeRemoval.removed).toBe(true);
    const v = p.verdict;
    expect(v.causeRemoved).toBe(true);
    expect(v.symptomResolved).toBe(false);
    expect(v.reason).toMatch(/Cause removed, symptom persists/);
    expect(v.metastable).toBe(true);
    expect(v.next).toBe("hold_load_shedding");
    expect(v.heldStep).toBeTruthy();
    expect(v.heldStep!.allowlisted).toBe(false);
    expect(v.heldStep!.reversible).toBe(true);
    expect(v.rerunExecutedPlan.decision).toBe("escalate");
    // Post-fix records: still above the objective, with retries.
    expect(p.afterFix.userVisibleErrorRate).toBeGreaterThan(1 - config.slo.defaults.objective);
    expect(p.afterFix.retryAttempts).toBeGreaterThan(0);
  });

  it("N: latency SLI fires, availability does not; blast radius limited to the slow routes; slow pods named; SEV-2", () => {
    const { s, st } = analyse("N");
    const facts = factsFromRawContext(s.context);
    const l = st.latency!;
    expect(l).toBeTruthy();
    expect(l.thresholdMs).toBe(facts.latencySlo!.thresholdMs);
    expect(l.latencyFires).toBe(true);
    expect(l.availabilityFires).toBe(false);
    expect(l.classification).toBe("gray_failure");
    expect(l.firingTier).toBe(1);
    // Independent derivation from the rows: routes whose slow share exceeds the latency budget.
    const byRoute = new Map<string, { n: number; slow: number }>();
    for (const r of s.requests) {
      if (r.attemptNumber !== 1 || r.isCanary || r.meshRejected) continue;
      const x = byRoute.get(r.route) ?? { n: 0, slow: 0 };
      x.n++;
      if (r.latencyMs > l.thresholdMs) x.slow++;
      byRoute.set(r.route, x);
    }
    const expectRoutes = [...byRoute.entries()].filter(([, x]) => x.slow / x.n > 1 - l.objective).map(([r]) => r).sort();
    expect([...l.affectedRoutes].sort()).toEqual(expectRoutes);
    expect(l.unaffectedRoutes.length).toBe(byRoute.size - expectRoutes.length);
    const expectPods = [...new Set(s.metrics.filter((m) => m.labels.pod && /gc_pause/.test(m.name) && m.value * 1000 > l.thresholdMs).map((m) => m.labels.pod))].sort();
    expect(expectPods.length).toBeGreaterThan(0);
    expect(l.slowPods.map((p) => p.pod).sort()).toEqual(expectPods);
    expect(l.slowPods.every((p) => p.probesGreen)).toBe(true);
    // Severity: measured user-visible latency impact confined to routes, availability below every tier.
    expect(st.edge!.decision).toBe("none");
    expect(st.severity!.severity).toBe("SEV-2");
    for (const r of expectRoutes) expect(st.severity!.reason).toContain(r);
    for (const p of expectPods) expect(st.severity!.reason).toContain(p);
  });

  it("O: the alert storm is ONE incident rooted at the attributed upstream, cause attached", () => {
    const { s, st } = analyse("O");
    const alerts = alertsFromMetrics(s.metrics);
    const c = st.correlation!;
    expect(c).toBeTruthy();
    expect(c.alerts).toBe(alerts.length);
    expect(c.alertingServices).toBe(new Set(alerts.map((a) => a.service)).size);
    expect(c.incidents).toHaveLength(1);
    expect(c.incidents[0].alerts).toHaveLength(alerts.length);
    expect(st.attribution!.kind).toBe("attributed");
    expect(c.incidents[0].rootService).toBe(st.attribution!.mechanism!.upstream);
    expect(c.incidents[0].rootCause).toContain(`${st.attribution!.cause!.objectKind}/${st.attribution!.cause!.objectName}`);
  });

  it("the full incident chain (analyzeIncident) returns the same findings", () => {
    for (const id of ["M", "N", "O"]) {
      const s = scenario(id);
      const a = analyzeIncident({ ...inputOf(s), incidentId: `INC-${id}`, planId: `PLAN-${id}`, gate: { autonomy: "L2", killSwitch: false } }, steppingClock(s.evaluationMs));
      const { st } = analyse(id);
      expect(a.latency).toEqual(st.latency ?? null);
      expect(a.correlation).toEqual(st.correlation ?? null);
      expect(a.postRemediation?.verdict.reason ?? null).toEqual(st.postRemediation?.verdict.reason ?? null);
    }
  });

  it("scenarios A-H are unchanged: no Part II finding applies, severity as before", () => {
    for (const id of ["A", "B", "C", "D", "E", "F", "G", "H"]) {
      const { st } = analyse(id);
      expect(st.latency ?? null).toBeNull();
      expect(st.correlation ?? null).toBeNull();
      expect(st.postRemediation ?? null).toBeNull();
      expect(st.severity).toEqual(assignSeverity({ slo: st.edge!, blast: st.blast!, attribution: st.attribution! }));
    }
  });
});
