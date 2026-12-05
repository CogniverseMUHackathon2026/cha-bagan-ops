// The worker's stalled-incident sweep against the real event store (chabagan_test). Regression for incidents left in
// EXECUTING (approved, but the execute request never arrived or died) and ATTRIBUTING (reopened, never re-attributed)
// with nothing to move them on: past the bound the scheduler escalates EXECUTING (never re-running the action) and sends
// ATTRIBUTING to human review, with the audit (history) and notification written in the same transaction. Work still in
// flight (a live idempotency lease) and fresh incidents are left alone; two workers produce one transition.
// Skips with a reason when Postgres is not reachable.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detect, dispatch, fold, type Actor, type IncidentEvent, type LifecycleCommand } from "@ops/core";
import { PgScenarioStore } from "@ops/adapters";
import { PgIncidentStore } from "@ops/adapters/src/db/incidentStore";
import { MIN, agentActor, eventCtx, system } from "../helpers";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "../contracts/pg";
import { SCHEDULER } from "../../apps/worker/src/approvalTimeout";
import { DEFAULT_STALL_TIMEOUT_MS, resolveStallTimeout, sweepStalledIncidents } from "../../apps/worker/src/stallTimeout";

const PG = await pgAvailable();
const NOW = Date.parse("2026-12-03T02:05:00+06:00");
const TIMEOUT = 15 * MIN;
const cause = { objectKind: "DestinationRule", objectName: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections", previousValue: "200", currentValue: "20", changeEvent: "a41f9c2" };
const approver: Actor = { id: "rakib", role: "platform-engineer", kind: "human" };
const sre: Actor = { id: "sre-demo", role: "sre-on-call", kind: "human" };

if (!PG) {
  describe("worker stalled-incident sweep", () => {
    it.skip(`skipped: ${PG_SKIP_REASON}`, () => {});
  });
} else {
  let db: TestDb;
  let store: PgIncidentStore;
  const tag = Math.random().toString(36).slice(2, 8);

  const newRun = async () =>
    (
      await new PgScenarioStore(db.sql).createRun({
        scenarioId: "A", title: "stall-timeout test", description: "", seed: null, windowStartMs: NOW - 5 * MIN, windowEndMs: NOW, evaluationMs: NOW,
        context: {}, requests: [], metrics: [], logs: [], spans: [], revisions: [],
      })
    ).id;

  /** An incident driven through the real core commands to `until`, stored now (so it is "fresh" on the wall clock). */
  async function incident(name: string, until: "EXECUTING" | "ATTRIBUTING_REOPENED" | "ATTRIBUTING"): Promise<{ id: string; actionId: string }> {
    const id = `INC-ST${tag}${name}`;
    const actionId = `ACT-${tag}-${name}`;
    const ctx = eventCtx(NOW - 10 * MIN, `EV-${tag}-${name}`);
    const events: IncidentEvent[] = detect(id, system, ctx, { summary: "payments-api 503s", severity: "SEV-1", severityReason: "test" });
    const script: [LifecycleCommand, Actor][] = [[{ kind: "start_attribution" }, agentActor]];
    if (until !== "ATTRIBUTING") {
      script.push(
        [{ kind: "attribute", cause, evidence: ["MET-1"], ruledOut: ["ledger-service down: 8/8 ready"] }, agentActor],
        [{ kind: "plan", planId: `PLAN-${tag}-${name}`, summary: "revert via Git" }, agentActor],
        [{ kind: "request_approval", actionId, approverRole: "platform-engineer", reason: "human change 8 min ago" }, agentActor],
        [{ kind: "approve", actionId, note: "go" }, approver],
      );
    }
    if (until === "ATTRIBUTING_REOPENED") {
      script.push(
        [{ kind: "complete_execution", actionId, before: "20", after: "200" }, system],
        [{ kind: "record_verification", verification: { causeRemoved: true, symptomResolved: true, recovered: true, heldForMs: 5 * MIN, reason: "recovered" } }, system],
        [{ kind: "close", recovery: "reverted", budgetConsumedFraction: 0.1 }, sre],
        [{ kind: "reopen", reason: "errors are back" }, sre],
      );
    }
    for (const [cmd, actor] of script) {
      ctx.advance(MIN);
      const r = dispatch(fold(id, events), cmd, actor, ctx);
      if (!r.ok) throw new Error(`${cmd.kind}: ${r.error.message}`);
      events.push(...r.value);
    }
    const runId = await newRun();
    const { created } = await store.create(
      { id, number: await store.nextNumber(), runId, scenarioId: "A", service: "payments-api", summary: "test", clockAnchorMs: NOW, wallAnchorMs: Date.now() },
      events,
    );
    expect(created).toBe(true);
    expect((await store.get(id))!.status).toBe(until === "EXECUTING" ? "EXECUTING" : "ATTRIBUTING");
    return { id, actionId };
  }

  const later = (ms: number) => Date.now() + ms;

  beforeAll(async () => {
    db = await openTestDb();
    store = new PgIncidentStore(db.sql);
  });
  afterAll(async () => {
    await db?.close();
  });

  describe("worker stalled-incident sweep", () => {
    it("escalates an EXECUTING incident whose execution never started, as the scheduler, without re-running the action", async () => {
      const { id, actionId } = await incident("exec", "EXECUTING");
      // Fresh: not touched.
      const fresh = await sweepStalledIncidents(db.sql, { timeoutMs: TIMEOUT, workerId: "worker-test", incidentIds: [id] });
      expect(fresh.recovered).toEqual([]);
      expect((await store.get(id))!.status).toBe("EXECUTING");

      const r = await sweepStalledIncidents(db.sql, { timeoutMs: TIMEOUT, workerId: "worker-test", incidentIds: [id], wallNowMs: later(20 * MIN) });
      expect(r.errors).toEqual([]);
      expect(r.recovered.map((x) => [x.incidentId, x.from, x.to, x.actionId])).toEqual([[id, "EXECUTING", "ESCALATED", actionId]]);
      expect(r.recovered[0].finding).toMatch(/never started/);

      const loaded = (await store.load(id))!;
      expect(loaded.row.status).toBe("ESCALATED");
      expect(loaded.state.processing.lastExecution).toBeUndefined(); // nothing was executed
      expect(loaded.events.some((e) => e.type === "action_executed")).toBe(false);
      const esc = loaded.events.find((e) => e.type === "incident_escalated")!;
      expect(esc.actor).toEqual(SCHEDULER);
      expect(esc.payload).toMatchObject({ trigger: "stall_timeout", stalledStatus: "EXECUTING", actionId, timeoutMs: TIMEOUT, from: "EXECUTING", scheduler: { worker: "worker-test" }, idempotency: [] });
      expect(String(esc.payload.reason)).toMatch(/did not complete.*not re-run/);
      expect(loaded.state.escalations.at(-1)).toMatchObject({ by: SCHEDULER, from: "EXECUTING" });

      // Audit (history_events) and the on-call notification, in the same transaction.
      const hist = await db.sql<{ actor: string }[]>`SELECT actor FROM history_events WHERE entity_id = ${id} AND event_type = 'incident_escalated'`;
      expect(hist.map((h) => h.actor)).toEqual(["scheduler"]);
      const [{ n }] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM outbox WHERE dedupe_key = ${"notify:" + esc.id}`;
      expect(n).toBe(1);

      // Bounded: a second sweep finds nothing.
      const again = await sweepStalledIncidents(db.sql, { timeoutMs: TIMEOUT, workerId: "worker-test", incidentIds: [id], wallNowMs: later(40 * MIN) });
      expect(again.examined).toBe(0);
      expect((await store.load(id))!.events.length).toBe(loaded.events.length);
    });

    it("names what the idempotency record shows when the executor died with an expired lease", async () => {
      const { id, actionId } = await incident("died", "EXECUTING");
      await db.sql`INSERT INTO idempotency_keys (key, incident_id, action_id, args_digest, status, actor, first_at_ms, lease_until, lease_owner)
                   VALUES (${`${id}:k`}, ${id}, ${actionId}, 'd', 'IN_PROGRESS', '{"id":"x","role":"platform","kind":"system"}'::jsonb, ${NOW}, now() - interval '1 minute', 'dead-executor')`;
      const r = await sweepStalledIncidents(db.sql, { timeoutMs: TIMEOUT, workerId: "worker-test", incidentIds: [id], wallNowMs: later(20 * MIN) });
      expect(r.recovered.map((x) => x.to)).toEqual(["ESCALATED"]);
      expect(r.recovered[0].finding).toMatch(/died mid-action.*at most once/);
    });

    it("leaves an execution alone while its idempotency lease is live (in flight, not stalled)", async () => {
      const { id, actionId } = await incident("inflight", "EXECUTING");
      await db.sql`INSERT INTO idempotency_keys (key, incident_id, action_id, args_digest, status, actor, first_at_ms, lease_until, lease_owner)
                   VALUES (${`${id}:k`}, ${id}, ${actionId}, 'd', 'IN_PROGRESS', '{"id":"x","role":"platform","kind":"system"}'::jsonb, ${NOW}, now() + interval '2 hours', 'live-executor')`;
      const r = await sweepStalledIncidents(db.sql, { timeoutMs: TIMEOUT, workerId: "worker-test", incidentIds: [id], wallNowMs: later(20 * MIN) });
      expect(r.recovered).toEqual([]);
      expect(r.waiting).toBe(1);
      expect((await store.get(id))!.status).toBe("EXECUTING");
    });

    it("sends a reopened incident stuck in ATTRIBUTING to human review (NEEDS_REVIEW), as the scheduler", async () => {
      const { id } = await incident("reopen", "ATTRIBUTING_REOPENED");
      const r = await sweepStalledIncidents(db.sql, { timeoutMs: TIMEOUT, workerId: "worker-test", incidentIds: [id], wallNowMs: later(20 * MIN) });
      expect(r.errors).toEqual([]);
      expect(r.recovered.map((x) => [x.from, x.to])).toEqual([["ATTRIBUTING", "NEEDS_REVIEW"]]);
      const loaded = (await store.load(id))!;
      expect(loaded.row.status).toBe("NEEDS_REVIEW");
      const declined = loaded.events.filter((e) => e.type === "cause_declined").at(-1)!;
      expect(declined.actor).toEqual(SCHEDULER);
      expect(declined.payload).toMatchObject({ trigger: "stall_timeout", stalledStatus: "ATTRIBUTING", scheduler: { worker: "worker-test" } });
      expect(String(declined.payload.reason)).toMatch(/earlier cause DestinationRule\/ledger-service.*human review/);
      const hist = await db.sql<{ actor: string }[]>`SELECT actor FROM history_events WHERE entity_id = ${id} AND event_type = 'cause_declined'`;
      expect(hist.map((h) => h.actor)).toEqual(["scheduler"]);
    });

    it("two concurrent sweeps (two workers) produce exactly one transition per incident", async () => {
      const ids = [(await incident("c1", "EXECUTING")).id, (await incident("c2", "ATTRIBUTING")).id, (await incident("c3", "EXECUTING")).id];
      const other = (await openTestDb()).sql;
      try {
        const opts = { timeoutMs: TIMEOUT, incidentIds: ids, wallNowMs: later(30 * MIN) };
        const results = await Promise.all([
          sweepStalledIncidents(db.sql, { ...opts, workerId: "worker-a" }),
          sweepStalledIncidents(other, { ...opts, workerId: "worker-b" }),
          sweepStalledIncidents(other, { ...opts, workerId: "worker-c" }),
        ]);
        expect(results.flatMap((r) => r.recovered.map((x) => x.incidentId)).sort()).toEqual([...ids].sort());
        for (const id of ids) {
          const l = (await store.load(id))!;
          expect(["ESCALATED", "NEEDS_REVIEW"]).toContain(l.row.status);
          expect(l.events.filter((e) => e.type === "status_changed" && (e.payload as { trigger?: string }).trigger === "stall_timeout")).toHaveLength(1);
        }
      } finally {
        await other.end({ timeout: 2 });
      }
    });

    it("timeout setting: env STALL_TIMEOUT_MS wins, else config/default (15 min)", async () => {
      expect(await resolveStallTimeout(db.sql, { STALL_TIMEOUT_MS: "5000" })).toEqual({ ms: 5000, source: "env STALL_TIMEOUT_MS" });
      const fallback = await resolveStallTimeout(db.sql, {});
      expect(fallback.ms).toBeGreaterThan(0);
      if (fallback.source === "default") expect(fallback.ms).toBe(DEFAULT_STALL_TIMEOUT_MS);
      expect(DEFAULT_STALL_TIMEOUT_MS).toBe(15 * MIN);
    });
  });
}
