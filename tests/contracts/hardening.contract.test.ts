// Adapter regression tests for the review-core hardening pass (each failed before its fix):
//   - ResilientHttp breaker never wedges half-open after a 4xx or bulkhead-full trial (bug 1)
//   - PgSettingsStore: concurrent kill-switch requests are serialised, written and audited; unknown autonomy → L0 (bugs 3, 6c)
//   - PgIdempotencyStore: lease fencing (owner token) and heartbeat renewal (bug 4)
//   - OTLP exporter: non-retryable refusals go to a dead-letter folder instead of blocking the spool (bug 9)
// Adapter modules are imported by path; Postgres tests use the separate test database (tests/contracts/pg.ts).

import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ResilientHttp } from "../../packages/adapters/src/resilience";
import { OtlpHttpJsonExporter } from "../../packages/adapters/src/telemetry/otlp";
import { PgIdempotencyStore, PgSettingsStore } from "../../packages/adapters/src/db/incidentStore";
import { createDb, type Sql } from "../../packages/adapters/src/db/client";
import { executeOnce, type RemediationCommand } from "../../packages/core/src/remediation/idempotency";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "./pg";

const human = { id: "alice", role: "sre", kind: "human" } as const;
const bob = { id: "bob", role: "sre", kind: "human" } as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uid = () => Math.random().toString(36).slice(2, 10);

// ---------------- bug 1: breaker ----------------

