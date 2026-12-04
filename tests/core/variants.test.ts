// R10 mechanism variants and R11 GitOps cases (Section 18): HTTP/2 pool limits, ambient waypoint, full vs partial
// ejection; revert conflict → field-level forward-fix; Flux-style silent-regression prediction. Fixtures are built in
// memory by the real generator for two seeds and read through the real anti-corruption layer, so nothing here
// depends on generated files on disk or on a particular seed's ids.

import { describe, expect, it } from "vitest";
import { parseScenario, type ScenarioData } from "@ops/adapters";
import {
  DEFAULT_GUARDS,
  analyseRevert,
  attribute,
  factsFromRawContext,
  guardsWithRegressionPrediction,
  predictSilentRegression,
  type AttributionResult,
  type GitOpsFacts,
} from "@ops/core";
import { buildVariants } from "../../scripts/fixtures/generate-variants";
import { MIN, config, revision } from "../helpers";

const scenarios = (seed: number) => new Map(buildVariants(seed).docs.map((d) => [String((d.doc.scenario as { id: string }).id), parseScenario(d.doc)]));
const run = (s: ScenarioData): AttributionResult =>
  attribute({
    requests: s.requests,
    metrics: s.metrics,
    logs: s.logs,
    spans: s.spans,
    revisions: s.revisions,
    facts: factsFromRawContext(s.context),
    services: config.services,
    dependencies: config.dependencies,
    safety: config.safety,
    evaluationMs: s.evaluationMs,
  });
const causeRev = (s: ScenarioData, a: AttributionResult) => s.revisions.find((r) => a.cause?.changeEvent.kind === "revision" && r.id === a.cause.changeEvent.revisionId);

describe.each([42, 7])("R10 variants (seed %i)", (seed) => {
  const all = scenarios(seed);

  it("HTTP/2: names http2MaxRequests (max_requests breaker), not the more recent http1MaxPendingRequests change", () => {
    const s = all.get("H2")!;
    const a = run(s);
    expect(a.mechanism?.mode).toBe("pool_overflow");
    expect(a.variant?.protocol?.value).toBe("HTTP/2");
    expect(causeRev(s, a)?.field).toMatch(/http2MaxRequests$/);
    const decoy = a.candidates.find((c) => /http1MaxPendingRequests$/.test(c.revision.field))!;
    expect(decoy.fit).toBe("none");
    expect(decoy.revision.committedAtMs).toBeGreaterThan(causeRev(s, a)!.committedAtMs);
  });

  it("ambient: waypoint-reported UO attributed to the pool field; app release and caller scale-up ruled out", () => {
    const s = all.get("AMB")!;
    const a = run(s);
    expect(a.kind).toBe("attributed");
    expect(a.variant?.dataPlane?.mode).toBe("ambient");
    expect(a.variant?.dataPlane?.perCallerPod).toBe(false);
    expect(causeRev(s, a)?.objectKind).toBe("DestinationRule");
    for (const c of a.candidates.filter((x) => x.revision.objectKind === "Deployment")) expect(c.fit).toBe("none");
    expect(a.discriminators.some((d) => /reporter=waypoint/.test(d.observed))).toBe(true);
  });

  it("full ejection: the maxEjectionPercent raise is the cause; the trigger-timing change is only possible", () => {
    const s = all.get("EJF")!;
    const a = run(s);
    expect(a.mechanism?.mode).toBe("host_ejection");
    expect(a.variant?.ejection?.scope).toBe("full");
    expect(causeRev(s, a)?.field).toMatch(/maxEjectionPercent$/);
    expect(a.candidates.filter((c) => c.fit === "direct")).toHaveLength(1);
  });

  it("partial ejection: not blamed on outlier detection; upstream hosts named; cap noted as mitigation", () => {
    const s = all.get("EJP")!;
    const a = run(s);
    expect(a.kind).toBe("external");
    expect(a.variant?.ejection?.scope).toBe("partial");
    expect(a.variant?.ejection?.capReached).toBe(true);
    expect(a.variant!.ejection!.failingHosts.length).toBeGreaterThan(a.variant!.ejection!.ejected);
    for (const c of a.candidates) expect(c.fit).toBe("none");
    expect(a.mechanismNotes.some((n) => /mitigation/.test(n))).toBe(true);
  });
});

describe("R10 variants never change the baseline answers", () => {
  it("full ejection without a cap change still attributes the trigger field (scenario H shape)", () => {
    const s = scenarios(42).get("EJF")!;
    const trigger = { ...s.revisions[0], id: "CFG-TRIG", field: "trafficPolicy.outlierDetection.consecutive5xxErrors", previousValue: "5", currentValue: "1" };
    const a = run({ ...s, revisions: [trigger] });
    expect(a.kind).toBe("attributed");
    expect(a.cause?.field).toMatch(/consecutive5xxErrors$/);
  });
});

