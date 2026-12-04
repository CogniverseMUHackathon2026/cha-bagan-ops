// Contract test for the CorrectionStore port (R14 operator corrections): recorded once per id with person,
// role, time and rationale; read back intact, oldest first; queried by kind, incident, service, target object
// and failure mode. Runs on the in-memory reference and on PgCorrectionStore when Postgres is reachable.

import { afterAll, describe, expect, it } from "vitest";
import { InMemoryCorrectionStore, type CorrectionStore, type OperatorCorrection } from "@ops/core";
import { PgCorrectionStore } from "@ops/adapters";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "./pg";

const NOW = Date.parse("2026-12-03T02:05:00+06:00");

function corrections(tag: string): OperatorCorrection[] {
  const svc = `ledger-${tag}`;
  return [
    {
      id: `COR-${tag}-1`,
      incidentId: `INC-${tag}-1`,
      kind: "attribution_corrected",
      actor: { id: "nadia.rahman@kolapata.example", role: "service-owner" },
      atMs: NOW + 2_000,
      rationale: "the batch writer holds a DB connection far longer; the pool change alone stays within headroom",
      service: svc,
      match: { mode: "pool_overflow", upstream: "ledger-db" },
      correctCause: { objectKind: "Deployment", objectName: `ledger-writer-${tag}`, field: "spec.template.env.BATCH_SIZE" },
    },
    {
      id: `COR-${tag}-2`,
      incidentId: `INC-${tag}-2`,
      kind: "candidate_rejected",
      actor: { id: "rakib.hasan@kolapata.example", role: "sre-on-call" },
      atMs: NOW + 1_000,
      rationale: "the DestinationRule change was reverted before onset",
      service: svc,
      match: { mode: "host_ejection" },
      rejected: { objectKind: "DestinationRule", objectName: `ledger-dr-${tag}` },
    },
    {
      id: `COR-${tag}-3`,
      incidentId: `INC-${tag}-2`,
      kind: "exclusion_explained",
      actor: { id: "rakib.hasan@kolapata.example", role: "sre-on-call" },
      atMs: NOW + 3_000,
      rationale: "canary traffic is real users but owned by the rollout",
      service: `edge-${tag}`,
      match: {},
      exclusion: { ruleId: "canary", note: "Canary failures are real user failures; report them as canary health." },
    },
  ];
}

function correctionContract(label: string, make: () => Promise<CorrectionStore>) {
  describe(`CorrectionStore contract: ${label}`, () => {
    const tag = () => Math.random().toString(36).slice(2, 8);
    const seeded = async () => {
      const store = await make();
      const t = tag();
      const cs = corrections(t);
      for (const c of cs) await store.record(c);
      return { store, t, cs };
    };

    it("round-trips every field (nested match, target, exclusion, actor)", async () => {
      const { store, t, cs } = await seeded();
      const back = await store.list({ incidentId: `INC-${t}-1` });
      expect(back).toEqual([cs[0]]);
      const two = await store.list({ incidentId: `INC-${t}-2` });
      expect(two).toEqual([cs[1], cs[2]]);
    });

    it("recording the same id twice keeps the first (idempotent by id)", async () => {
      const { store, t, cs } = await seeded();
      const again = await store.record({ ...cs[0], rationale: "a different rationale" });
      expect(again.rationale).toBe(cs[0].rationale);
      expect(await store.list({ incidentId: `INC-${t}-1` })).toHaveLength(1);
    });

    it("refuses a correction without a rationale", async () => {
      const store = await make();
      const c = { ...corrections(tag())[0], rationale: "  " };
      await expect(store.record(c)).rejects.toThrow(/rationale/);
    });

    it("queries by service, oldest first", async () => {
      const { store, t } = await seeded();
      expect((await store.list({ service: `ledger-${t}` })).map((c) => c.id)).toEqual([`COR-${t}-2`, `COR-${t}-1`]);
      expect((await store.list({ service: `edge-${t}` })).map((c) => c.id)).toEqual([`COR-${t}-3`]);
      expect(await store.list({ service: `nothing-${t}` })).toEqual([]);
    });

    it("queries by target object (the correct cause or the rejected candidate), with or without kind", async () => {
      const { store, t } = await seeded();
      expect((await store.list({ object: { objectName: `ledger-writer-${t}` } })).map((c) => c.id)).toEqual([`COR-${t}-1`]);
      expect((await store.list({ object: { objectKind: "DestinationRule", objectName: `ledger-dr-${t}` } })).map((c) => c.id)).toEqual([`COR-${t}-2`]);
      expect(await store.list({ object: { objectKind: "Deployment", objectName: `ledger-dr-${t}` } })).toEqual([]);
    });

    it("queries by kind and failure mode (a correction with no mode applies to any mode)", async () => {
      const { store, t } = await seeded();
      const mine = (cs: OperatorCorrection[]) => cs.filter((c) => c.id.startsWith(`COR-${t}-`)).map((c) => c.id);
      expect(mine(await store.list({ kind: "candidate_rejected" }))).toEqual([`COR-${t}-2`]);
      expect(mine(await store.list({ mode: "pool_overflow" }))).toEqual([`COR-${t}-1`, `COR-${t}-3`]);
      expect(mine(await store.list({ service: `ledger-${t}`, mode: "host_ejection" }))).toEqual([`COR-${t}-2`]);
    });
  });
}

correctionContract("InMemoryCorrectionStore (core reference)", async () => new InMemoryCorrectionStore());

const PG = await pgAvailable();
let db: TestDb | undefined;
afterAll(async () => {
  await db?.close();
});
if (PG) {
  correctionContract("PgCorrectionStore (Postgres)", async () => new PgCorrectionStore((db ??= await openTestDb()).sql));
} else {
  describe("CorrectionStore contract: PgCorrectionStore", () => {
    it.skip(`skipped: ${PG_SKIP_REASON}`, () => {});
  });
}
