// Chaos tests (Section 19: "kill worker, Collector and LLM adapter mid-incident with no action lost or
// duplicated"), as far as the pieces exist today:
//   - the LLM adapter dies mid-run → the breaker opens, rules take over, no proposal lost or duplicated;
//   - the agent run is killed and restarted → proposals are idempotent, nothing is recorded twice;
//   - identical action submissions race → the side effect happens once, every submission is recorded;
//   - an executor dies mid-action → a retry never applies the side effect a second time;
//   - the outbox worker is killed mid-delivery → the message is delivered later, exactly once;
//   - Postgres is unreachable → remediation execution fails closed (no side effect).
//   - one real API instance is killed behind nginx mid-action (R17) → opt-in with CHAOS_LB=1, end of file.
// The Collector outage drill lives in tests/chaos/collector-outage.test.ts (opt-in).

import { afterAll, describe, expect, it } from "vitest";
import {
  InMemoryIdempotencyStore,
  executeOnce,
  runAgent,
  type AgentControl,
  type AttributionProposal,
  type IdempotencyStore,
  type Reasoning,
  type RemediationCommand,
} from "@ops/core";
import { PgIdempotencyStore, ReasoningHttpError, ResilientReasoning, RulesReasoning, createDb, createFixtureTools, evidenceFromScenario, type FixtureToolExecutor, type Sql } from "@ops/adapters";
import { bundleFor, config, human, optionalModule, scenario, steppingClock, symptomServiceOf } from "../helpers";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "../contracts/pg";
import * as lb from "./lbDrill";

const A = scenario("A");
const services = bundleFor(A, evidenceFromScenario(A)).services;
const NOW = Date.parse("2026-12-03T02:05:00+06:00");

function agent(reasoning: Reasoning, tools: FixtureToolExecutor, control: AgentControl = { autonomy: () => "L2", killSwitch: () => false }) {
  return runAgent({
    incidentId: "INC-A",
    evaluationMs: A.evaluationMs,
    symptomService: symptomServiceOf(A),
    reasoning,
    tools,
    control,
    clock: steppingClock(A.evaluationMs),
    services,
    emergencyPattern: config.safety.emergencyPattern,
    facts: A.context,
  });
}

/** A model that answers the first `healthyCalls` requests (like rules would) and then goes down for good. */
function flakyModel(healthyCalls: number) {
  const rules = new RulesReasoning("flaky-llm");
  let calls = 0;
  const model: Reasoning & { calls: () => number } = {
    name: "flaky-llm",
    calls: () => calls,
    async reason(task) {
      calls++;
      if (calls > healthyCalls) throw new ReasoningHttpError("HTTP 503: model overloaded", 503, true);
      return rules.reason(task);
    },
  };
  return model;
}

const proposeCalls = (t: FixtureToolExecutor, tool: string) => t.calls.filter((c) => c.tool === tool);

