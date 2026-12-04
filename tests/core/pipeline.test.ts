// Pipes and Filters (Section 19): the six-stage incident chain (measure → attribute → blast_radius → severity → plan
// → gate) composed from the existing pure functions must give exactly what the console view (apps/web/src/server/
// view.ts) and the run analysis (server/incidents/analysis.ts + server/health.ts) compute today, for scenarios A-H.
// The reference below is a transcription of those call sites (same functions, same arguments), loaded the way
// scripts/check-attribution.ts loads fixtures. The web modules themselves need a database context, so they are not
// imported here.

import { describe, expect, it } from "vitest";
import {
  Pipeline,
  PipelineStageError,
  actionDigest,
  analyzeIncident,
  assignSeverity,
  attribute,
  causeRevisionTarget,
  classify,
  evaluateSlo,
  factsFromRawContext,
  incidentPipeline,
  measureBlastRadius,
  proposePlan,
  resolveRules,
  runSafetyChain,
  safetyPolicyFrom,
  sameObjectTarget,
  sliFromMetrics,
  sloPolicyFor,
  stop,
  proceed,
  type AttributionResult,
  type AutonomyLevel,
  type Clock,
  type FailureMechanism,
  type GateDecision,
  type IncidentPipelineInput,
  type RemediationPlan,
  type StageRecord,
} from "@ops/core";
import type { ScenarioData } from "@ops/adapters";
import { config, fixtureIndex, scenario } from "../helpers";

/** A clock that advances 1 ms per read: stage timings are deterministic. */
function tickClock(start = 1_000): Clock & { reads: () => number } {
  let t = start;
  let n = 0;
  return { now: () => (n++, t++), reads: () => n };
}

function inputFor(s: ScenarioData, autonomy: AutonomyLevel = "L2", killSwitch = false): IncidentPipelineInput {
  return {
    incidentId: `INC-${s.id}`,
    planId: `PLAN-${s.id}`,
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
    gate: { autonomy, killSwitch },
  };
}

// ---------- the reference: today's call sites, transcribed ----------

function mechanismFor(att: AttributionResult): FailureMechanism {
  const m = att.mechanism;
  if (!m) return "unknown";
  if (m.segment === "canary") return "canary";
  if (m.segment === "pod") return "pod_crash";
  switch (m.mode) {
    case "pool_overflow":
      return "pool_overflow";
    case "host_ejection":
      return "host_ejection";
    case "deadline_exceeded":
      return "deadline";
    case "upstream_error":
      return "upstream_error";
    case "rate_limited":
      return "rate_limited";
    default:
      return "unknown";
  }
}

