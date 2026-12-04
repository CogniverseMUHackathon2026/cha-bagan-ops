// P0 regression (server wiring of the per-hour executed-action budget): loadIncident reads how many actions the
// platform executed in the last wall-clock hour from the incident store, and the incident gate (gateFor, used by
// approve and execute) refuses the next action at the configured limit. Runs against an in-memory IncidentCtx.

import { beforeAll, describe, expect, it } from "vitest";
import { detect, dispatch, fold, type Actor, type IncidentEvent, type LifecycleCommand, type ProposedAction } from "@ops/core";
import type { IncidentCtx } from "../../apps/web/src/server/incidents/context";
import { gateFor, loadIncident } from "../../apps/web/src/server/incidents/service";
import { MIN, agentActor, config, eventCtx, system } from "../helpers";

/* eslint-disable @typescript-eslint/no-explicit-any */

const NOW = Date.parse("2026-12-03T02:05:00+06:00");
const RUN_ID = "RUN-BUDGET";
const VERSION = "cfg-budget";
const LIMIT = (config.safety as Record<string, unknown>).maxExecutedActionsPerHour as number;

const breaker: ProposedAction = {
  id: "ACT-1-1",
  level: "circuit_break",
  ladderIndex: 2,
  title: "Circuit-break calls to ledger-service",
  description: "",
  target: { kind: "DestinationRule", name: "ledger-service", field: "outlierDetection" },
  args: { upstream: "ledger-service", mode: "fail_fast" },
  idempotency: "idempotent",
  reversible: true,
  reversibility: "remove the temporary breaker",
  blastRadius: { scope: "single_route", objects: ["DestinationRule/ledger-service"], services: ["payments-api"], description: "one upstream route" },
  channel: "mesh_runtime",
  allowlisted: true,
  rationale: "",
};

const analysis = { config, facts: { changeRecords: [], gitops: null }, gitops: null, revisions: [], telemetry: { degraded: false } };

beforeAll(() => {
  const g = globalThis as any;
  g.__opsAnalysisV3 ??= new Map();
  g.__opsAnalysisV3.set(`${RUN_ID}@${VERSION}@fixture`, { p: Promise.resolve(analysis), expiresAtMs: Number.POSITIVE_INFINITY });
});

function incident(id: string): IncidentEvent[] {
  const ctx = eventCtx(NOW - 10 * MIN, `EV-${id}`);
  const events: IncidentEvent[] = detect(id, system, ctx, { summary: "payments-api 503s", severity: "SEV-1", severityReason: "test" });
  const script: [LifecycleCommand, Actor][] = [[{ kind: "start_attribution" }, agentActor]];
  for (const [cmd, actor] of script) {
    ctx.advance(MIN);
    const r = dispatch(fold(id, events), cmd, actor, ctx);
    if (!r.ok) throw new Error(r.error.message);
    events.push(...r.value);
  }
  return events;
}

function fakeCtx(id: string, executedLastHour: number, seen: { sinceMs?: number }) {
  const events = incident(id);
  const state = fold(id, events);
  const row = { state, id, number: 1, createdAtMs: NOW, updatedAtMs: NOW, runId: RUN_ID, scenarioId: "A", service: "payments-api", status: state.status, version: events.length, clockAnchorMs: NOW, wallAnchorMs: Date.now() };
  return {
    sql: (async () => []) as any,
    config: { current: async () => ({ version: VERSION }) },
    telemetry: { name: "fixture" },
    scenarios: { getRun: async (runId: string) => ({ id: runId, scenarioId: "A" }) },
    settings: { get: async () => ({ autonomy: "L3", killSwitch: false, effectiveAutonomy: "L3", gitCiDelayMs: 0, updatedBy: "t", updatedAtMs: 0 }) },
    incidents: {
      load: async () => ({ row, events, state }),
      plans: async () => [],
      executedActionsSince: async (sinceMs: number) => {
        seen.sinceMs = sinceMs;
        return executedLastHour;
      },
    },
  } as unknown as IncidentCtx;
}

describe("server gate enforces the per-hour executed-action budget (P0)", () => {
  it("loadIncident reads the platform's executed actions over the last wall-clock hour", async () => {
    const seen: { sinceMs?: number } = {};
    const before = Date.now();
    const l: any = await loadIncident(fakeCtx("INC-B1", 4, seen), "INC-B1");
    expect(l.executedActionsLastHour).toBe(4);
    expect(seen.sinceMs).toBeGreaterThanOrEqual(before - 60 * MIN - 1000);
    expect(seen.sinceMs).toBeLessThanOrEqual(Date.now() - 60 * MIN);
  });

  it("under the limit the action runs at L3; at the limit gateFor refuses it (blocked by the budget, escalated)", async () => {
    const under: any = await loadIncident(fakeCtx("INC-B2", LIMIT - 1, {}), "INC-B2");
    expect(gateFor(under, breaker).outcome).toBe("execute");
    const at: any = await loadIncident(fakeCtx("INC-B3", LIMIT, {}), "INC-B3");
    const d = gateFor(at, breaker);
    expect(d.outcome).toBe("refused");
    expect(d.blockedBy).toBe("action_budget");
    expect(d.escalate).toBe(true);
  });
});
