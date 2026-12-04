// The worker's approval-timeout sweep against the real event store (chabagan_test): an approval left undecided
// past the timeout escalates through the core's approval_timeout (never auto-approves), the scheduler is the
// recorded actor with its reason, a fresh request is left alone, and two concurrent sweeps produce exactly one
// transition. Skips with a reason when Postgres is not reachable.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detect, dispatch, fold, type Actor, type IncidentEvent, type LifecycleCommand } from "@ops/core";
import { PgScenarioStore } from "@ops/adapters";
import { PgIncidentStore } from "@ops/adapters/src/db/incidentStore";
import { MIN, agentActor, eventCtx, system } from "../helpers";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "../contracts/pg";
import { DEFAULT_APPROVAL_TIMEOUT_MS, SCHEDULER, resolveApprovalTimeout, sweepApprovalTimeouts } from "../../apps/worker/src/approvalTimeout";

const PG = await pgAvailable();
const NOW = Date.parse("2026-12-03T02:05:00+06:00");
const TIMEOUT = 15 * MIN;
const cause = { objectKind: "DestinationRule", objectName: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections", previousValue: "200", currentValue: "20", changeEvent: "a41f9c2" };

if (!PG) {
  describe("worker approval-timeout sweep", () => {
    it.skip(`skipped: ${PG_SKIP_REASON}`, () => {});
  });
} else {
  let db: TestDb;
  let store: PgIncidentStore;
  let runId: string;
  const tag = Math.random().toString(36).slice(2, 8);

  /** An incident whose approval was requested `waitedMs` ago on the incident clock (anchored at wall now). */
  async function awaitingApproval(name: string, waitedMs: number): Promise<{ id: string; actionId: string }> {
    const id = `INC-AT${tag}${name}`;
    const actionId = `ACT-${tag}-${name}`;
    const requestedAt = NOW - waitedMs;
    const ctx = eventCtx(requestedAt - 5 * MIN, `EV-${tag}-${name}`);
    const events: IncidentEvent[] = detect(id, system, ctx, { summary: "payments-api 503s", severity: "SEV-1", severityReason: "test" });
    const script: [LifecycleCommand, Actor][] = [
      [{ kind: "start_attribution" }, agentActor],
      [{ kind: "attribute", cause, evidence: ["MET-1"], ruledOut: ["ledger-service down: 8/8 ready"] }, agentActor],
      [{ kind: "plan", planId: `PLAN-${tag}-${name}`, summary: "revert via Git" }, agentActor],
    ];
    for (const [cmd, actor] of script) {
      ctx.advance(MIN);
      const r = dispatch(fold(id, events), cmd, actor, ctx);
      if (!r.ok) throw new Error(r.error.message);
      events.push(...r.value);
    }
    const req = dispatch(fold(id, events), { kind: "request_approval", actionId, approverRole: "platform-engineer", reason: "human change 8 min ago" }, agentActor, eventCtx(requestedAt, `EV-${tag}-${name}-req`));
    if (!req.ok) throw new Error(req.error.message);
    events.push(...req.value);
    // Incident clock: NOW at the current wall time, so the request is `waitedMs` old right now.
    const { created } = await store.create(
      { id, number: await store.nextNumber(), runId, scenarioId: "A", service: "payments-api", summary: "test", clockAnchorMs: NOW, wallAnchorMs: Date.now() },
      events,
    );
    expect(created).toBe(true);
    expect((await store.get(id))!.status).toBe("AWAITING_APPROVAL");
    return { id, actionId };
  }

  beforeAll(async () => {
    db = await openTestDb();
    store = new PgIncidentStore(db.sql);
    // One run per incident is enforced by run_id; each incident below needs its own run.
    runId = "";
  });
  afterAll(async () => {
    await db?.close();
  });

  const newRun = async () =>
    (
      await new PgScenarioStore(db.sql).createRun({
        scenarioId: "A", title: "approval-timeout test", description: "", seed: null, windowStartMs: NOW - 5 * MIN, windowEndMs: NOW, evaluationMs: NOW,
        context: {}, requests: [], metrics: [], logs: [], spans: [], revisions: [],
      })
    ).id;

  describe("worker approval-timeout sweep", () => {
    it("escalates an approval left undecided past the timeout, as the scheduler, with the reason recorded", async () => {
      runId = await newRun();
      const { id, actionId } = await awaitingApproval("old", 20 * MIN);
      const r = await sweepApprovalTimeouts(db.sql, { timeoutMs: TIMEOUT, workerId: "worker-test", incidentIds: [id] });
      expect(r.errors).toEqual([]);
      expect(r.escalated.map((e) => e.incidentId)).toEqual([id]);
      expect(r.escalated[0].actionId).toBe(actionId);
      expect(r.escalated[0].waitedMs).toBeGreaterThanOrEqual(20 * MIN);

      const loaded = (await store.load(id))!;
      expect(loaded.row.status).toBe("ESCALATED");
      expect(loaded.state.processing.pendingApproval).toBeUndefined();
      // Never auto-approved: no approval decision exists.
      expect(loaded.state.decisions.approvals).toEqual([]);
      const esc = loaded.events.find((e) => e.type === "incident_escalated")!;
      expect(esc.actor).toEqual(SCHEDULER);
      expect(esc.payload).toMatchObject({ trigger: "approval_timeout", actionId, timeoutMs: TIMEOUT, scheduler: { worker: "worker-test" } });
      expect(String(esc.payload.reason)).toMatch(/timed out.*never auto-approved/);
      const moved = loaded.events.find((e) => e.type === "status_changed" && e.payload.to === "ESCALATED")!;
      expect(moved.payload).toMatchObject({ from: "AWAITING_APPROVAL", command: "approval_timeout" });
      expect(loaded.state.escalations.at(-1)).toMatchObject({ by: SCHEDULER, from: "AWAITING_APPROVAL" });

      // Audit (history) and the on-call notification are written in the same transaction.
      const hist = await db.sql<{ actor: string }[]>`SELECT actor FROM history_events WHERE entity_id = ${id} AND event_type = 'incident_escalated'`;
      expect(hist.map((h) => h.actor)).toEqual(["scheduler"]);
      const [{ n }] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM outbox WHERE dedupe_key = ${"notify:" + esc.id}`;
      expect(n).toBe(1);

      // A second sweep finds nothing to do.
      const again = await sweepApprovalTimeouts(db.sql, { timeoutMs: TIMEOUT, workerId: "worker-test", incidentIds: [id] });
      expect(again.escalated).toEqual([]);
      expect((await store.load(id))!.events.length).toBe(loaded.events.length);
    });

    it("leaves a request that is still within the timeout alone", async () => {
      runId = await newRun();
      const { id } = await awaitingApproval("fresh", 2 * MIN);
      const r = await sweepApprovalTimeouts(db.sql, { timeoutMs: TIMEOUT, workerId: "worker-test", incidentIds: [id] });
      expect(r.escalated).toEqual([]);
      expect(r.waiting).toBe(1);
      expect((await store.get(id))!.status).toBe("AWAITING_APPROVAL");
      // Measured on the incident clock: 14 min later (wall) it is past 15 min.
      const later = await sweepApprovalTimeouts(db.sql, { timeoutMs: TIMEOUT, workerId: "worker-test", incidentIds: [id], wallNowMs: Date.now() + 14 * MIN });
      expect(later.escalated.map((e) => e.incidentId)).toEqual([id]);
    });

    it("two concurrent sweeps (two workers) produce exactly one transition", async () => {
      const ids: string[] = [];
      for (const n of ["c1", "c2", "c3"]) {
        runId = await newRun();
        ids.push((await awaitingApproval(n, 30 * MIN)).id);
      }
      // Separate connection pools, like two worker processes.
      const other = (await openTestDb()).sql;
      try {
        const results = await Promise.all([
          sweepApprovalTimeouts(db.sql, { timeoutMs: TIMEOUT, workerId: "worker-a", incidentIds: ids }),
          sweepApprovalTimeouts(other, { timeoutMs: TIMEOUT, workerId: "worker-b", incidentIds: ids }),
          sweepApprovalTimeouts(other, { timeoutMs: TIMEOUT, workerId: "worker-c", incidentIds: ids }),
        ]);
        const all = results.flatMap((r) => r.escalated.map((e) => e.incidentId)).sort();
        expect(all).toEqual([...ids].sort());
        for (const id of ids) {
          const loaded = (await store.load(id))!;
          expect(loaded.row.status).toBe("ESCALATED");
          expect(loaded.events.filter((e) => e.type === "incident_escalated")).toHaveLength(1);
          expect(loaded.events.filter((e) => e.type === "status_changed" && e.payload.to === "ESCALATED")).toHaveLength(1);
        }
      } finally {
        await other.end({ timeout: 2 });
      }
    });

    it("a sweep that loses the race to a human decision changes nothing", async () => {
      runId = await newRun();
      const { id, actionId } = await awaitingApproval("raced", 30 * MIN);
      // A human rejects first (the API path: dispatch + append with the expected version).
      const loaded = (await store.load(id))!;
      const r = dispatch(loaded.state, { kind: "reject", actionId, reason: "not now" }, { id: "rakib", role: "platform-engineer", kind: "human" }, eventCtx(NOW, `EV-${tag}-reject`));
      expect(r.ok).toBe(true);
      if (r.ok) await store.append(id, r.value, { expectedVersion: loaded.row.version });
      const s = await sweepApprovalTimeouts(db.sql, { timeoutMs: TIMEOUT, workerId: "worker-test", incidentIds: [id] });
      expect(s.escalated).toEqual([]);
      expect((await store.get(id))!.status).toBe("NEEDS_REVIEW");
    });

    it("timeout setting: env APPROVAL_TIMEOUT_MS wins, else the core default (15 min)", async () => {
      expect(await resolveApprovalTimeout(db.sql, { APPROVAL_TIMEOUT_MS: "5000" })).toEqual({ ms: 5000, source: "env APPROVAL_TIMEOUT_MS" });
      const fallback = await resolveApprovalTimeout(db.sql, {});
      expect(fallback.ms).toBeGreaterThan(0);
      if (fallback.source === "core default") expect(fallback.ms).toBe(DEFAULT_APPROVAL_TIMEOUT_MS);
      expect(DEFAULT_APPROVAL_TIMEOUT_MS).toBe(15 * MIN);
    });
  });
}
