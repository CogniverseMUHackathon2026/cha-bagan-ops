// R17 regression ("killed after the effect, before the incident is updated"): an API instance applies an action, records
// the idempotency key DONE with an applied outcome, and dies before step 7 appends complete_execution / action_executed.
// A retry with the same key is a replay; it must complete the incident from the RECORDED outcome (never re-running the
// side effect), exactly once, even when two instances replay at the same time. A replay of a completed execution, a
// GitOps "accepted" outcome and a failed one are left as they were.
//
// Drives the same pieces executeAction uses on its replay path (apps/web/src/server/incidents/commands.ts):
// executeOnce with a no-op command, then appendCompletion with stillNeeded = completionMissing, against the real event
// store and idempotency store. Two connection pools stand in for two API instances. Skips when Postgres is unreachable.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detect, dispatch, executeOnce, fold, type Actor, type ExecutionOutcome, type IncidentEvent, type LifecycleCommand, type RemediationCommand } from "@ops/core";
import { PgScenarioStore, createDb, type Sql } from "@ops/adapters";
import { PgIdempotencyStore, PgIncidentStore } from "@ops/adapters/src/db/incidentStore";
import { MIN, agentActor, eventCtx, system } from "../helpers";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "./pg";
import { appendCompletion, completionMissing, recoverableOutcome, type CompletionSnapshot, type CompletionSpec } from "../../apps/web/src/server/incidents/completion";

