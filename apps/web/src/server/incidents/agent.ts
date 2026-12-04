// Runs the core's bounded agent for an incident with the configured reasoning adapter and the fixture tools
// over the incident's stored telemetry. The agent never changes incident state: its steps and proposals are
// appended as agent_* events (Event Sourcing), and the trajectory is rebuilt from them (CQRS).

import { randomUUID } from "node:crypto";
import { runAgent, type AgentRun, type Reasoning, type TrajectoryStep } from "@ops/core";
import { createReasoningFromEnv, ResilientReasoning, type ReasoningSelection } from "@ops/adapters";
import { createFixtureTools } from "@ops/adapters/src/agent-tools/fixtureTools";
import type { ScenarioData } from "@ops/adapters/src/fixtures/loadScenario";
import type { PlatformSettings } from "@ops/adapters/src/db/incidentStore";
import { repoRoot } from "../paths";
import type { IncidentCtx } from "./context";
import { parseActor } from "./actors";
import { eventCtx, loadIncident } from "./service";
import { makeEvent, type Actor } from "@ops/core";

const g = globalThis as unknown as { __opsReasoning?: { reasoning: Reasoning; selection: ReasoningSelection } };

/** One reasoning adapter per process, so its circuit breaker state survives across requests. */
export function reasoningAdapter() {
  g.__opsReasoning ??= createReasoningFromEnv(process.env, { cwd: repoRoot() });
  return g.__opsReasoning;
}

export function reasoningStatus() {
  const r = g.__opsReasoning;
  const { selection } = r ?? { selection: undefined };
  const sel = selection ?? createReasoningFromEnv(process.env, { cwd: repoRoot() }).selection;
  const resilient = r?.reasoning instanceof ResilientReasoning ? r.reasoning : null;
  return {
    adapter: sel.adapter,
    requested: sel.requested,
    model: sel.model ?? null,
    keyPresent: sel.keyPresent,
    degradedReason: sel.degradedReason ?? null,
    breaker: resilient ? resilient.breaker.state : "n/a",
    lastFailure: resilient?.lastFailure ?? null,
    initialised: !!r,
  };
}

const AGENT: Actor = { id: "auto-agent", role: "agent", kind: "agent" };

export async function runAgentForIncident(ctx: IncidentCtx, id: string, body: Record<string, unknown> | null) {
  const startedBy = parseActor(body, { required: false, fallback: "sre-demo" });
  const l = await loadIncident(ctx, id);
  const a = l.analysis;
  const run = a.run;

  // The tools read the incident's stored telemetry (not the fixture file), so a replayed run is what the agent sees.
  const data: ScenarioData = {
    id: run.scenarioId,
    title: run.title,
    description: run.description,
    windowStartMs: run.windowStartMs,
    windowEndMs: run.windowEndMs,
    evaluationMs: run.evaluationMs,
    requests: [],
    metrics: a.metrics,
    logs: a.logs,
    spans: a.spans,
    revisions: a.revisions,
    context: run.context,
  };
  const tools = createFixtureTools(data);
  const { reasoning } = reasoningAdapter();
  const agentRunId = `AGR-${randomUUID().slice(0, 8)}`;

  // Human controls are re-read during the run, so the kill switch stops it within one step.
  let settings: PlatformSettings = l.settings;
  let polling = true;
  const poll = (async () => {
    while (polling) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        settings = await ctx.settings.get();
      } catch {
        /* keep the last known settings */
      }
    }
  })();

  // Steps are appended in order as they happen (a promise chain), never touching lifecycle state.
  let chain: Promise<unknown> = ctx.incidents.append(id, [
    makeEvent(eventCtx(l.nowMs), id, "agent_run_started" as never, AGENT, { agentRunId, startedBy: startedBy.id, autonomy: settings.effectiveAutonomy, adapter: reasoning.name }),
  ]);
  const onStep = (step: TrajectoryStep) => {
    chain = chain.then(() => ctx.incidents.append(id, [makeEvent(eventCtx(l.nowMs), id, "agent_step" as never, AGENT, { agentRunId, ...step })]));
  };

  const edgeErrors = a.metrics
    .filter((m) => m.name === "http_requests_errors_total" && m.labels.reporter === "gateway-edge")
    .sort((x, y) => y.value - x.value)[0];

  let result: AgentRun;
  try {
    result = await runAgent({
      incidentId: id,
      evaluationMs: run.evaluationMs,
      symptomService: edgeErrors?.labels.service ?? a.failingService,
      reasoning,
      tools,
      control: { autonomy: () => settings.autonomy, killSwitch: () => settings.killSwitch },
      clock: { now: () => Date.now() },
      services: a.config.services.map((s) => ({ id: s.id, owner: s.owner, edgePath: s.edgePath })),
      emergencyPattern: a.config.safety.emergencyPattern,
      facts: run.context,
      onStep,
    });
  } finally {
    polling = false;
    await poll;
  }
  await chain;
  const { trajectory: _t, ...summary } = result;
  await ctx.incidents.append(id, [
    makeEvent(eventCtx(l.nowMs), id, "agent_run_finished" as never, AGENT, {
      agentRunId,
      ...summary,
      steps: result.trajectory.length,
      toolCalls: tools.calls.map((c) => c.tool),
      note: "Proposals only: a human confirms the attribution and approves actions; incident state was not changed by the agent",
    }),
  ]);
  const after = await ctx.incidents.get(id);
  return { agentRunId, status: result.status, reason: result.reason, adapter: result.adapter, degraded: result.degraded, autonomy: result.autonomy, usage: result.usage, attribution: result.attribution ?? null, plan: result.plan ?? null, prPreview: result.prPreview ?? null, injectionFlags: result.injectionFlags, steps: result.trajectory.length, incidentStatus: after?.status ?? l.row.status, incidentStatusUnchanged: after?.status === l.row.status };
}

export async function trajectoryOf(ctx: IncidentCtx, id: string, agentRunId?: string | null) {
  const l = await ctx.incidents.get(id);
  if (!l) return null;
  const events = await ctx.incidents.events(id, { types: ["agent_run_started", "agent_step", "agent_run_finished"] });
  const runs = new Map<string, { agentRunId: string; startedAt: string; startedBy: string; adapter: string; autonomy: string; finished: Record<string, unknown> | null; steps: Record<string, unknown>[] }>();
  for (const e of events) {
    const type = e.type as string;
    const p = e.payload as Record<string, unknown>;
    const rid = String(p.agentRunId);
    if (agentRunId && rid !== agentRunId) continue;
    if (type === "agent_run_started") {
      runs.set(rid, { agentRunId: rid, startedAt: new Date(e.recordedAtMs).toISOString(), startedBy: String(p.startedBy), adapter: String(p.adapter), autonomy: String(p.autonomy), finished: null, steps: [] });
    } else {
      const r = runs.get(rid);
      if (!r) continue;
      if (type === "agent_step") {
        const { agentRunId: _r, ...step } = p;
        r.steps.push({ ...step, eventVersion: e.version });
      } else {
        const { agentRunId: _r, ...fin } = p;
        r.finished = fin;
      }
    }
  }
  return { incidentId: id, runs: [...runs.values()].reverse() };
}