function reference(s: ScenarioData, autonomy: AutonomyLevel = "L2", killSwitch = false) {
  // server/health.ts computeHealth: the edge indicator with config.slo.defaults, plus per edge-path service.
  const base = config.slo.defaults;
  const edgeEval = evaluateSlo({ rows: s.requests, services: config.services, policy: base, ladder: config.burnLadder, nowMs: s.evaluationMs, dataStartMs: s.windowStartMs });
  const metricPath = sliFromMetrics(s.metrics, base.exclusions);
  const pathsAgree = metricPath.available ? Math.abs(metricPath.counts.errorRate - edgeEval.measured.errorRate) < 1e-9 : null;
  const edge = { ...edgeEval, metricPath, pathsAgree };
  const directory = new Map(config.services.map((x) => [x.id, x]));
  const services = [...new Set(s.requests.map((r) => r.service))]
    .sort()
    .filter((id) => directory.get(id)?.edgePath)
    .map((id) => ({
      id,
      evaluation: evaluateSlo({ rows: s.requests, services: config.services, policy: sloPolicyFor(config, id), ladder: config.burnLadder, nowMs: s.evaluationMs, dataStartMs: s.windowStartMs, service: id }),
    }));

  // server/view.ts buildRunView and server/incidents/analysis.ts compute
  const facts = factsFromRawContext(s.context);
  const policy = sloPolicyFor(config, "payments-api");
  const attribution = attribute({
    requests: s.requests, metrics: s.metrics, logs: s.logs, spans: s.spans, revisions: s.revisions, facts,
    services: config.services, dependencies: config.dependencies, safety: config.safety, evaluationMs: s.evaluationMs,
  });
  const blast = measureBlastRadius({ requests: s.requests, metrics: s.metrics, services: config.services, dependencies: config.dependencies, policy, facts, attribution });
  const severity = assignSeverity({ slo: edge, blast, attribution });
  const kept = classify(s.requests, resolveRules(policy.exclusions), { services: directory }).kept;
  const onset = attribution.onsetMs ?? s.windowStartMs;
  const before = kept.filter((k) => k.tsMs < onset);
  const baselineErrorRate = before.length ? before.filter((k) => k.outcome === "error").length / before.length : 0;
  const spanMs = Math.max(30_000, s.windowEndMs - s.windowStartMs);
  const requestsPer30s = Math.max(1, Math.round((kept.length / spanMs) * 30_000));
  const gitops = facts.gitops
    ? {
        controller: facts.gitops.controller,
        repository: facts.gitops.repository,
        selfHeal: facts.gitops.selfHeal,
        managedPaths: facts.gitops.managedPaths,
        reconcileIntervalSeconds: facts.gitops.reconcileIntervalSeconds,
        syncWindow: facts.gitops.syncWindow ? { open: false, reason: facts.gitops.syncWindow } : null,
      }
    : null;

  let plan: RemediationPlan | null = null;
  const gates: { actionId: string; decision: GateDecision }[] = [];
  if (attribution.kind === "attributed" || attribution.kind === "external") {
    const cause = attribution.cause;
    const rev = cause?.changeEvent.kind === "revision" ? (s.revisions.find((r) => r.id === (cause.changeEvent as { revisionId: string }).revisionId) ?? null) : null;
    let k = 0;
    plan = proposePlan({
      incidentId: `INC-${s.id}`,
      planId: `PLAN-${s.id}`,
      mechanism: mechanismFor(attribution),
      failingService: attribution.mechanism?.caller ?? "payments-api",
      constrainedService: attribution.mechanism?.upstream ?? attribution.externalUpstream ?? undefined,
      attribution: cause
        ? {
            objectKind: cause.objectKind,
            objectName: cause.objectName,
            field: cause.field,
            previousValue: cause.previousValue,
            currentValue: cause.currentValue,
            changeEvent: cause.changeEvent.kind === "revision" ? cause.changeEvent.commitSha : cause.changeEvent.description,
            revisionId: cause.changeEvent.kind === "revision" ? cause.changeEvent.revisionId : undefined,
          }
        : null,
      revision: rev,
      pod: attribution.mechanism?.pod ?? undefined,
      canaryRollout: cause?.objectKind === "Rollout" ? cause.objectName : undefined,
      newActionId: () => `ACT-${String(++k).padStart(3, "0")}`,
    });
    const safety = safetyPolicyFrom(config);
    for (const action of plan.actions) {
      const target = action.revertsRevisionId ? s.revisions.find((r) => r.id === action.revertsRevisionId) : (rev ?? undefined);
      gates.push({
        actionId: action.id,
        decision: runSafetyChain({
          action,
          argsDigest: actionDigest(action),
          targetRevision: target ?? undefined,
          changeRecords: facts.changeRecords.map((c) => ({ id: c.id, type: c.type, status: c.status, openedBy: c.openedBy })),
          gitops,
          autonomy,
          killSwitch,
          executedActionsLastHour: 0, // a replay executes nothing (the pipeline's default)
          nowMs: s.evaluationMs,
          policy: safety,
        }),
      });
    }
  }
  return {
    facts, edge, services, attribution, blast, severity, plan, gates, baselineErrorRate, requestsPer30s, gitops,
    mechanism: mechanismFor(attribution),
    failingService: attribution.mechanism?.caller ?? services.find((x) => x.evaluation.measured.bad > 0)?.id ?? "payments-api",
    constrainedService: attribution.mechanism?.upstream ?? attribution.externalUpstream ?? undefined,
  };
}

const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const AH = fixtureIndex.scenarios.map((s) => s.id).filter((id) => /^[A-H]$/.test(id));