describe("chaos: the LLM adapter dies mid-run", () => {
  it("breaker opens, rules take over (labelled degraded), and each proposal is recorded exactly once", async () => {
    const model = flakyModel(1); // attribution succeeds on the model, the plan call hits the outage
    const resilient = new ResilientReasoning(model, { retriesPerCall: 1, failureThreshold: 2, cooldownMs: 60_000, timeoutMs: 1_000 });
    const tools = createFixtureTools(A);
    const run = await agent(resilient, tools);

    expect(run.status).toBe("proposed");
    expect(run.degraded).toBe(true);
    expect(run.adapter).toMatch(/^rules \(degraded: flaky-llm unavailable: HTTP 503/);
    expect(resilient.breaker.state).toBe("open");
    expect(model.calls()).toBe(3); // 1 healthy + 1 failed + 1 retry, then the breaker stops calling it

    // nothing lost: an attribution and a plan were both proposed
    expect((run.attribution as AttributionProposal).object_name).toBe("ledger-service");
    expect(run.plan?.actions.length).toBeGreaterThan(0);
    // nothing duplicated: one call and one stored record per proposal
    expect(proposeCalls(tools, "propose_attribution")).toHaveLength(1);
    expect(proposeCalls(tools, "propose_plan")).toHaveLength(1);
    expect(tools.proposals.size).toBe(1);
    expect(tools.plans.size).toBe(1);
    // the trajectory shows where the model stopped and the fallback started
    const adapters = run.trajectory.filter((s) => s.adapter).map((s) => s.adapter!);
    expect(adapters[0]).toBe("flaky-llm");
    expect(adapters.at(-1)).toMatch(/degraded/);
  });

  it("while the breaker is open the dead model is not called at all", async () => {
    const model = flakyModel(0);
    const resilient = new ResilientReasoning(model, { retriesPerCall: 0, failureThreshold: 1, cooldownMs: 60_000, timeoutMs: 1_000 });
    await agent(resilient, createFixtureTools(A));
    const after = model.calls();
    await agent(resilient, createFixtureTools(A));
    expect(model.calls()).toBe(after);
    expect(after).toBe(1);
  });

  it("a model that hangs is cut off by the timeout and the run still completes", async () => {
    const hang: Reasoning = { name: "hung-llm", reason: () => new Promise(() => {}) };
    const run = await agent(new ResilientReasoning(hang, { retriesPerCall: 0, timeoutMs: 50 }), createFixtureTools(A));
    expect(run.status).toBe("proposed");
    expect(run.adapter).toMatch(/timed out after 50 ms/);
  });
});

describe("chaos: the agent run is killed and started again on the same incident", () => {
  it("the restarted run re-proposes with the same idempotency keys: one stored proposal, the replay is visible", async () => {
    const tools = createFixtureTools(A);
    // first run: killed by the kill switch after it recorded the attribution
    let killed = false;
    const first = await agent(new RulesReasoning(), tools, {
      autonomy: () => "L2",
      killSwitch: () => killed || (killed = tools.calls.some((c) => c.tool === "propose_attribution")),
    });
    expect(first.status).toBe("stopped");
    expect(tools.proposals.size).toBe(1);
    expect(tools.plans.size).toBe(0);

    // the worker comes back and runs the incident again
    const second = await agent(new RulesReasoning(), tools);
    expect(second.status).toBe("proposed");
    expect(tools.proposals.size).toBe(1); // not duplicated
    expect(tools.plans.size).toBe(1); // not lost
    const keys = proposeCalls(tools, "propose_attribution").map((c) => c.args.idempotency_key);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
  });
});

// ---------- concurrent and interrupted execution ----------

function command(world: { applied: number }, p: Partial<RemediationCommand<typeof world>> = {}): RemediationCommand<typeof world> {
  return {
    actionId: "ACT-003",
    idempotencyKey: "revert-ledger-maxconn",
    argsDigest: "args-1",
    precondition: async () => ({ ok: true, value: undefined }),
    execute: async (w) => {
      await new Promise((r) => setTimeout(r, 5)); // a slow cluster call widens the race window
      w.applied++;
      return { status: "applied", detail: "maxConnections 20 → 200", before: 20, after: 200 };
    },
    undo: async () => ({ status: "applied", detail: "undo" }),
    ...p,
  };
}
let seq = 0;
const ctx = () => ({ newId: () => `EV-${++seq}`, nowMs: NOW, incidentId: "INC-004" });

describe("chaos: identical action submissions race (14D concurrency and replay integrity)", () => {
  it.each([2, 10, 50])("%i concurrent submissions with one idempotency key → one effect, every submission recorded", async (n) => {
    const store = new InMemoryIdempotencyStore();
    const world = { applied: 0 };
    const results = await Promise.all(Array.from({ length: n }, () => executeOnce(store, command(world), world, human, ctx())));
    expect(world.applied).toBe(1);
    const events = results.flatMap((r) => (r.ok ? r.value.events : r.error.events));
    expect(events).toHaveLength(n); // two submissions → one effect, two records
    expect(events.filter((e) => e.type === "action_executed")).toHaveLength(1);
    expect(events.filter((e) => e.type === "action_replayed")).toHaveLength(n - 1);
  });

  it("a retry after the race settles returns the original outcome", async () => {
    const store = new InMemoryIdempotencyStore();
    const world = { applied: 0 };
    await Promise.all([executeOnce(store, command(world), world, human, ctx()), executeOnce(store, command(world), world, human, ctx())]);
    const late = await executeOnce(store, command(world), world, human, ctx());
    expect(late.ok && late.value).toMatchObject({ replayed: true, outcome: { status: "applied" } });
    expect(world.applied).toBe(1);
  });
});

// The same race through the shared Postgres store, which is what lets two API instances serve one incident (R17).
const pgStore = await optionalModule<{ PgIdempotencyStore: new (sql: Sql, incidentId?: string | null) => IdempotencyStore }>("packages/adapters/src/db/incidentStore.ts");
const PG = await pgAvailable();
const pgSkip = !PG ? PG_SKIP_REASON : pgStore.mod?.PgIdempotencyStore ? "" : pgStore.reason || "PgIdempotencyStore not exported";
describe("chaos: identical submissions race through the shared Postgres idempotency store", () => {
  let db: TestDb | undefined;
  afterAll(async () => {
    await db?.close();
  });
  it.skipIf(!!pgSkip)(`two "API instances" (separate connection pools) submit the same action 10 times each → one effect${pgSkip ? ` (skipped: ${pgSkip})` : ""}`, async () => {
    db = await openTestDb();
    const second = createDb(db.url); // a second pool = a second API instance
    try {
      const key = `chaos-${Math.random().toString(36).slice(2, 10)}`;
      const stores = [new pgStore.mod!.PgIdempotencyStore(db.sql), new pgStore.mod!.PgIdempotencyStore(second)];
      const world = { applied: 0 };
      const runs = Array.from({ length: 20 }, (_, i) => executeOnce(stores[i % 2], command(world, { idempotencyKey: key }), world, human, ctx()));
      const results = await Promise.all(runs);
      expect(world.applied).toBe(1);
      const events = results.flatMap((r) => (r.ok ? r.value.events : r.error.events));
      expect(events.filter((e) => e.type === "action_executed")).toHaveLength(1);
      expect(events.filter((e) => e.type === "action_replayed")).toHaveLength(19);
      const rec = await stores[1].get(key);
      expect(rec).toMatchObject({ state: "done", outcome: { status: "applied" } });
      expect(rec?.replays.length).toBe(19);
    } finally {
      await second.end({ timeout: 2 });
    }
  });
});

describe("chaos: the executor dies mid-action", () => {
  it("a retry while the first attempt is still in flight is answered IN_PROGRESS and does not apply twice", async () => {
    const store = new InMemoryIdempotencyStore();
    const world = { applied: 0 };
    let release!: () => void;
    const stuck = command(world, {
      execute: async (w) => {
        await new Promise<void>((r) => (release = r)); // the worker hangs here (killed, or a lost connection)
        w.applied++;
        return { status: "applied", detail: "late" };
      },
    });
    const first = executeOnce(store, stuck, world, human, ctx());
    await new Promise((r) => setTimeout(r, 0));
    const retry = await executeOnce(store, command(world), world, human, ctx());
    expect(retry.ok).toBe(false);
    if (!retry.ok) {
      expect(retry.error.code).toBe("IN_PROGRESS");
      expect(retry.error.events.map((e) => e.type)).toEqual(["action_replayed"]);
    }
    expect(world.applied).toBe(0);
    release();
    await first;
    expect(world.applied).toBe(1);
  });

  it("a reservation left in_progress by a dead worker is recovered after a lease timeout, once, and the takeover is recorded", async () => {
    let clock = NOW;
    const store = new InMemoryIdempotencyStore({ leaseMs: 60_000, clock: () => clock });
    const world = { applied: 0 };
    const dead = command(world, {
      execute: () => new Promise<never>(() => {}), // the worker is killed mid-action: never returns, never completes the key
    });
    void executeOnce(store, dead, world, human, ctx());
    await new Promise((r) => setTimeout(r, 0));

    // Inside the lease the key is still held: retries are told IN_PROGRESS.
    clock = NOW + 59_000;
    const early = await executeOnce(store, command(world), world, human, ctx());
    expect(!early.ok && early.error.code).toBe("IN_PROGRESS");

    // After the lease runs out, the same key with the same arguments takes the reservation over and runs.
    clock = NOW + 61_000;
    const [a, b] = await Promise.all([executeOnce(store, command(world), world, human, ctx()), executeOnce(store, command(world), world, human, ctx())]);
    expect(world.applied).toBe(1);
    expect([a, b].filter((r) => r.ok && r.value.leaseRecovered)).toHaveLength(1);
    const rec = await store.get("revert-ledger-maxconn");
    expect(rec).toMatchObject({ state: "done", outcome: { status: "applied" } });
    expect(rec?.replays.filter((x) => x.kind === "lease_recovered")).toHaveLength(1);

    // Different arguments under the same key are still refused, lease or no lease.
    const reused = await executeOnce(store, command(world, { argsDigest: "args-2" }), world, human, ctx());
    expect(!reused.ok && reused.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });
});

// The worker drains the transactional outbox (apps/worker). Kill it in the middle of a delivery: its
// transaction dies with it, so the message is neither lost nor delivered twice.
type Outbox = { drain(w: string, n: number, d: (tx: any, m: { id: number; aggregateId: string }) => Promise<void>): Promise<{ dispatched: number; failed: number }> }; // eslint-disable-line @typescript-eslint/no-explicit-any
const outboxMod = await optionalModule<{ PgOutbox: new (sql: Sql) => Outbox }>("packages/adapters/src/db/incidentStore.ts");
const outboxSkip = !PG ? PG_SKIP_REASON : outboxMod.mod?.PgOutbox ? "" : outboxMod.reason || "PgOutbox not exported";
describe("chaos: the worker is killed mid-delivery", () => {
  let tdb: TestDb | undefined;
  afterAll(async () => {
    await tdb?.close();
  });
  it.skipIf(!!outboxSkip)(`the message stays queued, no other worker takes it while locked, and a new worker delivers it once${outboxSkip ? ` (skipped: ${outboxSkip})` : ""}`, async () => {
    tdb = await openTestDb();
    const sql = tdb.sql;
    await sql`UPDATE outbox SET dispatched_at = now(), dispatched_by = 'test-reset' WHERE dispatched_at IS NULL`; // test DB only
    const tag = `CHAOS-W-${Math.random().toString(36).slice(2, 8)}`;
    const [{ id }] = await sql<{ id: string }[]>`
      INSERT INTO outbox (topic, aggregate_id, dedupe_key, payload)
      VALUES ('notification', ${tag}, ${"notify:" + tag}, ${sql.json({ subject: "incident_detected" })}) RETURNING id`;
    const outboxId = Number(id);
    const deliver = async (tx: any, m: { id: number; aggregateId: string }) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      if (m.aggregateId !== tag) return;
      await tx`INSERT INTO notifications (outbox_id, channel, subject, body, entity_id) VALUES (${m.id}, 'test', 'incident_detected', '', ${tag}) ON CONFLICT (outbox_id) DO NOTHING`;
    };
    const count = async () => (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM notifications WHERE outbox_id = ${outboxId}`)[0].n;

    // worker 1 claims the message, writes the notification inside its transaction, then hangs
    const doomedPool = createDb(tdb.url);
    let pid = 0;
    let reached!: () => void;
    let unhang!: () => void;
    const atDelivery = new Promise<void>((r) => (reached = r));
    const hang = new Promise<void>((r) => (unhang = r));
    const doomed = new outboxMod.mod!.PgOutbox(doomedPool)
      .drain("worker-doomed", 10, async (tx, m) => {
        await deliver(tx, m);
        if (m.aggregateId !== tag) return;
        pid = Number((await tx`SELECT pg_backend_pid() AS p`)[0].p);
        reached();
        await hang;
      })
      .then(
        () => "committed",
        () => "died",
      );
    await atDelivery;

    // while worker 1 holds the row lock, worker 2 skips it: no double delivery
    const meanwhile = await new outboxMod.mod!.PgOutbox(sql).drain("worker-2", 10, deliver);
    expect(meanwhile.dispatched).toBe(0);
    expect(await count()).toBe(0); // worker 1's write is not visible: it never committed

    // kill worker 1's database session (process death looks the same to Postgres)
    await sql`SELECT pg_terminate_backend(${pid})`;
    unhang();
    expect(await doomed).toBe("died");
    await doomedPool.end({ timeout: 1 }).catch(() => {});

    // worker 2 comes round again: the message is still there and is delivered exactly once
    const after = await new outboxMod.mod!.PgOutbox(sql).drain("worker-2", 10, deliver);
    expect(after.dispatched).toBe(1);
    expect(await count()).toBe(1);
    const [r] = await sql<{ dispatched_by: string }[]>`SELECT dispatched_by FROM outbox WHERE id = ${outboxId}`;
    expect(r.dispatched_by).toBe("worker-2");
  });
});

describe("chaos: Postgres unreachable (14C)", () => {
  it("remediation execution fails closed: the shared idempotency store is down, so the action never runs and the error surfaces", async () => {
    // Port 1 on loopback: connection refused at once, no external network. Same adapter the API uses (R17 shared store).
    const dead = createDb("postgres://ops:ops@127.0.0.1:1/unreachable");
    const store = new PgIdempotencyStore(dead, "INC-CHAOS-PG");
    const world = { applied: 0 };
    try {
      await expect(executeOnce(store, command(world, { idempotencyKey: "pg-down-1" }), world, human, ctx())).rejects.toThrow();
      expect(world.applied).toBe(0); // no reservation could be made → no side effect (never "run anyway")
      // a retry while it is still down is refused the same way: still nothing applied
      await expect(executeOnce(store, command(world, { idempotencyKey: "pg-down-1" }), world, human, ctx())).rejects.toThrow();
      expect(world.applied).toBe(0);
    } finally {
      await dead.end({ timeout: 1 }).catch(() => {});
    }
  });
});

describe("chaos: process kills that need running infrastructure", () => {
  // In-process equivalents are covered above (executor killed mid-action, concurrent replays, worker killed mid-delivery).
  // The Collector outage (R7) is a real drill in tests/chaos/collector-outage.test.ts, opt-in with CHAOS_DOCKER=1.
  // The API-instance kill (R17) is the real drill below, opt-in with CHAOS_LB=1.
  it.todo("Postgres unreachable: the API labels read-only degraded mode on /api/health (14C) — needs a running API instance (apps/web, server lane)");
});

// ---------- R17: kill one real API instance behind nginx, mid-incident (opt-in: CHAOS_LB=1) ----------
// Needs: nginx on :8088 (pnpm infra:up), two production instances on 3001/3002 (a production build, then
// `node scripts/serve-cluster.mjs --no-worker`), Postgres. The drill kills an instance (taskkill /T /F, or SIGKILL)
// while it is provably inside an action execution, and brings it back with `serve-cluster.mjs start <port>`.
// Spec L1405-1407: "One API instance killed mid-incident: the balancer stops routing to it within its health-check
// interval, the UI keeps working, and a replayed action is still applied once." L1442: "no action lost or duplicated."
// Run: CHAOS_LB=1 CHAOS_LB_EVIDENCE_DIR=reports/test-evidence/load-balancer pnpm exec vitest run tests/chaos/chaos.test.ts -t R17
const CHAOS_LB = process.env.CHAOS_LB === "1";
describe.skipIf(!CHAOS_LB)("chaos R17: one API instance killed behind nginx mid-incident (CHAOS_LB=1, real servers)", () => {
  const [A1, A2] = lb.PORTS;
  const evidenceDir = process.env.CHAOS_LB_EVIDENCE_DIR;
  let sql: Sql;
  afterAll(async () => {
    // Never leave an instance down: bring back any that the drill killed.
    for (const port of lb.PORTS) if (!lb.pidListening(port)) lb.restartInstance(port, evidenceDir);
    await sql?.end({ timeout: 2 });
  });

  it("preflight: nginx and both instances answer, each through the balancer", async () => {
    expect((await lb.call(lb.LB, "GET", "/lb/health")).status).toBe(200);
    for (const port of lb.PORTS) {
      const r = await lb.call(`http://localhost:${port}`, "GET", "/api/livez");
      expect(r.status, `api-${port} must be running (node scripts/serve-cluster.mjs --no-worker)`).toBe(200);
      expect(lb.pidListening(port)).toBeGreaterThan(0);
    }
    const seen = new Set<number>();
    for (let i = 0; i < 6; i++) {
      const r = await lb.call(lb.LB, "GET", "/api/readyz");
      expect(r.status).toBe(200);
      expect(r.json?.checks?.database?.ok).toBe(true);
      seen.add(r.upstream.at(-1)!);
    }
    expect([...seen].sort()).toEqual([...lb.PORTS].sort());
    sql = lb.openDb();
  });

  // Variant 1: the victim dies in the middle of the side effect (PR opened, CI passed, merged; blocked writing the
  // GitOps sync to the cluster). Its reservation is IN_PROGRESS with a 180 s lease that nobody renews any more.
  it(`kill api-${A1} in the middle of a Git revert: traffic keeps succeeding via api-${A2}, the retried action is applied once and the incident moves on`, async () => {
    await lb.withDrillSettings(async () => {
      const p = await lb.prepareExecutingIncident();
      lb.log(`incident ${p.id} (run ${p.runId}) EXECUTING, action ${p.actionId}`);
      const traffic = lb.startTraffic(() => ["/api/livez", "/api/readyz", `/api/incidents/${p.id}`, "/api/slo", "/slo", "/incidents"]);
      try {
        await lb.sleep(3_000);
        const baseline = new Set(traffic.samples.map((s) => s.upstream.at(-1)));
        expect([...baseline].sort(), "before the kill both instances serve").toEqual([A1, A2].sort());

        const key = `r17-kill-${p.runId}`;
        const body = { plan_id: p.planId, action_id: p.actionId, actor: "auto-agent", idempotency_key: key };
        const lock = await lb.holdLock(sql, (tx) => tx`SELECT field FROM sim_cluster_objects WHERE run_id = ${p.runId} AND object_ref = ${p.objectRef} FOR UPDATE`);
        expect(lock.rows).toBeGreaterThan(0);
        const inflight = lb.call(`http://localhost:${A1}`, "POST", `/api/incidents/${p.id}/actions`, body, 120_000);
        await lb.waitFor("the victim to be blocked inside the execution", async () => (await lb.waitersOn(sql, lock.pid)) > 0 && (await lb.ledger(sql, p, key)).idempotency?.status === "IN_PROGRESS", 20_000);
        const midAction = await lb.ledger(sql, p, key);
        lb.log("mid-action ledger", JSON.stringify(midAction));
        const victimPid = lb.pidListening(A1)!;
        const killAt = Date.now();
        lb.killTree(victimPid);
        lb.log(`killed api-${A1} (pid ${victimPid})`);
        await lb.waitFor("the port to close", async () => !lb.pidListening(A1), 10_000);
        const terminateSessions = process.env.CHAOS_LB_TERMINATE_SESSIONS === "1";
        if (terminateSessions) {
          // Variant: the victim's database sessions die with it (its in-flight statement never commits).
          await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE ${lock.pid}::int = ANY(pg_blocking_pids(pid))`;
        }
        await lock.release();
        const lost = await inflight;
        lb.log(`in-flight request to the victim: ${lost.status} ${lost.error ?? ""}`);
        expect(lost.status, "the in-flight request died with the instance").toBe(0);
        await lb.sleep(500);
        const afterKill = await lb.ledger(sql, p, key);
        lb.log("after-kill ledger", JSON.stringify(afterKill));

        // The client retries the same key through the balancer at once: the survivor answers; nothing runs twice.
        const early = await lb.call(lb.LB, "POST", `/api/incidents/${p.id}/actions`, body);
        lb.log(`immediate retry via LB: ${early.status} ${early.json?.error ?? ""} upstream=${early.upstream}`);

        // Retry every 5 s until the dead executor's lease (180 s for git_pr) runs out and the survivor takes it over.
        const retries: { at: number; status: number; error?: string; upstream: number[] }[] = [];
        const final = await lb.waitFor(
          "lease recovery",
          async () => {
            const r = await lb.call(lb.LB, "POST", `/api/incidents/${p.id}/actions`, body);
            retries.push({ at: Date.now() - killAt, status: r.status, error: r.json?.error, upstream: r.upstream });
            // A client retries the same key on IN_PROGRESS and on transport errors (the key makes that safe).
            return (r.status === 409 && r.json?.error === "IN_PROGRESS") || [0, 502, 503, 504].includes(r.status) ? null : r;
          },
          240_000,
          5_000,
        );
        lb.log(`recovery answered via ${final.upstream}: ${final.status} ${final.json?.error ?? ""} ${String(final.json?.outcome?.detail ?? final.json?.message ?? "").slice(0, 200)}`);
        const replay = await lb.call(lb.LB, "POST", `/api/incidents/${p.id}/actions`, body);
        const after = await lb.ledger(sql, p, key);
        lb.log("final ledger", JSON.stringify(after));

        // Restart the victim and watch nginx put it back in rotation.
        const restartAt = Date.now();
        lb.restartInstance(A1, evidenceDir);
        await lb.waitFor(`api-${A1} back`, async () => (await lb.call(`http://localhost:${A1}`, "GET", "/api/livez", undefined, 2_000)).status === 200, 90_000, 500);
        await lb.waitFor(`nginx routing to api-${A1} again`, async () => traffic.samples.some((s) => s.at > restartAt && s.upstream.at(-1) === A1 && s.status === 200), lb.FAIL_TIMEOUT_MS + 30_000, 250);
        const backAt = traffic.samples.find((s) => s.at > restartAt && s.upstream.at(-1) === A1 && s.status === 200)!.at;
        await traffic.stop();
        const routing = lb.routingReport(traffic.samples, A1, A2, killAt, restartAt);
        lb.writeEvidence(`r17-kill-mid-action-${p.id}.json`, {
          variant: terminateSessions ? "process killed and its database sessions terminated" : "process killed; its in-flight SQL statement left to Postgres",
          incident: p, key, killAt: new Date(killAt).toISOString(), victimPid, midAction, afterKill, inflight: lost,
          early: { status: early.status, error: early.json?.error, upstream: early.upstream },
          retries, final: { status: final.status, upstream: final.upstream, body: final.json }, replay: { status: replay.status, replayed: replay.json?.replayed, error: replay.json?.error, upstream: replay.upstream }, after,
          restart: { restartAt: new Date(restartAt).toISOString(), backInRotationAfterMs: backAt - restartAt }, routing,
          samples: traffic.samples.map((s) => ({ ...s, at: s.at - killAt })),
        });
        lb.log("routing", JSON.stringify({ ...routing, victimAttemptOffsetsMs: undefined, failures: routing.failures.slice(0, 5) }));

        // R17 "the balancer stops routing to it ... the UI keeps working": no request that started after the kill
        // was answered by the dead instance or failed; every attempt nginx made on it was retried on the survivor.
        expect(routing.requests).toBeGreaterThan(50);
        expect(routing.non2xx, JSON.stringify(routing.failures.slice(0, 5))).toBe(0);
        expect(routing.servedByVictim).toBe(0);
        expect(routing.failedOverInline).toBe(routing.attemptsOnVictim);
        // "... within its health-check interval": after one fail_timeout nginx only re-probes the dead upstream.
        expect(routing.attemptsOnVictimAfterFirstFailTimeout).toBeLessThan(routing.requests * 0.25);

        // While the dead executor's lease lives, the survivor refuses to run the action a second time.
        expect(early.upstream.at(-1)).toBe(A2);
        expect(early.status).toBe(409);
        expect(early.json?.error).toBe("IN_PROGRESS");
        // "A replayed action is still applied once": one PR, one cluster change per reverted field, one execution.
        expect(after.prs).toHaveLength(1);
        const fields = after.clusterChanges.map((c) => c.field);
        expect(new Set(fields).size).toBe(fields.length);
        expect(after.events.action_executed ?? 0).toBeLessThanOrEqual(1);
        // "No action lost": the survivor finished the dead instance's work; the incident did not stall.
        expect(final.status, `recovery answered ${final.status} ${final.json?.error}: ${final.json?.message}`).toBe(201);
        expect(final.json?.outcome?.status).toBe("applied");
        expect(after.prs[0].status).toBe("synced");
        expect(after.idempotency).toMatchObject({ status: "DONE", leaseRecovered: 1 });
        expect(after.events.action_executed).toBe(1);
        expect(after.incidentStatus).toBe("VERIFYING");
        expect(replay.status).toBe(200);
        expect(replay.json?.replayed).toBe(true);
      } finally {
        await traffic.stop();
      }
    });
  }, 420_000);

  // Variant 2: the victim dies after the side effect and its idempotency record are committed, while it waits to
  // record the lifecycle transition (EXECUTING → VERIFYING). The retry must not apply the effect again, and must not
  // leave the incident stranded in EXECUTING either.
  it(`kill api-${A2} after the effect is recorded but before the incident moves on: the retry is a replay and the incident is not stranded`, async () => {
    await lb.withDrillSettings(async () => {
      const p = await lb.prepareExecutingIncident();
      lb.log(`incident ${p.id} (run ${p.runId}) EXECUTING, action ${p.actionId}`);
      const key = `r17-kill-after-effect-${p.runId}`;
      const body = { plan_id: p.planId, action_id: p.actionId, actor: "auto-agent", idempotency_key: key };
      const lock = await lb.holdLock(sql, (tx) => tx`SELECT id FROM incidents WHERE id = ${p.id} FOR UPDATE`);
      const inflight = lb.call(`http://localhost:${A2}`, "POST", `/api/incidents/${p.id}/actions`, body, 120_000);
      await lb.waitFor("the effect recorded and the victim waiting to append", async () => (await lb.waitersOn(sql, lock.pid)) > 0 && (await lb.ledger(sql, p, key)).idempotency?.status === "DONE", 20_000);
      const midAction = await lb.ledger(sql, p, key);
      lb.log("mid-action ledger", JSON.stringify(midAction));
      const victimPid = lb.pidListening(A2)!;
      const killAt = Date.now();
      lb.killTree(victimPid);
      lb.log(`killed api-${A2} (pid ${victimPid})`);
      await lb.waitFor("the port to close", async () => !lb.pidListening(A2), 10_000);
      await lock.release();
      const lost = await inflight;
      await lb.sleep(500);

      const retry = await lb.call(lb.LB, "POST", `/api/incidents/${p.id}/actions`, body);
      lb.log(`retry via LB: ${retry.status} replayed=${retry.json?.replayed} upstream=${retry.upstream} incident=${retry.json?.incident?.status}`);
      const after = await lb.ledger(sql, p, key);
      lb.log("final ledger", JSON.stringify(after));
      const restartAt = Date.now();
      lb.restartInstance(A2, evidenceDir);
      await lb.waitFor(`api-${A2} back`, async () => (await lb.call(`http://localhost:${A2}`, "GET", "/api/livez", undefined, 2_000)).status === 200, 90_000, 500);
      lb.writeEvidence(`r17-kill-after-effect-${p.id}.json`, {
        incident: p, key, killAt: new Date(killAt).toISOString(), victimPid, midAction, inflight: lost,
        retry: { status: retry.status, upstream: retry.upstream, body: retry.json }, after, restartAt: new Date(restartAt).toISOString(),
      });

      expect(lost.status, "the in-flight request died with the instance").toBe(0);
      // Not duplicated: the retry is answered from the record; the PR and each cluster change exist once.
      expect(retry.upstream.at(-1)).toBe(A1);
      expect(retry.status).toBe(200);
      expect(retry.json?.replayed).toBe(true);
      expect(after.prs).toHaveLength(1);
      expect(after.prs[0].status).toBe("synced");
      const fields = after.clusterChanges.map((c) => c.field);
      expect(new Set(fields).size).toBe(fields.length);
      // Not lost: the execution the dead instance performed reaches the incident's history and the incident moves on.
      expect(after.events.action_executed ?? 0, "action_executed recorded once for the applied effect").toBe(1);
      expect(after.incidentStatus, "the incident must not stay EXECUTING after its action was applied").toBe("VERIFYING");
    });
  }, 300_000);
});
