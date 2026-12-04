// Replay against the real event store (Postgres): incident_events is the source of truth, the incidents
// row is a projection. After every append, folding the stored stream must equal folding the events we
// produced, the projection must match, and the transactional outbox must hold exactly one message per
// notifying event. Skips with a reason when Postgres or the incident store module is not available.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detect, dispatch, fold, type Actor, type IncidentEvent, type IncidentState, type LifecycleCommand, type TrajectoryStep } from "@ops/core";
import { PgScenarioStore, type Sql } from "@ops/adapters";
import { MIN, agentActor, eventCtx, human, optionalModule, system } from "../helpers";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "../contracts/pg";

interface IncidentRowLike {
  id: string;
  status: string;
  version: number;
  state: Omit<IncidentState, "events">;
}
interface StoreModule {
  PgIncidentStore: new (sql: Sql) => {
    nextNumber(): Promise<number>;
    create(init: Record<string, unknown>, events: IncidentEvent[]): Promise<{ row: IncidentRowLike; created: boolean }>;
    append(id: string, events: IncidentEvent[], opts?: { expectedVersion?: number }): Promise<IncidentRowLike>;
    load(id: string): Promise<{ row: IncidentRowLike; events: (IncidentEvent & { version: number })[]; state: IncidentState } | null>;
    get(id: string): Promise<IncidentRowLike | null>;
    rebuildProjections(): Promise<number>;
  };
  ConcurrencyError: new (...a: unknown[]) => Error;
  isLifecycleEvent(type: string): boolean;
}

const mod = await optionalModule<StoreModule>("packages/adapters/src/db/incidentStore.ts");
const PG = await pgAvailable();
const skip = !PG ? PG_SKIP_REASON : !mod.mod ? mod.reason : "";