describe("incident pipeline (Pipes and Filters) equals today's view/analysis output", () => {
  it("covers the eight baseline scenarios", () => {
    expect(AH).toEqual(["A", "B", "C", "D", "E", "F", "G", "H"]);
  });

  it.each(AH)("scenario %s: measure, attribute, blast radius, severity, plan and gates are identical", (id) => {
    const s = scenario(id);
    const got = analyzeIncident(inputFor(s), tickClock());
    const want = reference(s);
    expect(plain(got.edge)).toEqual(plain(want.edge));
    expect(plain(got.services)).toEqual(plain(want.services));
    expect(plain(got.facts)).toEqual(plain(want.facts));
    expect(plain(got.attribution)).toEqual(plain(want.attribution));
    expect(plain(got.blast)).toEqual(plain(want.blast));
    expect(got.severity).toEqual(want.severity);
    expect(plain(got.plan)).toEqual(plain(want.plan));
    expect(plain(got.gates)).toEqual(plain(want.gates));
    expect(got.baselineErrorRate).toBe(want.baselineErrorRate);
    expect(got.requestsPer30s).toBe(want.requestsPer30s);
    expect(got.gitops).toEqual(want.gitops);
    expect(got.mechanism).toBe(want.mechanism);
    expect(got.failingService).toBe(want.failingService);
    expect(got.constrainedService).toBe(want.constrainedService);
    // every baseline scenario reaches the gate stage (each has a cause or a named upstream)
    expect(got.run.completed).toBe(true);
    expect(got.run.stages.map((r) => `${r.stage}:${r.status}`)).toEqual(["measure:ok", "attribute:ok", "blast_radius:ok", "severity:ok", "plan:ok", "gate:ok"]);
  });

  it("scenario A with the kill switch on: the same gates as the view at that setting (every change refused)", () => {
    const s = scenario("A");
    const got = analyzeIncident(inputFor(s, "L3", true), tickClock());
    expect(plain(got.gates)).toEqual(plain(reference(s, "L3", true).gates));
    const changing = got.plan!.actions.filter((a) => a.level !== "escalate").map((a) => got.gates.find((g) => g.actionId === a.id)!.decision);
    expect(changing.length).toBeGreaterThan(0);
    expect(changing.every((d) => d.outcome === "refused" && d.blockedBy === "autonomy")).toBe(true);
  });
});

describe("incident pipeline: stage records, timing and the onStage hook (R13 spans)", () => {
  it("records one timed record per stage from the injected clock, in order, through onStageStart/onStage", () => {
    const clock = tickClock(5_000);
    const started: string[] = [];
    const seen: StageRecord[] = [];
    const got = analyzeIncident(inputFor(scenario("A")), clock, { onStageStart: (s) => started.push(s.stage), onStage: (r) => seen.push(r) });
    expect(started).toEqual(["measure", "attribute", "blast_radius", "severity", "plan", "gate"]);
    expect(seen).toEqual(got.run.stages);
    for (const [i, r] of seen.entries()) {
      expect(r).toMatchObject({ pipeline: "incident", index: i, status: "ok" });
      expect(r.durationMs).toBe(r.endedAtMs - r.startedAtMs);
      expect(r.durationMs).toBeGreaterThan(0);
      if (i > 0) expect(r.startedAtMs).toBeGreaterThanOrEqual(seen[i - 1].endedAtMs);
    }
    expect(got.run.startedAtMs).toBe(5_000);
    expect(got.run.endedAtMs).toBe(5_000 + clock.reads() - 1);
    // span attributes a tracer can copy as-is
    expect(seen.find((r) => r.stage === "attribute")!.attributes).toMatchObject({ "ops.attribution.kind": "attributed", "ops.attribution.object": "DestinationRule/ledger-service" });
    expect(seen.find((r) => r.stage === "severity")!.attributes).toMatchObject({ "ops.severity": "SEV-1" });
    expect(seen.find((r) => r.stage === "gate")!.summary).toMatch(/held for approval/);
  });

  it("the plan stage ends the chain with a recorded reason when nothing failed; the gate is recorded as skipped", () => {
    const s = scenario("A");
    const healthy = { ...inputFor(s), requests: s.requests.filter((r) => r.outcome === "success") };
    const got = analyzeIncident(healthy, tickClock());
    expect(got.attribution.kind).toBe("none");
    expect(got.plan).toBeNull();
    expect(got.gates).toEqual([]);
    expect(got.run.completed).toBe(false);
    expect(got.run.stoppedAt).toEqual({ stage: "plan", reason: "no failure observed: nothing to remediate" });
    expect(got.run.stages.map((r) => `${r.stage}:${r.status}`)).toEqual(["measure:ok", "attribute:ok", "blast_radius:ok", "severity:ok", "plan:stopped", "gate:skipped"]);
    expect(got.run.stages[5]).toMatchObject({ durationMs: 0, reason: "no failure observed: nothing to remediate" });
  });

  it("a throwing observer never changes the outcome", () => {
    const got = analyzeIncident(inputFor(scenario("C")), tickClock(), {
      onStage: () => {
        throw new Error("exporter down");
      },
      onStageStart: () => {
        throw new Error("exporter down");
      },
    });
    expect(got.run.completed).toBe(true);
    expect(got.attribution.cause?.objectKind).toBe("EnvoyFilter");
  });

  it("afterAttribute post-processes the attribution before blast radius and severity read it (the API adds live gaps)", () => {
    const got = analyzeIncident(inputFor(scenario("A")), tickClock(), {}, { afterAttribute: (a) => ({ ...a, unknowns: [...a.unknowns, "traces: Tempo unreachable"] }) });
    expect(got.attribution.unknowns).toContain("traces: Tempo unreachable");
  });

  it("target-revision strategy: sameObjectTarget gates like the incident API (latest change to the action's object)", () => {
    const s = scenario("A");
    const viaApi = analyzeIncident(inputFor(s), tickClock(), {}, { targetRevision: sameObjectTarget });
    const viaView = analyzeIncident(inputFor(s), tickClock(), {}, { targetRevision: causeRevisionTarget });
    const safety = safetyPolicyFrom(config);
    for (const action of viaApi.plan!.actions) {
      const target = sameObjectTarget(action, { revisions: s.revisions, causeRevision: viaApi.causeRevision });
      const want = runSafetyChain({
        action, argsDigest: actionDigest(action), targetRevision: target, changeRecords: viaApi.facts.changeRecords.map((c) => ({ id: c.id, type: c.type, status: c.status, openedBy: c.openedBy })),
        gitops: viaApi.gitops, autonomy: "L2", killSwitch: false, executedActionsLastHour: 0, nowMs: s.evaluationMs, policy: safety,
      });
      expect(viaApi.gates.find((g) => g.actionId === action.id)!.decision).toEqual(want);
    }
    // the revert itself targets the reverted revision under both strategies
    const revert = viaApi.plan!.actions.find((a) => a.revertsRevisionId)!;
    expect(viaApi.gates.find((g) => g.actionId === revert.id)).toEqual(viaView.gates.find((g) => g.actionId === revert.id));
  });

  it("names its stages in order", () => {
    expect(incidentPipeline().stages.map((s) => s.name)).toEqual(["measure", "attribute", "blast_radius", "severity", "plan", "gate"]);
  });
});

