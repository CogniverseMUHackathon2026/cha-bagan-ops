// Feature 1 (login and authentication) regression tests, no database needed:
//  - every API route is authenticated by default: handle() answers 401 without a session and runs the handler as
//    the signed-in person with one; only `public` endpoints skip it;
//  - the acting identity comes from the session, never from a body `actor`: naming another person, a platform
//    component or a role the session does not give is refused (403), and no session at all is 401;
//  - approve / reject is an admin's decision: an engineer is refused (403 ADMIN_REQUIRED) with nothing recorded; an
//    admin's approval is recorded under the admin's own account; an approval cannot bypass the kill switch;
//  - passwords are stored as salted scrypt hashes and checked in constant time.

import { beforeAll, describe, expect, it, vi } from "vitest";
import { detect, dispatch, fold, type Actor, type IncidentEvent, type LifecycleCommand, type ProposedAction } from "@ops/core";
import { hashPassword, verifyPassword } from "@ops/adapters/src/db/authStore";
import { currentPrincipal, type Principal } from "../../apps/web/src/server/auth/principal";
import { parseActor, requireHuman } from "../../apps/web/src/server/incidents/actors";
import { decideApproval, executeAction } from "../../apps/web/src/server/incidents/commands";
import type { IncidentCtx } from "../../apps/web/src/server/incidents/context";
import { HttpError } from "../../apps/web/src/server/incidents/errors";
import { MIN, agentActor, config, eventCtx, system } from "../helpers";
import { ADMIN, ENGINEER, as } from "./principals";

/* eslint-disable @typescript-eslint/no-explicit-any */

// handle() resolves the session through server/auth/session (cookies + the store); here the session is a variable.
let sessionUser: Principal | null = null;
vi.mock("../../apps/web/src/server/auth/session", () => ({ getSessionUser: async () => sessionUser }));
const { handle } = await import("../../apps/web/src/server/http");

async function codeOf(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === "function" ? p() : p);
    return "OK";
  } catch (e) {
    if (e instanceof HttpError) return e.code;
    throw e;
  }
}
const sync = (fn: () => unknown) => {
  try {
    fn();
    return "OK";
  } catch (e) {
    if (e instanceof HttpError) return `${e.status} ${e.code}`;
    throw e;
  }
};

describe("API routes are authenticated by default (handle)", () => {
  it("no session: 401 UNAUTHENTICATED and the handler never runs", async () => {
    sessionUser = null;
    let ran = false;
    const r = await handle(async () => {
      ran = true;
      return Response.json({});
    });
    expect(r.status).toBe(401);
    expect((await r.json()).error).toBe("UNAUTHENTICATED");
    expect(ran).toBe(false);
  });

  it("with a session the handler runs as the signed-in person", async () => {
    sessionUser = ENGINEER;
    const r = await handle(async () => Response.json({ me: currentPrincipal() }));
    expect(r.status).toBe(200);
    expect((await r.json()).me).toMatchObject({ id: ENGINEER.id, role: "engineer" });
    sessionUser = null;
  });

  it("only endpoints marked public skip the session (sign-in, liveness)", async () => {
    sessionUser = null;
    const r = await handle(async () => Response.json({ ok: true }), { public: true });
    expect(r.status).toBe(200);
  });
});

