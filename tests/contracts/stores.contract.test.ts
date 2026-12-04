// Contract tests for the platform's own state ports: IdempotencyStore (shared by every API instance, R17),
// AuditStore and ConfigStore. The in-memory reference runs everywhere; Postgres adapters run when the
// database is reachable. Any adapter exported by @ops/adapters that looks like an IdempotencyStore
// (get / putIfAbsent / complete / recordReplay) is discovered and run through the same suite.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as adapters from "@ops/adapters";
import { InMemoryIdempotencyStore, type AuditStore, type ExecutionRecord, type IdempotencyStore } from "@ops/core";
import { PgAuditStore, PgConfigStore, type Sql } from "@ops/adapters";
import { config, human, optionalModule } from "../helpers";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "./pg";

const NOW = Date.parse("2026-12-03T02:05:00+06:00");

function record(key: string, p: Partial<ExecutionRecord> = {}): ExecutionRecord {
  return { idempotencyKey: key, actionId: "ACT-003", argsDigest: "args-1", state: "in_progress", firstAtMs: NOW, actor: human, replays: [], ...p };
}

function idempotencyContract(label: string, make: () => Promise<IdempotencyStore>) {
  describe(`IdempotencyStore contract: ${label}`, () => {
    let store: IdempotencyStore;
    const key = () => `contract-${label.replace(/\W+/g, "-")}-${Math.random().toString(36).slice(2, 10)}`;
    beforeAll(async () => {
      store = await make();
    });

    it("get on an unknown key → undefined", async () => {
      expect(await store.get(key())).toBeUndefined();
    });
    it("putIfAbsent reserves a key once", async () => {
      const k = key();
      expect(await store.putIfAbsent(record(k))).toBe(true);
      expect(await store.putIfAbsent(record(k, { argsDigest: "other" }))).toBe(false);
      expect((await store.get(k))?.argsDigest).toBe("args-1");
    });
    it("putIfAbsent is atomic: 20 concurrent reservations, exactly one wins", async () => {
      const k = key();
      const wins = await Promise.all(Array.from({ length: 20 }, () => store.putIfAbsent(record(k))));
      expect(wins.filter(Boolean)).toHaveLength(1);
    });
    it("complete stores the outcome and marks the record done", async () => {
      const k = key();
      await store.putIfAbsent(record(k));
      await store.complete(k, { status: "applied", detail: "20 → 200", before: 20, after: 200 });
      expect(await store.get(k)).toMatchObject({ state: "done", outcome: { status: "applied", before: 20, after: 200 } });
    });
    it("recordReplay appends, keeping who and when", async () => {
      const k = key();
      await store.putIfAbsent(record(k));
      await store.recordReplay(k, { atMs: NOW + 1000, actor: human });
      await store.recordReplay(k, { atMs: NOW + 2000, actor: human });
      const r = await store.get(k);
      expect(r?.replays.map((x) => x.atMs)).toEqual([NOW + 1000, NOW + 2000]);
      expect(r?.replays[0].actor).toMatchObject({ id: human.id, kind: "human" });
    });
    it("records read back are copies (mutating one does not change the store)", async () => {
      const k = key();
      await store.putIfAbsent(record(k));
      const r = await store.get(k);
      r!.replays.push({ atMs: 1, actor: human });
      expect((await store.get(k))?.replays).toHaveLength(0);
    });
  });
}

idempotencyContract("InMemoryIdempotencyStore (core reference)", async () => new InMemoryIdempotencyStore());

// Discover Postgres-backed idempotency stores by shape, from the barrel and from the incident store module
// (the incident/outbox lane may not have exported it from the barrel yet).
type Ctor = new (sql: Sql) => IdempotencyStore;
const looksLikeIdempotencyStore = (v: unknown) =>
  typeof v === "function" && ["get", "putIfAbsent", "complete", "recordReplay"].every((m) => typeof (v as { prototype?: Record<string, unknown> }).prototype?.[m] === "function");
