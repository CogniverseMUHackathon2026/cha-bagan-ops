// The app runs the core incident chain in two halves (Section 19 Pipes and Filters):
//   server/incidents/analysis.ts  analysisPipeline: measure → attribute → blast_radius → severity (once per run),
//                                 over revisions searched across the four R10 change-source adapters;
//   server/view.ts                actionPipeline:   plan → gate, continuing from that state (per autonomy setting),
//                                 with the incident API's guard list (default chain + R11 silent-regression guard).
// This proves, for every shipped fixture (A-H, I-R and the variants), that the halves give exactly what the
// hand-written calls those two files made before (transcribed below from the previous analysis.ts and view.ts, over
// the stored revisions), and exactly what the whole six-stage chain gives. The web modules need a database, so the
// composition is reproduced here with the same core functions and the same change-source wiring as context.ts.
// The equality with the previous code is on the default guards (what the console ran before R11); a separate case
// shows the console gate with guardsWithRegressionPrediction() is the incident API's gate (service.ts gateFor).

import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  actionDigest,
  actionPipeline,
  analysisPipeline,
  analyzeIncident,
  assessRunLatency,
  assignSeverity,
  attribute,
  causeRevisionTarget,
  changeSourceInventory,
  classify,
  evaluateSlo,
  factsFromRawContext,
  gateGitOpsOf,
  guardsWithRegressionPrediction,
  measureBlastRadius,
  proposePlan,
  resolveRules,
  runSafetyChain,
  safetyPolicyFrom,
  searchChangeSources,
  sliFromMetrics,
  sloPolicyFor,
  type AnalysisInput,
  type AttributionResult,
  type AutonomyLevel,
  type Clock,
  type ConfigRevision,
  type FailureMechanism,
  type GateDecision,
  type Guard,
  type RemediationPlan,
} from "@ops/core";
import { FixtureChangeFeed, fixtureChangeSources, loadScenarioFile, type ScenarioData } from "@ops/adapters";
import { config, repo, scenario } from "../helpers";

const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const clock = (): Clock => {
  let t = 1_000;
  return { now: () => t++ };
};

function allFixtures(): ScenarioData[] {
  const out: ScenarioData[] = [];
  for (const dir of ["fixtures", "fixtures/advanced", "fixtures/advanced/variants"]) {
    for (const f of readdirSync(repo(dir))) if (/^scenario-.+\.compact\.json$/.test(f)) out.push(loadScenarioFile(repo(dir, f)));
  }
  return out;
}
const FIXTURES = allFixtures();

/** context.ts changeSourcesFor + analysis.ts: the stored run's revisions and context, searched source by source. */
async function searched(s: ScenarioData) {
  const feed = new FixtureChangeFeed().add(s.id, { context: s.context, revisions: s.revisions });
  return searchChangeSources(fixtureChangeSources(feed, s.id), s.id);
}

// ---------- before: the previous analysis.ts + health.ts + view.ts call sites, transcribed ----------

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

