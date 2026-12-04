// Replay tests (Section 19, Event Sourcing + CQRS): the incident is the fold of its events, so the same
// stream always rebuilds the same state, at every point in time, after a round trip through storage.
// Agent trajectories are rebuilt from the steps the agent emitted.

import { describe, expect, it } from "vitest";
import {
  apply,
  detect,
  dispatch,
  fold,
  runAgent,
  type Actor,
  type IncidentEvent,
  type IncidentState,
  type LifecycleCommand,
  type TrajectoryStep,
} from "@ops/core";
import { RulesReasoning, createFixtureTools, evidenceFromScenario } from "@ops/adapters";
import { MIN, agentActor, bundleFor, config, eventCtx, human, scenario, steppingClock, symptomServiceOf, system } from "../helpers";

const ID = "INC-004";
const NOW = Date.parse("2026-12-03T02:05:00+06:00");
const cause = { objectKind: "DestinationRule", objectName: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections", previousValue: "200", currentValue: "20", changeEvent: "a41f9c2" };

/** A long, realistic incident: decline → review → attribution → approval → failed fix → escalation → resume → verified closure → reopen. */
function incidentStream(): { events: IncidentEvent[]; snapshots: { after: number; state: IncidentState }[] } {
  const ctx = eventCtx(NOW);
  const events: IncidentEvent[] = detect(ID, system, ctx, { summary: "payments-api 503s at 14.2%", severity: "SEV-1", severityReason: "142× over 14.4× on 1h and 5m" });
  const snapshots: { after: number; state: IncidentState }[] = [];
  const step = (cmd: LifecycleCommand, actor: Actor) => {
    ctx.advance(MIN);
    const r = dispatch(fold(ID, events), cmd, actor, ctx);
    if (r.ok) events.push(...r.value);
    else events.push(...r.error.recorded);
    snapshots.push({ after: events.length, state: fold(ID, events) });
  };
  step({ kind: "start_attribution" }, agentActor);
  step({ kind: "decline", reason: "trace sampled out", missing: ["trace span"] }, agentActor);
  step({ kind: "reviewer_input", note: "trace found in Tempo" }, human);
  step({ kind: "attribute", cause, evidence: ["MET-A598", "LOG-A567", "SPN-A1"], ruledOut: ["ledger-service down: 8/8 ready"] }, agentActor);
  step({ kind: "confirm_attribution", correction: { field: "intent", before: "ambiguous", after: "mistake", note: "not an emergency" } }, human);
  step({ kind: "plan", planId: "PLAN-1", summary: "revert a41f9c2 via Git" }, agentActor);
  step({ kind: "request_approval", actionId: "ACT-2", approverRole: "platform-engineer", reason: "human change 8 min ago" }, agentActor);
  step({ kind: "approve", actionId: "ACT-2", note: "go" }, human);
  step({ kind: "complete_execution", actionId: "ACT-2", before: "20", after: "200" }, agentActor);
  step({ kind: "close", recovery: "too early", budgetConsumedFraction: 0.01 }, human); // refused: no verification
  step({ kind: "not_recovered", reason: "error rate still 14%" }, agentActor);
  step({ kind: "escalate", reason: "fix did not help" }, agentActor);
  step({ kind: "resume", note: "on-call takes over" }, human);
  step({ kind: "execute_auto", actionId: "ACT-3" }, agentActor);
  step({ kind: "complete_execution", actionId: "ACT-3", before: "10", after: "1024" }, agentActor);
  step({ kind: "record_verification", verification: { causeRemoved: true, symptomResolved: true, recovered: true, heldForMs: 300_000, reason: "0.05% for 5 min" } }, agentActor);
  step({ kind: "close", recovery: "pool restored; 0.05% held 5 min", budgetConsumedFraction: 0.0164 }, human);
  step({ kind: "reopen", reason: "errors returned at 03:10" }, human);
  return { events, snapshots };
}

describe("replay: fold(events) rebuilds the incident", () => {
  const { events, snapshots } = incidentStream();

  it("the stream walks the whole lifecycle and ends reopened", () => {
    const s = fold(ID, events);
    expect(s.status).toBe("ATTRIBUTING");
    expect(s.closures).toHaveLength(1);
    expect(s.escalations).toHaveLength(1);
    expect(s.reopenings).toHaveLength(1);
    expect(s.decisions.corrections.map((c) => c.field)).toEqual(["review", "intent"]);
    expect(events.filter((e) => e.type === "transition_refused")).toHaveLength(1);
  });

  it("folding twice gives the same state (deterministic)", () => {
    expect(fold(ID, events)).toEqual(fold(ID, events));
  });

  it("folding one event at a time equals folding the whole stream", () => {
    const incremental = events.reduce(apply, fold(ID, []));
    expect(incremental).toEqual(fold(ID, events));
  });

  it("every prefix rebuilds the state as it was at that moment (time travel)", () => {
    for (const snap of snapshots) expect(fold(ID, events.slice(0, snap.after))).toEqual(snap.state);
  });

  it("a JSON round trip (as from a database) rebuilds the same state", () => {
    const stored = JSON.parse(JSON.stringify(events)) as IncidentEvent[];
    expect(fold(ID, stored)).toEqual(JSON.parse(JSON.stringify(fold(ID, events))));
  });

  it("the folded state carries the full event list: nothing is dropped or rewritten", () => {
    const s = fold(ID, events);
    expect(s.events).toEqual(events);
    expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
    const ts = events.map((e) => e.ts);
    expect(ts).toEqual([...ts].sort((a, b) => a - b));
  });

  it("state questions are projections of the stream (CQRS): status history equals the status_changed events", () => {
    const fromEvents = events.filter((e) => e.type === "status_changed").map((e) => (e.payload as { to: string }).to);
    const fromSnapshots = snapshots.map((s) => s.state.status).filter((st, i, all) => i === 0 || st !== all[i - 1]);
    expect(fromEvents).toEqual(fromSnapshots);
  });

  it("closure, budget and the reason for reopening survive a rebuild", () => {
    const s = fold(ID, JSON.parse(JSON.stringify(events)));
    expect(s.closures[0]).toMatchObject({ recovery: "pool restored; 0.05% held 5 min", budgetConsumedFraction: 0.0164 });
    expect(s.reopenings[0].reason).toBe("errors returned at 03:10");
    expect(s.escalations[0]).toMatchObject({ reason: "fix did not help", from: "PLANNING" });
  });
});

describe("replay: agent trajectories are rebuilt from emitted steps", () => {
  const A = scenario("A");
  const bundle = bundleFor(A, evidenceFromScenario(A));
  async function runOnce() {
    const emitted: string[] = []; // what an event store would hold: one serialised event per step
    const run = await runAgent({
      incidentId: "INC-A",
      evaluationMs: A.evaluationMs,
      symptomService: symptomServiceOf(A),
      reasoning: new RulesReasoning(),
      tools: createFixtureTools(A),
      control: { autonomy: () => "L2", killSwitch: () => false },
      clock: steppingClock(A.evaluationMs),
      services: bundle.services,
      emergencyPattern: config.safety.emergencyPattern,
      facts: A.context,
      onStep: (s) => emitted.push(JSON.stringify({ type: "agent_step", entityId: "INC-A", step: s })),
    });
    return { run, emitted };
  }

  it("the emitted step events rebuild the trajectory's order, stages, tools and digests", async () => {
    const { run, emitted } = await runOnce();
    const rebuilt = emitted.map((e) => (JSON.parse(e) as { step: TrajectoryStep }).step);
    expect(rebuilt.map((s) => s.n)).toEqual(rebuilt.map((_, i) => i + 1));
    const skeleton = (t: TrajectoryStep[]) => t.map((s) => [s.n, s.stage, s.tool ?? "", s.inputDigest, s.resultSummary]);
    expect(skeleton(rebuilt)).toEqual(skeleton(run.trajectory));
  });

  // Regression: model steps get their output/loop guardrail verdicts after they are recorded, so the loop
  // holds them back until they are final. Anything persisting steps from onStep (event store, SSE) must see
  // the "output.schema: reject" / "budget.loop_detection: stop" verdicts that Section 20 requires.
  it("model-step guardrail verdicts reach the steps emitted through onStep", async () => {
    const { run, emitted } = await runOnce();
    const rebuilt = emitted.map((e) => (JSON.parse(e) as { step: TrajectoryStep }).step);
    expect(rebuilt).toEqual(JSON.parse(JSON.stringify(run.trajectory)));
  });

  it("each step records input digest, reasoning summary, tool, args, result, guardrails, duration and tokens", async () => {
    const { run } = await runOnce();
    for (const s of run.trajectory) {
      expect(s.inputDigest).toMatch(/^[0-9a-f]{16}$/);
      expect(s.reasoningSummary.length).toBeGreaterThan(0);
      expect(s.resultSummary.length).toBeGreaterThan(0);
      expect(Array.isArray(s.guardrails)).toBe(true);
      expect(typeof s.durationMs).toBe("number");
      expect(typeof s.tokens).toBe("number");
      if (s.tool) expect(s.args).toBeDefined();
    }
  });

  it("re-running the same inputs replays the same trajectory (same digests, tools and verdicts)", async () => {
    const a = (await runOnce()).run;
    const b = (await runOnce()).run;
    const shape = (t: TrajectoryStep[]) => t.map((s) => [s.stage, s.tool ?? "", s.inputDigest, s.guardrails.map((g) => `${g.guard}:${g.verdict}`).join(",")]);
    expect(shape(b.trajectory)).toEqual(shape(a.trajectory));
    expect(b.attribution).toEqual(a.attribution);
    expect(b.plan).toEqual(a.plan);
  });

});