describe("Pipeline (generic chain)", () => {
  type N = { n: number };
  const add = (name: string, k: number) => ({ name, description: `+${k}`, run: (s: N & Record<string, unknown>) => proceed({ [name]: (s.n as number) + k }, `+${k}`) });

  it("types each stage's input as the input plus earlier outputs, and accumulates state", () => {
    const p = Pipeline.start<N>("math")
      .then({ name: "double", description: "x2", run: (s) => proceed({ doubled: s.n * 2 }, "x2") })
      .then({ name: "inc", description: "+1", run: (s) => proceed({ result: s.doubled + 1 }, "+1") });
    const r = p.run({ n: 20 }, tickClock());
    expect(r.state).toEqual({ n: 20, doubled: 40, result: 41 });
    expect(r.completed).toBe(true);
  });

  it("a stage that throws is recorded as error and surfaces as PipelineStageError with the records so far", () => {
    const seen: StageRecord[] = [];
    const p = Pipeline.start<N>("boom")
      .then(add("a", 1))
      .then({ name: "explode", description: "throws", run: () => { throw new Error("bad input"); } })
      .then(add("c", 3));
    let err: unknown;
    try {
      p.run({ n: 1 }, tickClock(), { onStage: (r) => seen.push(r) });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PipelineStageError);
    expect((err as PipelineStageError).stage).toBe("explode");
    expect((err as PipelineStageError).records.map((r) => r.status)).toEqual(["ok", "error"]);
    expect(seen.at(-1)).toMatchObject({ stage: "explode", status: "error", reason: "bad input" });
  });

  it("a stop keeps the stopping stage's output and skips the rest with the reason", () => {
    const p = Pipeline.start<N>("gate")
      .then({ name: "check", description: "stops on odd", run: (s) => (s.n % 2 ? stop({ checked: false }, "odd input") : proceed({ checked: true }, "even")) })
      .then(add("after", 1));
    const r = p.run({ n: 3 }, tickClock());
    expect(r.state).toEqual({ n: 3, checked: false });
    expect(r.stages.map((x) => [x.stage, x.status, x.reason])).toEqual([
      ["check", "stopped", "odd input"],
      ["after", "skipped", "odd input"],
    ]);
  });

  it("rejects duplicate stage names", () => {
    expect(() => Pipeline.start<N>("dup").then(add("a", 1)).then(add("a", 2) as never)).toThrow(/duplicate stage/);
  });
});