describe("R11 revert conflict", () => {
  const now = Date.parse("2026-12-03T02:05:00+06:00");
  const cause = revision({ id: "C1", commitSha: "c1", field: "trafficPolicy.connectionPool.http.http1MaxPendingRequests", previousValue: "1024", currentValue: "10" });
  const label = revision({ id: "C1b", commitSha: "c1", field: "metadata.labels.tier", previousValue: "a", currentValue: "b" });

  it("no later commit: the commit revert applies", () => {
    const r = analyseRevert({ cause, revisions: [cause, label] });
    expect(r.revertApplies).toBe(true);
    expect(r.strategy).toBe("commit_revert");
  });

  it("later change in another block: revert still applies (no false conflict)", () => {
    const other = revision({ id: "C2", commitSha: "c2", field: "trafficPolicy.outlierDetection.interval", previousValue: "10s", currentValue: "30s", committedAtMs: now, mergedAtMs: now });
    expect(analyseRevert({ cause, revisions: [cause, label, other] }).revertApplies).toBe(true);
  });

  it("same block and same field: forward-fix of only the causing field, later change kept, decision raised", () => {
    const sib = revision({ id: "C2", commitSha: "c2", field: "trafficPolicy.connectionPool.http.maxRequestsPerConnection", previousValue: "0", currentValue: "100", committedAtMs: now - MIN, mergedAtMs: now - MIN });
    const bump = revision({ id: "C3", commitSha: "c3", field: cause.field, previousValue: "10", currentValue: "30", committedAtMs: now, mergedAtMs: now });
    const r = analyseRevert({ cause, revisions: [cause, label, sib, bump] });
    expect(r.strategy).toBe("field_forward_fix");
    expect(r.conflicts.map((c) => c.kind).sort()).toEqual(["same_block", "same_field"]);
    expect(r.patch.changes).toEqual([{ field: cause.field, from: "30", to: "1024" }]);
    expect(r.patch.baseCommit).toBe("c3");
    expect(r.patch.preserved).toEqual([{ field: sib.field, value: "100", commitSha: "c2" }]);
    expect(r.patch.untouched.map((u) => u.field)).toEqual([label.field]);
    expect(r.decisions).toHaveLength(1);
    expect(r.requiresApproval).toBe(true);
  });
});

describe("R11 silent-regression prediction", () => {
  const now = Date.parse("2026-12-03T02:05:00+06:00");
  const cause = revision({ field: "trafficPolicy.connectionPool.http.http1MaxPendingRequests", previousValue: "1024", currentValue: "10" });
  const target = { kind: "DestinationRule", name: "ledger-service", field: cause.field, repository: "infra/mesh", path: cause.path };
  const flux: GitOpsFacts = { controller: "flux-system/kustomize-controller", repository: "infra/mesh", selfHeal: false, managedPaths: ["destinationrules/"], syncWindow: null, reconcileIntervalSeconds: 600, lastReconcileAtMs: now - 4 * MIN };
  const base = { target, fixValue: "1024", revisions: [cause], nowMs: now };

  it("Flux: a live fix regresses at the next reconciliation even with self_heal=false", () => {
    const p = predictSilentRegression({ ...base, gitops: flux, channel: "live_cluster" });
    expect(p.risk).toBe("will_regress");
    expect(p.predictedAtMs).toBe(now + 6 * MIN);
    expect(p.minutesUntil).toBe(6);
    expect(p.gitValue).toBe("10");
  });

  it("Flux without a known last reconcile: an upper bound of one interval", () => {
    const p = predictSilentRegression({ ...base, gitops: { ...flux, lastReconcileAtMs: undefined }, channel: "live_cluster" });
    expect(p.upperBound).toBe(true);
    expect(p.predictedAtMs).toBe(now + 10 * MIN);
  });

  it("a merged-but-unsynced commit carrying another value is predicted to reintroduce it", () => {
    const pending = revision({ id: "CFG-P", commitSha: "p1", field: cause.field, previousValue: "1024", currentValue: "10", committedAtMs: now - MIN, mergedAtMs: now - MIN, syncedAtMs: undefined });
    const argo: GitOpsFacts = { controller: "argocd-mesh", repository: "infra/mesh", selfHeal: false, managedPaths: ["destinationrules/"], syncWindow: "closed: change freeze", syncWindowOpensAtMs: now + 20 * MIN, reconcileIntervalSeconds: 180 };
    const p = predictSilentRegression({ ...base, revisions: [cause, pending], gitops: argo, channel: "live_cluster" });
    expect(p.risk).toBe("will_regress");
    expect(p.pendingRevisionId).toBe("CFG-P");
    expect(p.predictedAtMs).toBeGreaterThanOrEqual(now + 20 * MIN);
  });

  it("sync window recognised: a Git fix is delayed until it opens", () => {
    const g: GitOpsFacts = { ...flux, syncWindow: "closed: freeze", syncWindowOpensAtMs: now + 30 * MIN };
    const p = predictSilentRegression({ ...base, gitops: g, channel: "git_pr" });
    expect(p.risk).toBe("fix_delayed");
    expect(p.predictedAtMs).toBe(now + 30 * MIN);
  });

  it("Argo CD without self-heal: may regress on the next synced commit; through Git: none; unmanaged: none", () => {
    const argo: GitOpsFacts = { controller: "argocd-mesh", repository: "infra/mesh", selfHeal: false, managedPaths: ["destinationrules/"], syncWindow: null };
    expect(predictSilentRegression({ ...base, gitops: argo, channel: "live_cluster" }).risk).toBe("may_regress");
    expect(predictSilentRegression({ ...base, gitops: flux, channel: "git_pr" }).risk).toBe("none");
    expect(predictSilentRegression({ ...base, gitops: { ...flux, managedPaths: ["virtualservices/"] }, channel: "live_cluster" }).risk).toBe("none");
  });

  it("the guard is added after sync_window without changing the existing guards", () => {
    const g = guardsWithRegressionPrediction();
    expect(g.map((x) => x.id)).toEqual([...DEFAULT_GUARDS.slice(0, 4).map((x) => x.id), "silent_regression", ...DEFAULT_GUARDS.slice(4).map((x) => x.id)]);
    expect(guardsWithRegressionPrediction(g)).toBe(g);
  });
});