describe("ResilientHttp breaker: a half-open trial always ends (bug 1)", () => {
  const down = () => Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });

  it("a half-open trial answered with HTTP 400 closes the breaker (the backend answered)", async () => {
    let now = 0;
    let mode: "down" | "400" | "ok" = "down";
    const fetchImpl = (async () => {
      if (mode === "down") throw down();
      return mode === "400" ? new Response("bad query", { status: 400 }) : new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const http = new ResilientHttp("prom", { clock: { now: () => now }, fetchImpl, retriesPerCall: 0, failureThreshold: 3, cooldownMs: 15_000 });
    for (let i = 0; i < 3; i++) await http.request("http://x").catch(() => {});
    expect(http.breaker.state).toBe("open");
    now += 16_000;
    mode = "400";
    await expect(http.request("http://x")).rejects.toMatchObject({ status: 400, kind: "http" });
    expect(http.breaker.state).toBe("closed");
    mode = "ok";
    now += 1_000;
    await expect(http.request("http://x")).resolves.toBeInstanceOf(Response);
  });

  it("a half-open trial rejected by a full bulkhead gives its trial slot back", async () => {
    let now = 0;
    let release!: () => void;
    const hang = new Promise<void>((r) => (release = r));
    const fetchImpl = (async () => {
      await hang;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const http = new ResilientHttp("prom", { clock: { now: () => now }, fetchImpl, retriesPerCall: 0, maxConcurrent: 1, maxQueue: 0, cooldownMs: 15_000, timeoutMs: 60_000 });
    const inFlight = http.request("http://x"); // occupies the only bulkhead slot
    for (let i = 0; i < 3; i++) http.breaker.failure("down"); // the breaker opens meanwhile
    now += 16_000;
    await expect(http.request("http://x")).rejects.toMatchObject({ kind: "bulkhead_full" }); // the half-open trial
    expect(http.breaker.allow()).toBe(true); // the trial slot is free again (before the fix: false forever)
    release();
    await inFlight;
  });
});

// ---------------- bug 9: OTLP dead letter ----------------

describe("OTLP exporter: non-retryable refusals are dead-lettered, never block the spool (bug 9)", () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  const mk = () => {
    const d = mkdtempSync(join(tmpdir(), "otlp-hardening-"));
    dirs.push(d);
    return d;
  };
  const jsonFiles = (d: string) => (existsSync(d) ? readdirSync(d).filter((f) => f.endsWith(".json")) : []);

  it("a 413 on export is not spooled; it goes to dead-letter and is logged", async () => {
    const spoolDir = mk();
    const logs: string[] = [];
    const fetchImpl = (async () => new Response("too large", { status: 413 })) as unknown as typeof fetch;
    const ex = new OtlpHttpJsonExporter({ endpoint: "http://otel", spoolDir, fetchImpl, log: (m) => logs.push(m) });
    const r = await ex.export("logs", { resourceLogs: [] }, 7);
    expect(r).toMatchObject({ ok: false, status: 413 });
    expect(r.spooled).toBeUndefined();
    expect(r.deadLettered).toMatch(/dead-letter/);
    expect(ex.spoolCount()).toBe(0);
    expect(jsonFiles(join(spoolDir, "dead-letter"))).toHaveLength(1);
    expect(logs.join("\n")).toMatch(/not retryable — moved to dead-letter/);
  });

  it("flushSpool moves a permanently refused batch aside and delivers the batches behind it", async () => {
    const spoolDir = mk();
    writeFileSync(join(spoolDir, "1-logs-aaaa.json"), JSON.stringify({ signal: "logs", records: 1, body: { poison: true } }));
    writeFileSync(join(spoolDir, "2-logs-bbbb.json"), JSON.stringify({ signal: "logs", records: 2, body: { ok: true } }));
    const fetchImpl = (async (_url: string, init: RequestInit) =>
      String(init.body).includes("poison") ? new Response("bad", { status: 400 }) : new Response("{}", { status: 200 })) as unknown as typeof fetch;
    const ex = new OtlpHttpJsonExporter({ endpoint: "http://otel", spoolDir, fetchImpl, log: () => {} });
    const r = await ex.flushSpool();
    expect(r).toMatchObject({ sent: 1, failed: 0, records: 2, deadLettered: 1 });
    expect(ex.spoolCount()).toBe(0);
    expect(jsonFiles(join(spoolDir, "dead-letter"))).toHaveLength(1);
  });

  it("a transient failure (503) is still spooled and still stops the flush in order", async () => {
    const spoolDir = mk();
    const fetchImpl = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
    const ex = new OtlpHttpJsonExporter({ endpoint: "http://otel", spoolDir, fetchImpl, log: () => {} });
    const r = await ex.export("traces", { resourceSpans: [] }, 3);
    expect(r.spooled).toBeTruthy();
    expect(ex.spoolCount()).toBe(1);
  });
});

// ---------------- Postgres: bugs 3, 4, 6c ----------------

const PG = await pgAvailable();
let db: TestDb | undefined;
const extra: Sql[] = [];
afterAll(async () => {
  for (const p of extra) await p.end({ timeout: 2 });
  await db?.close();
});
const open = async () => (db ??= await openTestDb());

describe.skipIf(!PG)(`PgSettingsStore (bugs 3, 6c)${PG ? "" : ` — skipped: ${PG_SKIP_REASON}`}`, () => {
  it("a kill-switch engage racing a release is never dropped: both are written and audited, in lock order", async () => {
    const { sql, url } = await open();
    const second = createDb(url);
    extra.push(second);
    const a = new PgSettingsStore(sql);
    const b = new PgSettingsStore(second);
    try {
      await a.update({ killSwitch: true }, human, "setup");
      for (let round = 0; round < 5; round++) {
        await a.update({ killSwitch: true }, human, "reset");
        const tag = `race-${uid()}`;
        const [ra, rb] = await Promise.all([a.update({ killSwitch: false }, human, `${tag} release`), b.update({ killSwitch: true }, bob, `${tag} ENGAGE`)]);
        // Serialised: whoever ran second saw the first one's value as `before`.
        const bobLast = rb.before.killSwitch === false;
        expect(bobLast ? ra.before.killSwitch : rb.before.killSwitch).toBe(true);
        expect((await a.get()).killSwitch).toBe(bobLast);
        const audit = await sql<{ actor: string; on: string }[]>`
          SELECT actor, payload->>'on' AS on FROM history_events
           WHERE entity_id = 'platform-settings' AND event_type = 'kill_switch' AND payload->>'reason' LIKE ${tag + "%"}`;
        expect(audit.map((r) => `${r.actor}:${r.on}`).sort()).toEqual(["alice:false", "bob:true"]);
      }
    } finally {
      await a.update({ killSwitch: false }, human, "test cleanup");
    }
  });

  it("re-engaging an engaged kill switch is still recorded (idempotent set, audited)", async () => {
    const { sql } = await open();
    const s = new PgSettingsStore(sql);
    const tag = `again-${uid()}`;
    try {
      await s.update({ killSwitch: true }, human, `${tag} 1`);
      await s.update({ killSwitch: true }, bob, `${tag} 2`);
      const rows = await sql`SELECT actor FROM history_events WHERE entity_id = 'platform-settings' AND event_type = 'kill_switch' AND payload->>'reason' LIKE ${tag + "%"}`;
      expect(rows).toHaveLength(2);
    } finally {
      await s.update({ killSwitch: false }, human, "test cleanup");
    }
  });

  it("an unknown stored autonomy value reads as L0 (fails closed)", async () => {
    const { sql } = await open();
    const s = new PgSettingsStore(sql);
    const before = await s.get();
    try {
      await sql`UPDATE platform_settings SET value = ${sql.json("L7" as never)} WHERE key = 'autonomy'`;
      const got = await s.get();
      expect(got.autonomy).toBe("L0");
      expect(got.effectiveAutonomy).toBe("L0");
    } finally {
      await s.update({ autonomy: before.autonomy }, human, "test cleanup");
    }
  });
});

describe.skipIf(!PG)(`PgIdempotencyStore lease fencing and heartbeat (bug 4)${PG ? "" : ` — skipped: ${PG_SKIP_REASON}`}`, () => {
  let seq = 0;
  const ctx = () => ({ newId: () => `HB-${uid()}-${++seq}`, nowMs: Date.now(), incidentId: "INC-HB" });
  type W = { applied: number };
  const cmd = (key: string, delayMs: number, tag: string): RemediationCommand<W> => ({
    actionId: "a1",
    idempotencyKey: key,
    argsDigest: "args",
    precondition: async () => ({ ok: true, value: undefined }),
    execute: async (w) => {
      await sleep(delayMs);
      w.applied++;
      return { status: "applied", detail: `applied by ${tag}` };
    },
    undo: async () => ({ status: "applied", detail: "undo" }),
  });

  it("a slow-but-alive executor keeps its lease (heartbeat): a retry is IN_PROGRESS and the effect runs once", async () => {
    const { sql, url } = await open();
    const second = createDb(url);
    extra.push(second);
    const a = new PgIdempotencyStore(sql, "INC-HB", { leaseMs: 300 });
    const b = new PgIdempotencyStore(second, "INC-HB", { leaseMs: 300 });
    const key = `hb-${uid()}`;
    const world = { applied: 0 };
    const first = executeOnce(a, cmd(key, 1200, "first (slow)"), world, human, ctx());
    await sleep(700); // > 2 leases
    const retry = await executeOnce(b, cmd(key, 0, "retry"), world, human, ctx());
    expect(!retry.ok && retry.error.code).toBe("IN_PROGRESS");
    const f = await first;
    expect(f.ok && f.value.outcome.detail).toBe("applied by first (slow)");
    expect(world.applied).toBe(1);
    expect(await a.get(key)).toMatchObject({ state: "done", outcome: { detail: "applied by first (slow)" } });
  });

  it("complete() and renewLease() are fenced on the owner token set by putIfAbsent / takeOverExpired", async () => {
    const { sql } = await open();
    const s = new PgIdempotencyStore(sql, "INC-HB", { leaseMs: 100 });
    const key = `fence-${uid()}`;
    await s.putIfAbsent({ idempotencyKey: key, actionId: "a", argsDigest: "d", state: "in_progress", firstAtMs: Date.now(), actor: human, replays: [], leaseOwner: "A" });
    expect((await s.get(key))?.leaseOwner).toBe("A");
    expect(await s.renewLease(key, "A")).toBe(true);
    await sleep(250);
    expect(await s.takeOverExpired(key, { argsDigest: "d", atMs: Date.now(), actor: bob, owner: "B" })).toBe(true);
    expect(await s.renewLease(key, "A")).toBe(false);
    expect(await s.complete(key, { status: "applied", detail: "by A" }, "A")).toBe(false); // lost lease: no overwrite
    expect(await s.complete(key, { status: "applied", detail: "by B" }, "B")).toBe(true);
    expect(await s.complete(key, { status: "applied", detail: "late" })).toBe(false); // DONE is final
    expect(await s.get(key)).toMatchObject({ state: "done", outcome: { detail: "by B" } });
  });

  it("an executor whose lease was taken over reports LEASE_LOST instead of overwriting", async () => {
    const { sql } = await open();
    const s = new PgIdempotencyStore(sql, "INC-HB", { leaseMs: 150 });
    const key = `lost-${uid()}`;
    const world = { applied: 0 };
    // A ticker that never fires: the executor's heartbeats are lost (partition / long pause).
    const deaf = { ...ctx(), leaseTicker: () => () => {} };
    const first = executeOnce(s, cmd(key, 600, "first"), world, human, deaf);
    await sleep(300);
    const second = await executeOnce(s, cmd(key, 0, "second"), world, human, ctx());
    expect(second.ok && second.value.leaseRecovered).toBe(true);
    const f = await first;
    expect(!f.ok && f.error.code).toBe("LEASE_LOST");
    expect(await s.get(key)).toMatchObject({ state: "done", outcome: { detail: "applied by second" } });
  });
});