const NOW = Date.parse("2026-12-03T02:05:00+06:00");
const cause = { objectKind: "DestinationRule", objectName: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections", previousValue: "200", currentValue: "20", changeEvent: "a41f9c2" };
const withoutEvents = (s: IncidentState) => {
  const { events: _e, ...rest } = s;
  return JSON.parse(JSON.stringify(rest));
};
const essence = (es: IncidentEvent[]) => es.map((e) => ({ id: e.id, type: e.type, actor: e.actor, ts: e.ts, payload: JSON.parse(JSON.stringify(e.payload)) }));

if (skip) {
  describe("replay from the Postgres event store", () => {
    it.skip(`skipped: ${skip}`, () => {});
  });
} else {
  const { PgIncidentStore, ConcurrencyError, isLifecycleEvent } = mod.mod!;
  let db: TestDb;
  let store: InstanceType<StoreModule["PgIncidentStore"]>;
  const tag = Math.random().toString(36).slice(2, 8);
  const ID = `INC-T${tag}`;
  const ctx = eventCtx(NOW, `EV-${tag}`);
  const local: IncidentEvent[] = [];
  let version = 0;

  async function step(cmd: LifecycleCommand, actor: Actor) {
    ctx.advance(MIN);
    const r = dispatch(fold(ID, local), cmd, actor, ctx);
    const events = r.ok ? r.value : r.error.recorded;
    if (!events.length) return;
    const row = await store.append(ID, events, { expectedVersion: version });
    local.push(...events);
    version = row.version;
  }

  beforeAll(async () => {
    db = await openTestDb();
    store = new PgIncidentStore(db.sql);
    const run = await new PgScenarioStore(db.sql).createRun({
      scenarioId: "A", title: "replay test", description: "", seed: null, windowStartMs: NOW - 5 * MIN, windowEndMs: NOW, evaluationMs: NOW,
      context: {}, requests: [], metrics: [], logs: [], spans: [], revisions: [],
    });
    const first = detect(ID, system, ctx, { summary: "payments-api 503s at 14.2%", severity: "SEV-1", severityReason: "142× over 14.4×" });
    const { row, created } = await store.create(
      { id: ID, number: await store.nextNumber(), runId: run.id, scenarioId: "A", service: "payments-api", summary: "payments-api 503s", clockAnchorMs: NOW, wallAnchorMs: Date.now() },
      first,
    );
    expect(created).toBe(true);
    local.push(...first);
    version = row.version;
  });
  afterAll(async () => {
    await db?.close();
  });

  describe("replay from the Postgres event store", () => {
    it("after every command, fold(stored events) equals fold(produced events), and the projection agrees", async () => {
      const script: [LifecycleCommand, Actor][] = [
        [{ kind: "start_attribution" }, agentActor],
        [{ kind: "attribute", cause, evidence: ["MET-A598", "LOG-A567", "SPN-A1"], ruledOut: ["ledger-service down: 8/8 ready"] }, agentActor],
        [{ kind: "plan", planId: `PLAN-${tag}`, summary: "revert via Git" }, agentActor],
        [{ kind: "request_approval", actionId: "ACT-2", approverRole: "platform-engineer", reason: "human change 8 min ago" }, agentActor],
        [{ kind: "approve", actionId: "ACT-2" }, human],
        [{ kind: "complete_execution", actionId: "ACT-2", before: "20", after: "200" }, agentActor],
        [{ kind: "close", recovery: "too early", budgetConsumedFraction: 0.01 }, human],
        [{ kind: "record_verification", verification: { causeRemoved: true, symptomResolved: true, recovered: true, heldForMs: 300_000, reason: "0.05% for 5 min" } }, agentActor],
        [{ kind: "close", recovery: "pool restored", budgetConsumedFraction: 0.0164 }, human],
        [{ kind: "reopen", reason: "errors returned at 03:10" }, human],
      ];
      for (const [cmd, actor] of script) {
        await step(cmd, actor);
        const loaded = (await store.load(ID))!;
        const expected = fold(ID, local);
        expect(essence(loaded.events)).toEqual(essence(local));
        expect(withoutEvents(loaded.state)).toEqual(withoutEvents(expected));
        expect(loaded.row.status).toBe(expected.status);
        expect(JSON.parse(JSON.stringify(loaded.row.state))).toEqual(withoutEvents(expected));
        expect(loaded.events.map((e) => e.version)).toEqual(loaded.events.map((_, i) => i + 1));
      }
      expect(fold(ID, local).status).toBe("ATTRIBUTING");
      expect(fold(ID, local).closures).toHaveLength(1);
    });

    it("the projection is disposable: rebuilding it from the stream changes nothing", async () => {
      const before = await store.get(ID);
      await store.rebuildProjections();
      const after = await store.get(ID);
      expect(after?.status).toBe(before?.status);
      expect(after?.version).toBe(before?.version);
      expect(after?.state).toEqual(before?.state);
    });

    it("optimistic concurrency: a stale writer is rejected and writes nothing", async () => {
      const count = (await store.load(ID))!.events.length;
      const stale = [{ ...local[0], id: `EV-${tag}-stale`, type: "incident_escalated" as const, payload: { reason: "stale" } }];
      await expect(store.append(ID, stale, { expectedVersion: version - 1 })).rejects.toBeInstanceOf(ConcurrencyError);
      expect((await store.load(ID))!.events.length).toBe(count);
      const [{ n }] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM outbox WHERE dedupe_key = ${"notify:" + stale[0].id}`;
      expect(n).toBe(0);
    });

    it("incident_events is append-only (UPDATE and DELETE are refused by the database)", async () => {
      await expect(db.sql`UPDATE incident_events SET payload = '{}'::jsonb WHERE incident_id = ${ID}`).rejects.toThrow(/append-only/);
      await expect(db.sql`DELETE FROM incident_events WHERE incident_id = ${ID}`).rejects.toThrow(/append-only/);
    });

    it("transactional outbox: one notification per notifying event, written with the events", async () => {
      const ids = local.map((e) => `notify:${e.id}`);
      const rows = await db.sql<{ dedupe_key: string }[]>`SELECT dedupe_key FROM outbox WHERE aggregate_id = ${ID} AND topic = 'notification'`;
      const keys = rows.map((r) => r.dedupe_key);
      expect(new Set(keys).size).toBe(keys.length); // never duplicated
      expect(keys.every((k) => ids.includes(k))).toBe(true);
      for (const t of ["incident_detected", "cause_attributed", "approval_requested", "action_executed", "incident_resolved", "incident_reopened", "transition_refused"]) {
        const e = local.find((x) => x.type === t)!;
        expect(keys, t).toContain(`notify:${e.id}`); // never lost
      }
    });

    it("agent trajectory steps stored as events are kept out of the fold and replay in order", async () => {
      const steps: TrajectoryStep[] = [1, 2, 3].map((n) => ({
        n, stage: n === 1 ? "observe" : "plan", atMs: NOW + n, inputDigest: "0123456789abcdef", reasoningSummary: `step ${n}`, resultSummary: "ok",
        guardrails: n === 3 ? [{ guard: "output.schema", verdict: "reject", detail: "bad json" }] : [], durationMs: 1, tokens: 0,
      }));
      const events = steps.map((s) => ({ id: `EV-${tag}-agent-${s.n}`, entityId: ID, type: "agent_step", actor: agentActor, ts: s.atMs, payload: { step: s } }) as unknown as IncidentEvent);
      const statusBefore = (await store.get(ID))!.status;
      await store.append(ID, events);
      const loaded = (await store.load(ID))!;
      expect(loaded.row.status).toBe(statusBefore);
      expect(isLifecycleEvent("agent_step")).toBe(false);
      const rebuilt = loaded.events.filter((e) => e.type === ("agent_step" as string)).map((e) => (e.payload as { step: TrajectoryStep }).step);
      expect(rebuilt).toEqual(steps);
    });
  });
}