const incidentStoreModule = await optionalModule<Record<string, unknown>>("packages/adapters/src/db/incidentStore.ts");
const candidates = new Map<unknown, string>();
for (const [k, v] of [...Object.entries(adapters), ...Object.entries(incidentStoreModule.mod ?? {})]) {
  if (k !== "InMemoryIdempotencyStore" && looksLikeIdempotencyStore(v) && !candidates.has(v)) candidates.set(v, k);
}
const discovered = [...candidates].map(([v, k]) => [k, v]) as unknown as [string, Ctor][];

const PG = await pgAvailable();
let db: TestDb | undefined;
const sqlOnce = async () => (db ??= await openTestDb()).sql;
afterAll(async () => {
  await db?.close();
});

if (discovered.length === 0) {
  describe("IdempotencyStore contract: Postgres", () => {
    it.todo(`no Postgres IdempotencyStore found (${incidentStoreModule.reason || "incidentStore.ts has none"}; incident/outbox lane in progress)`);
  });
}
for (const [name, Ctor] of discovered) {
  if (PG) idempotencyContract(`${name} (Postgres)`, async () => new Ctor(await sqlOnce()));
  else
    describe(`IdempotencyStore contract: ${name}`, () => {
      it.skip(`skipped: ${PG_SKIP_REASON}`, () => {});
    });
}

function auditContract(label: string, make: () => Promise<AuditStore>) {
  describe(`AuditStore contract: ${label}`, () => {
    let store: AuditStore;
    const entity = `INC-CONTRACT-${Math.random().toString(36).slice(2, 8)}`;
    beforeAll(async () => {
      store = await make();
    });
    it("append returns the stored event with an id and the given time", async () => {
      const e = await store.append({ entityId: entity, eventType: "incident_detected", actor: "platform", tsMs: NOW, payload: { summary: "payments-api 503s" } });
      expect(e).toMatchObject({ entityId: entity, eventType: "incident_detected", actor: "platform", tsMs: NOW, payload: { summary: "payments-api 503s" } });
      expect(e.id).toMatch(/\S/);
    });
    it("list by entity returns only that entity, newest first, and respects the limit", async () => {
      await store.append({ entityId: entity, eventType: "cause_attributed", actor: "agent", tsMs: NOW + 1, payload: { field: "maxConnections" } });
      await store.append({ entityId: `${entity}-other`, eventType: "incident_detected", actor: "platform", tsMs: NOW + 2, payload: {} });
      const list = await store.list({ entityId: entity });
      expect(list.map((e) => e.eventType)).toEqual(["cause_attributed", "incident_detected"]);
      expect(await store.list({ entityId: entity, limit: 1 })).toHaveLength(1);
    });
    it("nested payloads round-trip unchanged", async () => {
      const payload = { before: { maxConnections: 20 }, after: { maxConnections: 200 }, evidence: ["MET-A598", "LOG-A567"] };
      const e = await store.append({ entityId: entity, eventType: "action_executed", actor: "sre-demo", tsMs: NOW + 3, payload });
      expect((await store.list({ entityId: entity }))[0]).toMatchObject({ id: e.id, payload });
    });
  });
}

if (PG) {
  auditContract("PgAuditStore (Postgres)", async () => new PgAuditStore(await sqlOnce()));

  describe("ConfigStore contract: PgConfigStore (Postgres)", () => {
    it("save creates a new version; current returns the latest; older versions are kept", async () => {
      const store = new PgConfigStore(await sqlOnce());
      const a = await store.save(config, "test");
      const changed = { ...config, slo: { ...config.slo, defaults: { ...config.slo.defaults, objective: 0.99 } } };
      const b = await store.save(changed, "test");
      expect(b.version).toBeGreaterThan(a.version);
      const cur = await store.current();
      expect(cur.version).toBe(b.version);
      expect(cur.config.slo.defaults.objective).toBe(0.99);
    });
  });
} else {
  describe("AuditStore / ConfigStore contract: Postgres", () => {
    it.skip(`skipped: ${PG_SKIP_REASON}`, () => {});
  });
}

describe("state ports still being built", () => {
  it.todo("Notification port adapter (the worker writes notifications rows; no Notification port implementation is declared yet)");
  // Outbox drain by the worker: tests/contracts/outbox.contract.test.ts
});