const PG = await pgAvailable();
const NOW = Date.parse("2026-12-03T02:05:00+06:00");
const cause = { objectKind: "DestinationRule", objectName: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections", previousValue: "200", currentValue: "20", changeEvent: "a41f9c2" };
const approver: Actor = { id: "rakib", role: "platform-engineer", kind: "human" };
const applied: ExecutionOutcome = { status: "applied", detail: "maxConnections 20 → 200", before: "20", after: "200" };

describe("recoverableOutcome (which replays may recover a lost completion)", () => {
  const ok = { level: "approval", route: "simulated", planCurrent: true };
  it("only an applied, non-escalation action of the current plan, never a GitOps route", () => {
    expect(recoverableOutcome(applied, ok)).toBe(true);
    expect(recoverableOutcome({ status: "accepted", detail: "PR opened" }, ok)).toBe(false);
    expect(recoverableOutcome(applied, { ...ok, route: "gitops" })).toBe(false);
    expect(recoverableOutcome({ status: "failed", detail: "x" }, ok)).toBe(false);
    expect(recoverableOutcome(applied, { ...ok, level: "escalate" })).toBe(false);
    expect(recoverableOutcome(applied, { ...ok, planCurrent: false })).toBe(false);
    expect(recoverableOutcome(undefined, ok)).toBe(false);
  });
});

if (!PG) {
  describe("replay recovers a lost completion", () => {
    it.skip(`skipped: ${PG_SKIP_REASON}`, () => {});
  });
} else {
  let db: TestDb;
  let sqlB: Sql;
  let storeA: PgIncidentStore;
  let storeB: PgIncidentStore;
  const tag = Math.random().toString(36).slice(2, 8);
  let seq = 0;

  /** An incident driven through the real core commands to EXECUTING (approved) or PLANNING (an autonomous action next). */
  async function incident(name: string, until: "EXECUTING" | "PLANNING"): Promise<{ id: string; actionId: string; planId: string }> {
    const id = `INC-RR${tag}${name}`;
    const actionId = `ACT-${tag}-${name}`;
    const planId = `PLAN-${tag}-${name}`;
    const ctx = eventCtx(NOW - 10 * MIN, `EV-${tag}-${name}`);
    const events: IncidentEvent[] = detect(id, system, ctx, { summary: "payments-api 503s", severity: "SEV-1", severityReason: "test" });
    const script: [LifecycleCommand, Actor][] = [
      [{ kind: "start_attribution" }, agentActor],
      [{ kind: "attribute", cause, evidence: ["MET-1"], ruledOut: ["ledger-service down: 8/8 ready"] }, agentActor],
      [{ kind: "plan", planId, summary: "revert via Git" }, agentActor],
    ];
    if (until === "EXECUTING") {
      script.push(
        [{ kind: "request_approval", actionId, approverRole: "platform-engineer", reason: "human change 8 min ago" }, agentActor],
        [{ kind: "approve", actionId, note: "go" }, approver],
      );
    }
    for (const [cmd, actor] of script) {
      ctx.advance(MIN);
      const r = dispatch(fold(id, events), cmd, actor, ctx);
      if (!r.ok) throw new Error(`${cmd.kind}: ${r.error.message}`);
      events.push(...r.value);
    }
    const runId = (
      await new PgScenarioStore(db.sql).createRun({
        scenarioId: "A", title: "replay-recovery test", description: "", seed: null, windowStartMs: NOW - 5 * MIN, windowEndMs: NOW, evaluationMs: NOW,
        context: {}, requests: [], metrics: [], logs: [], spans: [], revisions: [],
      })
    ).id;
    await storeA.create({ id, number: await storeA.nextNumber(), runId, scenarioId: "A", service: "payments-api", summary: "test", clockAnchorMs: NOW, wallAnchorMs: Date.now() }, events);
    expect((await storeA.get(id))!.status).toBe(until);
    return { id, actionId, planId };
  }

  const snapshot = async (store: PgIncidentStore, id: string): Promise<CompletionSnapshot> => ({ ...(await store.load(id))!, nowMs: NOW });

  const command = (actionId: string, key: string, world: { applied: number }): RemediationCommand<null> => ({
    actionId,
    idempotencyKey: key,
    argsDigest: "args-1",
    precondition: async () => ({ ok: true, value: undefined }),
    execute: async () => {
      world.applied++;
      return applied;
    },
    undo: async () => ({ status: "applied", detail: "undo" }),
  });

  /** The crash window: the effect runs and the key is DONE + applied, but nothing reaches the incident. */
  async function crashAfterEffect(id: string, actionId: string, key: string, world: { applied: number }) {
    const r = await executeOnce(new PgIdempotencyStore(db.sql, id), command(actionId, `${id}:${key}`, world), null, approver, { ...eventCtx(NOW, `EVR-${tag}-${++seq}`), incidentId: id });
    expect(r.ok && r.value).toMatchObject({ replayed: false, outcome: { status: "applied" } });
    const rec = await new PgIdempotencyStore(db.sql, id).get(`${id}:${key}`);
    expect(rec).toMatchObject({ state: "done", outcome: { status: "applied" } });
    expect((await storeA.load(id))!.events.some((e) => e.type === "action_executed")).toBe(false);
  }

  /** executeAction's replay branch: executeOnce(no-op) → action_replayed, then the completion recovery. */
  async function replay(sql: Sql, store: PgIncidentStore, inc: { id: string; actionId: string; planId: string }, key: string, replayer: Actor, world: { applied: number }) {
    const scoped = `${inc.id}:${key}`;
    const idem = new PgIdempotencyStore(sql, inc.id);
    const existing = (await idem.get(scoped))!;
    const r = await executeOnce(idem, { ...command(inc.actionId, scoped, world), execute: async () => ({ status: "failed", detail: "not executed" }) }, null, replayer, { ...eventCtx(NOW, `EVR-${tag}-${++seq}`), incidentId: inc.id });
    if (!r.ok) throw new Error(r.error.code);
    for (const e of r.value.events) Object.assign(e.payload, { idempotencyKey: key });
    const first = await snapshot(store, inc.id);
    const planning = first.state.status === "PLANNING";
    expect(recoverableOutcome(existing.outcome, { level: "approval", route: "simulated", planCurrent: true })).toBe(true);
    if (!completionMissing(first, inc.actionId, planning)) return { row: await store.append(inc.id, r.value.events), recorded: false };
    const spec: CompletionSpec = {
      incidentId: inc.id,
      key,
      action: { id: inc.actionId, level: "approval", title: "revert" },
      actor: existing.actor,
      platform: system,
      outcome: existing.outcome!,
      pre: planning ? [[{ kind: "execute_auto", actionId: inc.actionId }, existing.actor]] : [],
      failureEvents: [],
      executed: { idempotencyKey: key, detail: existing.outcome!.detail, planId: inc.planId, recovered: "idempotency_record", recoveredFrom: { source: "idempotency_record", originalAtMs: existing.firstAtMs, originalActor: existing.actor.id, recoveredBy: replayer.id } },
      outbox: [],
    };
    return appendCompletion(store, first, () => snapshot(store, inc.id), spec, { lead: r.value.events, stillNeeded: (cur) => completionMissing(cur, inc.actionId, planning) });
  }

  beforeAll(async () => {
    db = await openTestDb();
    sqlB = createDb(db.url);
    storeA = new PgIncidentStore(db.sql);
    storeB = new PgIncidentStore(sqlB);
  });
  afterAll(async () => {
    await sqlB?.end({ timeout: 2 });
    await db?.close();
  });

  describe("replay recovers a lost completion (R17, killed after the effect)", () => {
    it("two concurrent replays complete the EXECUTING incident exactly once, from the recorded outcome", async () => {
      const inc = await incident("conc", "EXECUTING");
      const world = { applied: 0 };
      await crashAfterEffect(inc.id, inc.actionId, "k1", world);
      expect(world.applied).toBe(1);

      const results = await Promise.all([
        replay(db.sql, storeA, inc, "k1", { id: "sre-demo", role: "sre-on-call", kind: "human" }, world),
        replay(sqlB, storeB, inc, "k1", { id: "sre-demo", role: "sre-on-call", kind: "human" }, world),
      ]);
      expect(results.filter((r) => r.recorded)).toHaveLength(1);
      expect(world.applied).toBe(1); // the side effect was never re-run

      const loaded = (await storeA.load(inc.id))!;
      expect(loaded.row.status).toBe("VERIFYING");
      const executed = loaded.events.filter((e) => e.type === "action_executed");
      expect(executed).toHaveLength(1);
      expect(executed[0].actor).toEqual(approver); // attributed to the executor that applied it
      expect(executed[0].payload).toMatchObject({ actionId: inc.actionId, before: "20", after: "200", idempotencyKey: "k1", recovered: "idempotency_record", recoveredFrom: { source: "idempotency_record", originalActor: approver.id, recoveredBy: "sre-demo" } });
      expect(loaded.events.filter((e) => e.type === "action_replayed")).toHaveLength(2);
      expect(loaded.state.processing.lastExecution).toMatchObject({ actionId: inc.actionId, before: "20", after: "200" });

      // The audit trail (history_events, same transaction) carries the recovery note.
      const hist = await db.sql<{ payload: Record<string, unknown> }[]>`SELECT payload FROM history_events WHERE entity_id = ${inc.id} AND event_type = 'action_executed'`;
      expect(hist).toHaveLength(1);
      expect(hist[0].payload).toMatchObject({ recovered: "idempotency_record" });

      // A later replay is a plain replay: nothing more is recorded.
      const again = await replay(db.sql, storeA, inc, "k1", agentActor, world);
      expect(again.recorded).toBe(false);
      const after = (await storeA.load(inc.id))!;
      expect(after.events.filter((e) => e.type === "action_executed")).toHaveLength(1);
      expect(after.events.filter((e) => e.type === "action_replayed")).toHaveLength(3);
      expect(after.row.status).toBe("VERIFYING");
      expect(world.applied).toBe(1);
    });

    it("an autonomous action whose execute_auto was lost with it is recovered from PLANNING", async () => {
      const inc = await incident("auto", "PLANNING");
      const world = { applied: 0 };
      await crashAfterEffect(inc.id, inc.actionId, "k2", world);
      const r = await replay(db.sql, storeA, inc, "k2", agentActor, world);
      expect(r.recorded).toBe(true);
      const loaded = (await storeA.load(inc.id))!;
      expect(loaded.row.status).toBe("VERIFYING");
      const types = loaded.events.map((e) => e.type);
      expect(types.lastIndexOf("action_replayed")).toBeLessThan(types.indexOf("action_executed"));
      expect(loaded.events.filter((e) => e.type === "action_executed")).toHaveLength(1);
      expect(world.applied).toBe(1);
    });

    it("a replay of a normally completed execution records only action_replayed", async () => {
      const inc = await incident("normal", "EXECUTING");
      const world = { applied: 0 };
      await crashAfterEffect(inc.id, inc.actionId, "k3", world);
      // Step 7 of the first execution did run: the normal (non-recovery) completion path.
      const spec: CompletionSpec = {
        incidentId: inc.id, key: "k3", action: { id: inc.actionId, level: "approval", title: "revert" }, actor: approver, platform: system,
        outcome: applied, pre: [], failureEvents: [], executed: { idempotencyKey: "k3", detail: applied.detail }, outbox: [],
      };
      const done = await appendCompletion(storeA, await snapshot(storeA, inc.id), () => snapshot(storeA, inc.id), spec);
      expect(done.recorded).toBe(true);
      expect(done.row.status).toBe("VERIFYING");
      const before = (await storeA.load(inc.id))!.events.length;

      const r = await replay(db.sql, storeA, inc, "k3", agentActor, world);
      expect(r.recorded).toBe(false);
      const loaded = (await storeA.load(inc.id))!;
      expect(loaded.events.length).toBe(before + 1);
      expect(loaded.events.at(-1)!.type).toBe("action_replayed");
      expect(loaded.events.filter((e) => e.type === "action_executed")).toHaveLength(1);
      expect(loaded.events.find((e) => e.type === "action_executed")!.payload.recovered).toBeUndefined();
    });

    it("the normal completion path retries a stale snapshot once and never completes twice", async () => {
      const inc = await incident("stale", "EXECUTING");
      const stale = await snapshot(storeA, inc.id);
      const spec: CompletionSpec = {
        incidentId: inc.id, key: "k4", action: { id: inc.actionId, level: "approval", title: "revert" }, actor: approver, platform: system,
        outcome: applied, pre: [], failureEvents: [], executed: { idempotencyKey: "k4" }, outbox: [],
      };
      const [a, b] = await Promise.all([
        appendCompletion(storeA, stale, () => snapshot(storeA, inc.id), spec),
        appendCompletion(storeB, stale, () => snapshot(storeB, inc.id), spec),
      ]);
      expect([a.row.status, b.row.status]).toEqual(["VERIFYING", "VERIFYING"]);
      expect((await storeA.load(inc.id))!.events.filter((e) => e.type === "action_executed")).toHaveLength(1);
    });
  });
}