describe("the acting identity comes from the session, never from the request body", () => {
  it("no signed-in person: 401, whatever the body claims", () => {
    expect(sync(() => parseActor({ actor: "sre-demo" }))).toBe("401 UNAUTHENTICATED");
    expect(sync(() => parseActor(null))).toBe("401 UNAUTHENTICATED");
  });

  it("no actor in the body: the signed-in person, with the session's role", async () => {
    expect(await as(ENGINEER, async () => parseActor(null))).toEqual({ id: ENGINEER.id, role: "engineer", kind: "human" });
    expect(await as(ADMIN, async () => parseActor({}))).toEqual({ id: ADMIN.id, role: "admin", kind: "human" });
  });

  it.each([
    ["another person", { actor: "sre-demo" }],
    ["a former directory approver", { actor: "platform-demo" }],
    ["the admin, by an engineer", { actor: ADMIN.id }],
    ["a platform component", { actor: "platform" }],
    ["the planner where the route's component is the verifier", { actor: "planner" }],
    ["the person claiming the system kind", { actor: ENGINEER.id, actor_kind: "system" }],
    ["an agent kind for the person", { actor_kind: "agent" }],
  ])("body actor spoofing is refused: %s → 403 ACTOR_MISMATCH", async (_label, body) => {
    expect(await as(ENGINEER, async () => sync(() => parseActor(body as any, { required: false, fallback: "verifier" })))).toBe("403 ACTOR_MISMATCH");
  });

  it("a role the session does not give is refused (403 ROLE_MISMATCH)", async () => {
    expect(await as(ENGINEER, async () => sync(() => parseActor({ role: "admin" })))).toBe("403 ROLE_MISMATCH");
    expect(await as(ENGINEER, async () => sync(() => parseActor({ role: "platform-engineer" })))).toBe("403 ROLE_MISMATCH");
    expect(await as(ENGINEER, async () => sync(() => parseActor({ role: "engineer" })))).toBe("OK");
  });

  it("the route's own component (planner / verifier) acts when the body names nobody; an agent is only ever an agent", async () => {
    expect(await as(ENGINEER, async () => parseActor({}, { required: false, fallback: "planner" }))).toEqual({ id: "planner", role: "platform", kind: "system" });
    expect(await as(ENGINEER, async () => parseActor({ actor: "auto-agent" }))).toEqual({ id: "auto-agent", role: "agent", kind: "agent" });
    expect(await as(ENGINEER, async () => sync(() => parseActor({ actor: "auto-agent", role: "sre-on-call" })))).toBe("403 ROLE_MISMATCH");
  });

  it("human checkpoints need the signed-in person; admin-only ones need the admin role", async () => {
    await as(ENGINEER, async () => {
      expect(sync(() => requireHuman(parseActor(null), "Closing"))).toBe("OK");
      expect(sync(() => requireHuman(parseActor(null), "Approving", ["admin"]))).toBe("403 ADMIN_REQUIRED");
      expect(sync(() => requireHuman(agentActor, "Closing"))).toBe("403 HUMAN_REQUIRED");
      expect(sync(() => requireHuman(system, "Closing"))).toBe("403 HUMAN_REQUIRED");
      expect(sync(() => requireHuman({ id: "sre-demo", role: "sre-on-call", kind: "human" }, "Closing"))).toBe("403 ACTOR_MISMATCH");
    });
    await as(ADMIN, async () => expect(sync(() => requireHuman(parseActor(null), "Approving", ["admin"]))).toBe("OK"));
  });
});

// ---------- approvals: an incident in PLANNING with one DestinationRule action (approver role platform-engineer) ----------