function before(s: ScenarioData, revisions: ConfigRevision[], autonomy: AutonomyLevel, killSwitch: boolean) {
  // health.ts computeHealth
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
  // analysis.ts computeStages (fixture telemetry: no gaps, so withTelemetryGaps returned the attribution unchanged)
  const facts = factsFromRawContext(s.context);
  const policy = sloPolicyFor(config, "payments-api");
  const attribution = attribute({
    requests: s.requests, metrics: s.metrics, logs: s.logs, spans: s.spans, revisions, facts,
    services: config.services, dependencies: config.dependencies, safety: config.safety, evaluationMs: s.evaluationMs,
  });
  const blast = measureBlastRadius({ requests: s.requests, metrics: s.metrics, services: config.services, dependencies: config.dependencies, policy, facts, attribution });
  // Part II N: severity also reads the latency SLI (gray failure), the measure stage's latency finding.
  const severity = assignSeverity({ slo: edge, blast, attribution, latency: assessRunLatency({ ...s, revisions, config }, facts)?.finding ?? null });
  const kept = classify(s.requests, resolveRules(policy.exclusions), { services: directory }).kept;
  const onset = attribution.onsetMs ?? s.windowStartMs;
  const early = kept.filter((k) => k.tsMs < onset);
  const baselineErrorRate = early.length ? early.filter((k) => k.outcome === "error").length / early.length : 0;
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
  // view.ts buildRunView: plan + gates
  let plan: RemediationPlan | null = null;
  const gates: { actionId: string; decision: GateDecision }[] = [];
  if (attribution.kind === "attributed" || attribution.kind === "external") {
    const cause = attribution.cause;
    const rev = cause?.changeEvent.kind === "revision" ? (revisions.find((r) => r.id === (cause.changeEvent as { revisionId: string }).revisionId) ?? null) : null;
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
      const target = action.revertsRevisionId ? revisions.find((r) => r.id === action.revertsRevisionId) : (rev ?? undefined);
      gates.push({
        actionId: action.id,
        decision: runSafetyChain({
          action, argsDigest: actionDigest(action), targetRevision: target ?? undefined,
          changeRecords: facts.changeRecords.map((c) => ({ id: c.id, type: c.type, status: c.status, openedBy: c.openedBy })),
          gitops, autonomy, killSwitch, nowMs: s.evaluationMs, policy: safety,
        }),
      });
    }
  }
  return {
    edge, services, facts, attribution, blast, severity, baselineErrorRate, requestsPer30s, gitops, plan, gates,
    mechanism: mechanismFor(attribution),
    failingService: attribution.mechanism?.caller ?? services.find((x) => x.evaluation.measured.bad > 0)?.id ?? "payments-api",
    constrainedService: attribution.mechanism?.upstream ?? attribution.externalUpstream ?? undefined,
  };
}

// ---------- after: the two halves, as the app runs them ----------

function after(s: ScenarioData, revisions: ConfigRevision[], autonomy: AutonomyLevel, killSwitch: boolean, guards?: Guard[]) {
  const input: AnalysisInput = {
    windowStartMs: s.windowStartMs, windowEndMs: s.windowEndMs, evaluationMs: s.evaluationMs,
    requests: s.requests, metrics: s.metrics, logs: s.logs, spans: s.spans, revisions, context: s.context, config,
  };
  const analysed = analysisPipeline({ afterAttribute: (a) => a }).run(input, clock());
  const a = analysed.state;
  if (!a.edge || !a.services || !a.facts || !a.attribution || !a.blast || !a.severity || a.baselineErrorRate === undefined || a.requestsPer30s === undefined) {
    throw new Error("analysis chain ended early");
  }
  const acted = actionPipeline({ targetRevision: causeRevisionTarget, guards }).run(
    {
      ...input, incidentId: `INC-${s.id}`, planId: `PLAN-${s.id}`, gate: { autonomy, killSwitch },
      facts: a.facts, edge: a.edge, services: a.services, attribution: a.attribution, blast: a.blast,
      baselineErrorRate: a.baselineErrorRate, requestsPer30s: a.requestsPer30s, severity: a.severity,
    },
    clock(),
  );
  const att = a.attribution;
  return {
    stages: [...analysed.stages, ...acted.stages].map((r) => `${r.pipeline}/${r.stage}:${r.status}`),
    result: {
      edge: a.edge, services: a.services, facts: a.facts, attribution: att, blast: a.blast, severity: a.severity,
      baselineErrorRate: a.baselineErrorRate, requestsPer30s: a.requestsPer30s,
      gitops: acted.state.gitops ?? null, plan: acted.state.plan ?? null, gates: acted.state.gates ?? [],
      mechanism: acted.state.mechanism,
      // analysis.ts: failing service from the attribution, else the first edge-path service with bad requests
      failingService: att.mechanism?.caller ?? a.services.find((x) => x.evaluation.measured.bad > 0)?.id ?? "payments-api",
      constrainedService: att.mechanism?.upstream ?? att.externalUpstream ?? undefined,
    },
  };
}

