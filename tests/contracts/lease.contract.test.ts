// Contract test for idempotency leases (R5 / R17): a reservation left in_progress by a dead executor is taken
// over after its lease runs out, by exactly one submission with the same key and the same arguments. Runs on
// the in-memory reference store and on the Postgres store (two connection pools = two API instances).

import { afterAll, describe, expect, it } from "vitest";
import { InMemoryIdempotencyStore, executeOnce, type ExecutionRecord, type IdempotencyStore, type RemediationCommand } from "@ops/core";
import { PgIdempotencyStore, createDb, type Sql } from "@ops/adapters";
import { human } from "../helpers";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "./pg";

const NOW = Date.parse("2026-12-03T02:05:00+06:00");
const LEASE_MS = 100;
const uid = () => Math.random().toString(36).slice(2, 10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function reservation(key: string, p: Partial<ExecutionRecord> = {}): ExecutionRecord {
  return { idempotencyKey: key, actionId: "ACT-003", argsDigest: "args-1", state: "in_progress", firstAtMs: NOW, actor: { ...human, id: "dead-worker" }, replays: [], ...p };
}

type World = { applied: number };
function command(key: string, p: Partial<RemediationCommand<World>> = {}): RemediationCommand<World> {
  return {
    actionId: "ACT-003",
    idempotencyKey: key,
    argsDigest: "args-1",
    precondition: async () => ({ ok: true, value: undefined }),
    execute: async (w) => {
      await sleep(5);
      w.applied++;
      return { status: "applied", detail: "maxConnections 20 → 200", before: 20, after: 200 };
    },
    undo: async () => ({ status: "applied", detail: "undo" }),
    ...p,
  };
}
let seq = 0;
const ctx = () => ({ newId: () => `EV-${++seq}`, nowMs: NOW + 60_000, incidentId: "INC-LEASE" });

/**
 * `make(leaseMs)` returns two handles on ONE store (for Postgres: two pools). A dead executor is simulated by
 * a reservation that is never completed.
 */
function leaseContract(label: string, make: (leaseMs: number) => Promise<[IdempotencyStore, IdempotencyStore]>) {
  describe(`IdempotencyStore lease contract: ${label}`, () => {
    it("a fresh reservation reports a live lease", async () => {
      const [store] = await make(60_000);
      const k = `lease-${uid()}`;
      await store.putIfAbsent(reservation(k));
      const r = await store.get(k);
      expect(r).toMatchObject({ state: "in_progress", leaseExpired: false });
      expect(r?.leaseExpiresAtMs).toBeGreaterThan(Date.now() - 5_000);
    });

    it("a live lease still answers IN_PROGRESS and nothing runs", async () => {
      const [store] = await make(60_000);
      const k = `lease-${uid()}`;
      await store.putIfAbsent(reservation(k));
      const world = { applied: 0 };
      const r = await executeOnce(store, command(k), world, human, ctx());
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("IN_PROGRESS");
      expect(world.applied).toBe(0);
      expect(await store.takeOverExpired!(k, { argsDigest: "args-1", atMs: NOW, actor: human })).toBe(false);
    });

    it("an expired lease is taken over: the action runs once, the takeover is recorded as lease_recovered", async () => {
      const [store] = await make(LEASE_MS);
      const k = `lease-${uid()}`;
      await store.putIfAbsent(reservation(k));
      await sleep(LEASE_MS * 2.5);
      expect((await store.get(k))?.leaseExpired).toBe(true);
      const world = { applied: 0 };
      const r = await executeOnce(store, command(k), world, human, ctx());
      expect(r.ok && r.value).toMatchObject({ replayed: false, leaseRecovered: true, outcome: { status: "applied" } });
      if (r.ok) {
        expect(r.value.events.map((e) => e.type)).toEqual(["action_executed"]);
        expect(r.value.events[0].payload).toMatchObject({ leaseRecovered: { originalAtMs: NOW, originalActor: "dead-worker" } });
      }
      expect(world.applied).toBe(1);
      const rec = await store.get(k);
      expect(rec).toMatchObject({ state: "done", leaseExpired: false, outcome: { status: "applied" } });
      expect(rec?.replays).toEqual([expect.objectContaining({ kind: "lease_recovered", actor: expect.objectContaining({ id: human.id }) })]);
      // A later retry is an ordinary replay of the recovered outcome.
      const again = await executeOnce(store, command(k), world, human, ctx());
      expect(again.ok && again.value).toMatchObject({ replayed: true, outcome: { status: "applied" } });
      expect(world.applied).toBe(1);
    });

    it("a different args digest gets IDEMPOTENCY_KEY_REUSED even when the lease has expired", async () => {
      const [store] = await make(LEASE_MS);
      const k = `lease-${uid()}`;
      await store.putIfAbsent(reservation(k));
      await sleep(LEASE_MS * 2.5);
      const world = { applied: 0 };
      const r = await executeOnce(store, command(k, { argsDigest: "args-2" }), world, human, ctx());
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
      expect(world.applied).toBe(0);
      expect(await store.takeOverExpired!(k, { argsDigest: "args-2", atMs: NOW, actor: human })).toBe(false);
      expect(await store.get(k)).toMatchObject({ state: "in_progress", leaseExpired: true, replays: [] });
    });

    it("a failed precondition on an expired lease refuses and leaves the reservation recoverable", async () => {
      const [store] = await make(LEASE_MS);
      const k = `lease-${uid()}`;
      await store.putIfAbsent(reservation(k));
      await sleep(LEASE_MS * 2.5);
      const world = { applied: 0 };
      const refused = await executeOnce(store, command(k, { precondition: async () => ({ ok: false, error: "value already changed" }) }), world, human, ctx());
      expect(!refused.ok && refused.error.code).toBe("PRECONDITION_FAILED");
      expect((await store.get(k))?.leaseExpired).toBe(true);
      const ok = await executeOnce(store, command(k), world, human, ctx());
      expect(ok.ok && ok.value.leaseRecovered).toBe(true);
      expect(world.applied).toBe(1);
    });

    it("a done record is never taken over", async () => {
      const [store] = await make(LEASE_MS);
      const k = `lease-${uid()}`;
      await store.putIfAbsent(reservation(k));
      await store.complete(k, { status: "applied", detail: "done" });
      await sleep(LEASE_MS * 2.5);
      expect(await store.takeOverExpired!(k, { argsDigest: "args-1", atMs: NOW, actor: human })).toBe(false);
      expect(await store.get(k)).toMatchObject({ state: "done", leaseExpired: false });
    });

    it("concurrent takeover from two instances: exactly one wins and the action runs once", async () => {
      const [a, b] = await make(LEASE_MS);
      const k = `lease-${uid()}`;
      await a.putIfAbsent(reservation(k));
      await sleep(LEASE_MS * 2.5);
      const claims = await Promise.all(Array.from({ length: 10 }, (_, i) => [a, b][i % 2].takeOverExpired!(k, { argsDigest: "args-1", atMs: NOW + i, actor: human, leaseMs: 60_000 })));
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect((await b.get(k))?.replays.filter((x) => x.kind === "lease_recovered")).toHaveLength(1);
    });

    it("concurrent executeOnce on an expired lease from two instances: one effect, the rest IN_PROGRESS or replayed", async () => {
      const [a, b] = await make(LEASE_MS);
      const k = `lease-${uid()}`;
      await a.putIfAbsent(reservation(k));
      await sleep(LEASE_MS * 2.5);
      const world = { applied: 0 };
      const slow = command(k, {
        leaseMs: 60_000,
        execute: async (w) => {
          await sleep(30);
          w.applied++;
          return { status: "applied", detail: "recovered" };
        },
      });
      const results = await Promise.all(Array.from({ length: 10 }, (_, i) => executeOnce([a, b][i % 2], slow, world, human, ctx())));
      expect(world.applied).toBe(1);
      expect(results.filter((r) => r.ok && r.value.leaseRecovered)).toHaveLength(1);
      for (const r of results) if (!r.ok) expect(r.error.code).toBe("IN_PROGRESS");
    });
  });
}

leaseContract("InMemoryIdempotencyStore (core reference)", async (leaseMs) => {
  const s = new InMemoryIdempotencyStore({ leaseMs });
  return [s, s];
});

const PG = await pgAvailable();
let db: TestDb | undefined;
const extraPools: Sql[] = [];
afterAll(async () => {
  for (const p of extraPools) await p.end({ timeout: 2 });
  await db?.close();
});

if (PG) {
  leaseContract("PgIdempotencyStore (Postgres, two pools)", async (leaseMs) => {
    db ??= await openTestDb();
    if (extraPools.length === 0) extraPools.push(createDb(db.url));
    return [new PgIdempotencyStore(db.sql, "INC-LEASE", { leaseMs }), new PgIdempotencyStore(extraPools[0], "INC-LEASE", { leaseMs })];
  });
} else {
  describe("IdempotencyStore lease contract: PgIdempotencyStore", () => {
    it.skip(`skipped: ${PG_SKIP_REASON}`, () => {});
  });
}