const NOW = Date.parse("2026-12-03T02:05:00+06:00");
const RUN_ID = "RUN-AUTH";
const VERSION = "cfg-auth";
const cause = { id: "REV-1", objectKind: "DestinationRule", objectName: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections", previousValue: "200", currentValue: "20", changeEvent: "a41f9c2" };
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
const PLAN = { id: "PLAN-1", incidentId: "", actions: [breaker], summary: "break the circuit", createdAtMs: NOW } as any;

beforeAll(() => {
  const g = globalThis as any;
  g.__opsAnalysisV3 ??= new Map();
  const analysis = { config, facts: { changeRecords: [], gitops: null }, gitops: null, revisions: [], telemetry: { degraded: false } };
  g.__opsAnalysisV3.set(`${RUN_ID}@${VERSION}@fixture`, { p: Promise.resolve(analysis), expiresAtMs: Number.POSITIVE_INFINITY });
});

function planningIncident(id: string): IncidentEvent[] {
  const ctx = eventCtx(NOW - 10 * MIN, `EV-${id}`);
  const events: IncidentEvent[] = detect(id, system, ctx, { summary: "payments-api 503s", severity: "SEV-1", severityReason: "test" });
  const script: [LifecycleCommand, Actor][] = [
    [{ kind: "start_attribution" }, agentActor],
    [{ kind: "attribute", cause, evidence: ["MET-1"], ruledOut: ["ledger-service down: 8/8 ready"] } as never, agentActor],
    [{ kind: "plan", planId: "PLAN-1", summary: "break the circuit" }, system],
  ];
  for (const [cmd, actor] of script) {
    ctx.advance(MIN);
    const r = dispatch(fold(id, events), cmd, actor, ctx);
    if (!r.ok) throw new Error(`${cmd.kind}: ${r.error.message}`);
    events.push(...r.value);
  }
  return events;
}

function fakeCtx(id: string, settings: { autonomy: string; killSwitch: boolean } = { autonomy: "L2", killSwitch: false }) {
  const events = planningIncident(id);
  const appended: IncidentEvent[] = [];
  const rowOf = () => {
    const state = fold(id, [...events, ...appended]);
    return { state, id, number: 1, createdAtMs: NOW, updatedAtMs: NOW, runId: RUN_ID, scenarioId: "A", service: "payments-api", status: state.status, version: events.length + appended.length, clockAnchorMs: NOW, wallAnchorMs: Date.now(), summary: "t", severity: "SEV-1" };
  };
  const ctx = {
    sql: (async () => []) as any,
    config: { current: async () => ({ version: VERSION }) },
    telemetry: { name: "fixture" },
    scenarios: { getRun: async (runId: string) => ({ id: runId, scenarioId: "A" }) },
    settings: { get: async () => ({ ...settings, effectiveAutonomy: settings.killSwitch ? "L0" : settings.autonomy, gitCiDelayMs: 0, updatedBy: "t", updatedAtMs: 0 }) },
    incidents: {
      load: async () => {
        const row = rowOf();
        return { row, events: [...events, ...appended], state: row.state };
      },
      plans: async () => [{ ...PLAN, incidentId: id }],
      executedActionsSince: async () => 0,
      append: async (_id: string, evs: IncidentEvent[]) => {
        appended.push(...evs);
        return rowOf();
      },
    },
  } as unknown as IncidentCtx;
  return { ctx, appended };
}

describe("approve / reject is an admin's decision, recorded under the admin's account", () => {
  it("fixture check: the incident is PLANNING and the action needs an approval at L2", async () => {
    const f = fakeCtx("INC-AU0");
    expect((await (f.ctx as any).incidents.load()).state.status).toBe("PLANNING");
  });

  it("an engineer cannot approve or reject (403 ADMIN_REQUIRED); nothing is decided", async () => {
    const f = fakeCtx("INC-AU1");
    expect(await codeOf(as(ENGINEER, () => decideApproval(f.ctx, "INC-AU1", { decision: "approve", action_id: "ACT-1-1", reason: "looks fine" })))).toBe("ADMIN_REQUIRED");
    expect(await codeOf(as(ENGINEER, () => decideApproval(f.ctx, "INC-AU1", { decision: "reject", action_id: "ACT-1-1", reason: "no" })))).toBe("ADMIN_REQUIRED");
    expect(f.appended.map((e) => e.type)).not.toContain("approval_decided");
  });

  it("an engineer cannot approve by naming an approver in the body (403 ACTOR_MISMATCH)", async () => {
    const f = fakeCtx("INC-AU2");
    for (const spoof of ["platform-demo", "sre-demo", ADMIN.id]) {
      expect(await codeOf(as(ENGINEER, () => decideApproval(f.ctx, "INC-AU2", { decision: "approve", action_id: "ACT-1-1", actor: spoof, reason: "r" })))).toBe("ACTOR_MISMATCH");
    }
    expect(await codeOf(as(ENGINEER, () => decideApproval(f.ctx, "INC-AU2", { decision: "approve", action_id: "ACT-1-1", role: "platform-engineer", reason: "r" })))).toBe("ROLE_MISMATCH");
    expect(f.appended.map((e) => e.type)).not.toContain("approval_decided");
  });

  it("signed out: 401, nothing recorded", async () => {
    const f = fakeCtx("INC-AU3");
    expect(await codeOf(decideApproval(f.ctx, "INC-AU3", { decision: "approve", action_id: "ACT-1-1", actor: "platform-demo", reason: "r" }))).toBe("UNAUTHENTICATED");
    expect(f.appended).toHaveLength(0);
  });

  it("an admin approves: the decision is recorded under the admin's account, in the action's approver role", async () => {
    const f = fakeCtx("INC-AU4");
    const r: any = await as(ADMIN, () => decideApproval(f.ctx, "INC-AU4", { decision: "approve", action_id: "ACT-1-1", reason: "breaker is reversible" }));
    const decided = f.appended.find((e) => e.type === "approval_decided")!;
    expect(decided).toBeTruthy();
    expect(decided.actor).toEqual({ id: ADMIN.id, role: "platform-engineer", kind: "human" });
    expect(decided.payload).toMatchObject({ approverAccount: ADMIN.id, approverAppRole: "admin", approverRole: "platform-engineer" });
    expect(r.approval).toMatchObject({ approvedBy: ADMIN.id, role: "platform-engineer", approverKind: "human" });
  });

  it("an admin rejects: recorded under the admin's account", async () => {
    const f = fakeCtx("INC-AU5");
    await as(ADMIN, () => decideApproval(f.ctx, "INC-AU5", { decision: "reject", action_id: "ACT-1-1", reason: "not during the batch window" }));
    const decided = f.appended.find((e) => e.type === "approval_decided")!;
    expect(decided.actor.id).toBe(ADMIN.id);
  });

  it("an engineer may still request an approval (PLANNING → AWAITING_APPROVAL)", async () => {
    const f = fakeCtx("INC-AU6");
    const r: any = await as(ENGINEER, () => decideApproval(f.ctx, "INC-AU6", { decision: "request", action_id: "ACT-1-1", reason: "please review" }));
    expect(r.incident.status).toBe("AWAITING_APPROVAL");
    expect(f.appended.find((e) => e.type === "approval_requested")!.actor.id).toBe(ENGINEER.id);
  });

  it("an admin's approval cannot bypass the kill switch (409 GUARD_REFUSED, nothing approved)", async () => {
    const f = fakeCtx("INC-AU7", { autonomy: "L2", killSwitch: true });
    expect(await codeOf(as(ADMIN, () => decideApproval(f.ctx, "INC-AU7", { decision: "approve", action_id: "ACT-1-1", reason: "approve anyway" })))).toBe("GUARD_REFUSED");
    expect(f.appended.map((e) => e.type)).not.toContain("approval_decided");
    expect(f.appended.map((e) => e.type)).toContain("transition_refused");
  });
});

describe("approval is separate from execution, and execution re-checks every guard", () => {
  it("approved while the kill switch was off, then the kill switch engages: executing the approved action is refused (409 KILL_SWITCH), nothing runs", async () => {
    const settings = { autonomy: "L2", killSwitch: false };
    const f = fakeCtx("INC-AU8", settings);
    await as(ADMIN, () => decideApproval(f.ctx, "INC-AU8", { decision: "approve", action_id: "ACT-1-1", reason: "breaker is reversible" }));
    expect(f.appended.map((e) => e.type)).toContain("approval_decided");
    expect(f.appended.map((e) => e.type)).not.toContain("action_executed");
    settings.killSwitch = true;
    const before = f.appended.length;
    expect(await codeOf(as(ENGINEER, () => executeAction(f.ctx, "INC-AU8", { action_id: "ACT-1-1", idempotency_key: "k-au8" })))).toBe("KILL_SWITCH");
    expect(f.appended.slice(before).map((e) => e.type)).not.toContain("action_executed");
  });

  it("executing is the signed-in person's act; naming someone else in the body is refused (403 ACTOR_MISMATCH)", async () => {
    const f = fakeCtx("INC-AU9");
    await as(ADMIN, () => decideApproval(f.ctx, "INC-AU9", { decision: "approve", action_id: "ACT-1-1", reason: "ok" }));
    expect(await codeOf(as(ENGINEER, () => executeAction(f.ctx, "INC-AU9", { action_id: "ACT-1-1", idempotency_key: "k-au9", actor: ADMIN.id })))).toBe("ACTOR_MISMATCH");
    expect(await codeOf(executeAction(f.ctx, "INC-AU9", { action_id: "ACT-1-1", idempotency_key: "k-au9b" }))).toBe("UNAUTHENTICATED");
  });
});

describe("passwords", () => {
  it("are stored as salted scrypt hashes and verified in constant time", async () => {
    const a = await hashPassword("correct horse battery");
    const b = await hashPassword("correct horse battery");
    expect(a).toMatch(/^scrypt\$\d+\$\d+\$\d+\$[^$]+\$[^$]+$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain("correct horse");
    expect(await verifyPassword("correct horse battery", a)).toBe(true);
    expect(await verifyPassword("correct horse batterY", a)).toBe(false);
    expect(await verifyPassword("", a)).toBe(false);
    expect(await verifyPassword("x", "not-a-hash")).toBe(false);
  });

  it("short passwords are refused", async () => {
    await expect(hashPassword("short")).rejects.toThrow(/8 characters/);
  });
});