describe("the app's two pipeline halves equal the previous hand-written analysis and console view", () => {
  it("finds every shipped fixture", () => {
    expect(FIXTURES.length).toBeGreaterThanOrEqual(18);
  });

  it.each(FIXTURES.map((s) => [s.id, s] as const))("scenario %s: analysis (via the four change sources), plan and gates are identical", async (_id, s) => {
    const search = await searched(s);
    // the four source adapters return exactly the stored revisions (so attribution sees the same changes)
    expect(plain(search.revisions)).toEqual(plain([...s.revisions].sort((x, y) => x.committedAtMs - y.committedAtMs || x.id.localeCompare(y.id))));
    for (const [autonomy, killSwitch] of [["L2", false], ["L3", true]] as const) {
      const want = before(s, s.revisions, autonomy, killSwitch);
      const got = after(s, search.revisions, autonomy, killSwitch);
      expect(plain(got.result)).toEqual(plain(want));
      // the whole six-stage chain agrees with its two halves
      const whole = analyzeIncident(
        { incidentId: `INC-${s.id}`, planId: `PLAN-${s.id}`, windowStartMs: s.windowStartMs, windowEndMs: s.windowEndMs, evaluationMs: s.evaluationMs, requests: s.requests, metrics: s.metrics, logs: s.logs, spans: s.spans, revisions: search.revisions, context: s.context, config, gate: { autonomy, killSwitch } },
        clock(),
      );
      expect(plain({ plan: whole.plan, gates: whole.gates, attribution: whole.attribution, severity: whole.severity })).toEqual(
        plain({ plan: got.result.plan, gates: got.result.gates, attribution: got.result.attribution, severity: got.result.severity }),
      );
      const acting = want.plan !== null;
      expect(got.stages).toEqual([
        "analyze/measure:ok", "analyze/attribute:ok", "analyze/blast_radius:ok", "analyze/severity:ok",
        acting ? "act/plan:ok" : "act/plan:stopped", acting ? "act/gate:ok" : "act/gate:skipped",
      ]);
    }
  });

  it.each(FIXTURES.map((s) => [s.id, s] as const))("scenario %s: with the app's guard list the console gate is the incident API's gate (silent_regression included)", async (_id, s) => {
    const search = await searched(s);
    const guards = guardsWithRegressionPrediction();
    const got = after(s, search.revisions, "L2", false, guards).result;
    if (!got.plan) return expect(got.gates).toEqual([]);
    // service.ts gateFor: runSafetyChain with gitopsForGate's controller facts and INCIDENT_GUARDS
    const facts = factsFromRawContext(s.context);
    const causeRev = got.attribution.cause?.changeEvent.kind === "revision" ? (search.revisions.find((r) => r.id === (got.attribution.cause!.changeEvent as { revisionId: string }).revisionId) ?? null) : null;
    for (const action of got.plan.actions) {
      const want = runSafetyChain(
        {
          action, argsDigest: actionDigest(action),
          targetRevision: causeRevisionTarget(action, { revisions: search.revisions, causeRevision: causeRev }),
          changeRecords: facts.changeRecords.map((c) => ({ id: c.id, type: c.type, status: c.status, openedBy: c.openedBy })),
          gitops: gateGitOpsOf(got.gitops, facts), autonomy: "L2", killSwitch: false, nowMs: s.evaluationMs, policy: safetyPolicyFrom(config),
        },
        guards,
      );
      const gate = got.gates.find((g) => g.actionId === action.id)!.decision;
      expect(plain(gate)).toEqual(plain(want));
      expect(gate.trace.map((t) => t.guardId)).toContain("silent_regression");
      expect(gate.trace).toHaveLength(guards.length);
    }
  });

  it("scenario K: the searched inventory is the declared one (all five sources), so facts.changeSources is what was searched", async () => {
    const K = scenario("K");
    const search = await searched(K);
    const declared = factsFromRawContext(K.context).changeSources!;
    expect(changeSourceInventory(search.searched)).toEqual(declared);
    expect(search.searched.map((x) => `${x.source}:${x.name}:${x.returned}`)).toEqual([
      "git:infra/mesh:0", "git:infra/services:0", "gitops:argocd-mesh:0", "k8s_audit:prod-dhaka-1:1", "feature_flag:flags.kolapata.example:1",
    ]);
    const got = after(K, search.revisions, "L2", false).result.attribution;
    expect(got.sourcesSearched.map((x) => `${x.source}:${x.name}`)).toEqual(declared.map((x) => `${x.source}:${x.name}`));
  });
});
