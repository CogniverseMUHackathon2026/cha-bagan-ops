// P0 regression: POST /plans from the planner (or the agent) must honour the kill switch and the autonomy level.
// A plan proposal is L1 work (the agent's propose_plan tool needs L1); with the kill switch on, every incident is
// at L0 (observe only), so a queued or delayed planner call must be refused and leave the incident unchanged.
// Humans keep their checkpoints: the signed-in person may still create or edit a plan (nothing executes from a plan).
// Every call runs as a signed-in engineer (the request's session); the body names the agent or nobody (the planner).
//
// Runs the real createPlan against an in-memory IncidentCtx (no Postgres): the incident store, settings and
// scenario store are fakes, and the run's analysis is served from the analysis cache with a stub.

import { beforeAll, describe, expect, it } from "vitest";
import { detect, dispatch, fold, type Actor, type IncidentEvent, type LifecycleCommand } from "@ops/core";
import { createPlan } from "../../apps/web/src/server/incidents/commands";
import type { IncidentCtx } from "../../apps/web/src/server/incidents/context";
import { HttpError } from "../../apps/web/src/server/incidents/errors";
import { MIN, agentActor, eventCtx, system } from "../helpers";
import { ENGINEER, as } from "./principals";

/* eslint-disable @typescript-eslint/no-explicit-any */

const NOW = Date.parse("2026-12-03T02:05:00+06:00");
const RUN_ID = "RUN-PLANCTL";
const VERSION = "cfg-planctl";
const cause = {
  id: "REV-1",
  objectKind: "DestinationRule",
  objectName: "ledger-service",
  field: "trafficPolicy.connectionPool.tcp.maxConnections",
  previousValue: "200",
  currentValue: "20",
  changeEvent: "a41f9c2",
};

/** The analysis cache key analyzeRun uses: `${run.id}@${version}@${telemetry.name}`. */
beforeAll(() => {
  const g = globalThis as any;
  g.__opsAnalysisV3 ??= new Map();
  const stub = {
    mechanism: "pool_overflow",
    failingService: "payments-api",
    constrainedService: "ledger-service",
    attribution: { mechanism: null, relatedChanges: [] },
    revisions: [],
    telemetry: { degraded: false },
  };
  g.__opsAnalysisV3.set(`${RUN_ID}@${VERSION}@fixture`, { p: Promise.resolve(stub), expiresAtMs: Number.POSITIVE_INFINITY });
});

function attributedIncident(id: string): IncidentEvent[] {
  const ctx = eventCtx(NOW - 10 * MIN, `EV-${id}`);
  const events: IncidentEvent[] = detect(id, system, ctx, { summary: "payments-api 503s", severity: "SEV-1", severityReason: "test" });
  const script: [LifecycleCommand, Actor][] = [
    [{ kind: "start_attribution" }, agentActor],
    [{ kind: "attribute", cause, evidence: ["MET-1"], ruledOut: ["ledger-service down: 8/8 ready"] } as never, agentActor],
  ];
  for (const [cmd, actor] of script) {
    ctx.advance(MIN);
    const r = dispatch(fold(id, events), cmd, actor, ctx);
    if (!r.ok) throw new Error(`${cmd.kind}: ${r.error.message}`);
    events.push(...r.value);
  }
  return events;
}

function fakeCtx(id: string, settings: { autonomy: string; killSwitch: boolean }) {
  const events = attributedIncident(id);
  const appended: IncidentEvent[] = [];
  const state = fold(id, events);
  const row = { state, id, number: 1, createdAtMs: NOW, updatedAtMs: NOW, runId: RUN_ID, scenarioId: "A", service: "payments-api", status: state.status, version: events.length, clockAnchorMs: NOW, wallAnchorMs: Date.now(), summary: "test", severity: "SEV-1" };
  const sql: any = async () => [];
  const ctx = {
    sql,
    config: { current: async () => ({ version: VERSION }) },
    telemetry: { name: "fixture" },
    scenarios: { getRun: async (runId: string) => ({ id: runId, scenarioId: "A" }) },
    settings: { get: async () => ({ ...settings, effectiveAutonomy: settings.killSwitch ? "L0" : settings.autonomy, gitCiDelayMs: 0, updatedBy: "t", updatedAtMs: 0 }) },
    incidents: {
      load: async () => ({ row, events, state }),
      plans: async () => [],
      executedActionsSince: async () => 0,
      append: async (_id: string, evs: IncidentEvent[]) => {
        appended.push(...evs);
        const after = fold(id, [...events, ...appended]);
        return { ...row, state: after, status: after.status, version: row.version + appended.length };
      },
    },
  } as unknown as IncidentCtx;
  return { ctx, appended, statusBefore: state.status };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "OK";
  } catch (e) {
    if (e instanceof HttpError) return e.code;
    throw e;
  }
}

describe("createPlan honours the kill switch and the autonomy level (P0)", () => {
  it("control: at L2 with the kill switch off, the planner's plan is recorded", async () => {
    const f = fakeCtx("INC-PC0", { autonomy: "L2", killSwitch: false });
    expect(f.statusBefore).toBe("ATTRIBUTED");
    const r: any = await as(ENGINEER, () => createPlan(f.ctx, "INC-PC0", {}));
    expect(r.plan.actions.length).toBeGreaterThan(0);
    expect(f.appended.map((e) => e.type)).toContain("plan_proposed");
  });

  it("kill switch on: a (queued/delayed) planner call is refused with KILL_SWITCH and no plan is recorded", async () => {
    const f = fakeCtx("INC-PC1", { autonomy: "L3", killSwitch: true });
    expect(await codeOf(as(ENGINEER, () => createPlan(f.ctx, "INC-PC1", {})))).toBe("KILL_SWITCH");
    expect(f.appended.map((e) => e.type)).not.toContain("plan_proposed");
    expect(f.appended.map((e) => e.type)).toContain("transition_refused");
  });

  it("autonomy L0: the agent cannot propose a plan", async () => {
    const f = fakeCtx("INC-PC2", { autonomy: "L0", killSwitch: false });
    expect(await codeOf(as(ENGINEER, () => createPlan(f.ctx, "INC-PC2", { actor: "auto-agent" })))).toBe("AUTONOMY_LEVEL");
    expect(f.appended.map((e) => e.type)).not.toContain("plan_proposed");
  });

  it("an unknown autonomy level fails closed", async () => {
    const f = fakeCtx("INC-PC3", { autonomy: "L7", killSwitch: false });
    expect(await codeOf(as(ENGINEER, () => createPlan(f.ctx, "INC-PC3", {})))).toBe("AUTONOMY_LEVEL");
    expect(f.appended.map((e) => e.type)).not.toContain("plan_proposed");
  });

  it("kill switch on: the signed-in person may still create a plan (a human checkpoint; nothing executes)", async () => {
    const f = fakeCtx("INC-PC4", { autonomy: "L2", killSwitch: true });
    const r: any = await as(ENGINEER, () => createPlan(f.ctx, "INC-PC4", { actor: ENGINEER.id, reason: "planning by hand while the agent is stopped" }));
    expect(r.plan.actions.length).toBeGreaterThan(0);
  });
});
