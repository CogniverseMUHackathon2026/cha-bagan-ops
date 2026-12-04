// Regression tests for the review-core hardening pass. Each test failed before its fix.
// Core modules are imported by path (not the @ops/core barrel) so these stay runnable while other modules change.

import { describe, expect, it } from "vitest";
import { verifyRecovery, assessCauseRemoved } from "../../packages/core/src/remediation/verification";
import { runSafetyChain } from "../../packages/core/src/safety/chain";
import { DEFAULT_GUARDS, ESCALATION_EXEMPT_REASON } from "../../packages/core/src/safety/guards";
import { authorizeTool } from "../../packages/core/src/agent/tools";
import { BudgetGuard } from "../../packages/core/src/agent/guardrails";
import { DEFAULT_AGENT_BUDGET } from "../../packages/core/src/agent/types";
import { validateSloPatch } from "../../packages/core/src/validation";
import { resolveRules, UnknownExclusionRuleError } from "../../packages/core/src/slo/exclusions";
import { InMemoryIdempotencyStore, executeOnce, type LeaseTicker, type RemediationCommand } from "../../packages/core/src/remediation/idempotency";
import type { ConfigRevision } from "../../packages/core/src/types";
import type { ProposedAction } from "../../packages/core/src/remediation/types";
import type { SafetyContext } from "../../packages/core/src/safety/types";

const MIN = 60_000;
const T = 1_700_000_000_000;
const human = { id: "alice", role: "sre", kind: "human" } as const;

describe("verifyRecovery: missing data is never read as healthy (bug 2)", () => {
  it("zero-traffic snapshots after one good minute break the run: no data for 5 min — cannot confirm recovery", () => {
    const v = verifyRecovery({
      snapshots: [{ atMs: T + MIN, errorRate: 0, total: 6000 }, ...[2, 3, 4, 5, 6].map((i) => ({ atMs: T + i * MIN, errorRate: 0, total: 0 }))],
      objective: 0.999,
      holdMs: 5 * MIN,
      nowMs: T + 6 * MIN,
      causeRemoved: true,
    });
    expect(v).toMatchObject({ recovered: false, symptomResolved: false, heldForMs: 0, next: "keep_watching" });
    expect(v.reason).toMatch(/No data for 5 min — cannot confirm recovery/);
  });

  it("a single good snapshot 30 min old does not prove 30 min at target", () => {
    const v = verifyRecovery({ snapshots: [{ atMs: T, errorRate: 0, total: 6000 }], objective: 0.999, holdMs: 5 * MIN, nowMs: T + 30 * MIN, causeRemoved: true });
    expect(v.recovered).toBe(false);
    expect(v.reason).toMatch(/No data for 30 min — cannot confirm recovery/);
  });

  it("a low-traffic snapshot in the middle breaks the run; the hold restarts after it", () => {
    const rates = [6000, 6000, 3, 6000, 6000, 6000, 6000, 6000, 6000];
    const snapshots = rates.map((total, i) => ({ atMs: T + i * MIN, errorRate: 0, total }));
    const v = verifyRecovery({ snapshots, objective: 0.999, holdMs: 6 * MIN, nowMs: T + 8 * MIN, causeRemoved: true, minRequests: 10 });
    expect(v.heldForMs).toBe(5 * MIN); // T+3 … T+8, not T+0 … T+8
    expect(v.recovered).toBe(false);
  });

  it("the hold is measured to the latest usable snapshot, not to nowMs", () => {
    const snapshots = [0, 1, 2, 3, 4].map((i) => ({ atMs: T + i * MIN, errorRate: 0, total: 6000 }));
    const v = verifyRecovery({ snapshots, objective: 0.999, holdMs: 4.5 * MIN, nowMs: T + 4.9 * MIN, causeRemoved: true });
    expect(v.heldForMs).toBe(4 * MIN);
    expect(v.recovered).toBe(false);
  });

  it("the API's simulated verification (30 s buckets from the action to action + hold) still recovers", () => {
    const execAt = T;
    const holdMs = 5 * MIN;
    const snapshots = [];
    for (let t = execAt; t <= execAt + holdMs + 1; t += 30_000) snapshots.push({ atMs: t, errorRate: 0.0002, total: 400 });
    const v = verifyRecovery({ snapshots, objective: 0.999, holdMs, nowMs: execAt + holdMs, causeRemoved: true, minRequests: 10 });
    expect(v).toMatchObject({ recovered: true, heldForMs: holdMs });
  });
});

describe("assessCauseRemoved: an old revert does not remove a re-applied cause (bug 5)", () => {
  const rev = (id: string, prev: string, cur: string, at: number) =>
    ({
      id, source: "git", repository: "cfg", path: "dr.yaml", objectKind: "DestinationRule", objectName: "ledger",
      field: "spec.trafficPolicy.connectionPool.http.http2MaxRequests", previousValue: prev, currentValue: cur,
      commitSha: id, author: "a", authorKind: "human", committedAtMs: at, syncedAtMs: at, message: "m", isEmergency: false,
    }) as unknown as ConfigRevision;
  const cause = { objectKind: "DestinationRule", objectName: "ledger", field: "spec.trafficPolicy.connectionPool.http.http2MaxRequests", previousValue: "200", currentValue: "20" };
  const history = [rev("r1", "200", "20", T - 10 * 24 * 60 * MIN), rev("r2", "20", "200", T - 9 * 24 * 60 * MIN), rev("r3", "200", "20", T - 4 * MIN)];

  it("last week's revert of last week's incident does not count for today's re-applied change", () => {
    const r = assessCauseRemoved({ cause, revisions: history, metrics: [], appliedAtMs: T, mechanismSignals: [] });
    expect(r).toMatchObject({ removed: false, revertRevisionId: null });
  });

  it("a revert after today's cause does count", () => {
    const r = assessCauseRemoved({ cause, revisions: [...history, rev("r4", "20", "200", T)], metrics: [], appliedAtMs: T, mechanismSignals: [] });
    expect(r).toMatchObject({ removed: true, revertRevisionId: "r4" });
  });
});

describe("safety chain: unknown autonomy fails closed; escalation is always allowed (bug 6 + lead request)", () => {
  const policy = { humanRecencyMinutes: 30, emergencyPattern: "EMERGENCY", maxAutoBlastObjects: 1, approverRoleByObjectKind: {}, defaultApproverRole: "sre", approvalTimeoutMinutes: 15 };
  const action = (p: Partial<ProposedAction> = {}) =>
    ({
      id: "a1", level: "roll_back", ladderIndex: 4, title: "Revert", description: "", args: { x: 1 },
      idempotency: "idempotent", reversible: true, reversibility: "revert", channel: "live_cluster", allowlisted: true,
      blastRadius: { scope: "single_object", objects: ["X/y"], services: ["s"], description: "one object" }, rationale: "",
      target: { kind: "Deployment", name: "y" },
      ...p,
    }) as ProposedAction;
  const gate = (p: Partial<SafetyContext>) => runSafetyChain({ action: action(), argsDigest: "d", autonomy: "L3", killSwitch: false, policy, nowMs: T, gitops: null, ...p } as SafetyContext);

  it.each(["L4", "l3", undefined, ""])("autonomy %s → refused by the autonomy guard (no TypeError, no pass)", (autonomy) => {
    const g = gate({ autonomy: autonomy as never });
    expect(g.outcome).toBe("refused");
    if (g.outcome === "refused") expect(g.blockedBy).toBe("autonomy");
    expect(g.trace.find((t) => t.guardId === "autonomy")?.reason).toMatch(/Unknown autonomy level/);
  });

  it("authorizeTool rejects a write at an unknown autonomy level", () => {
    const args = { incident_id: "INC-1", change_id: "c", dry_run: false, idempotency_key: "revert-abcdef12" };
    expect(authorizeTool("open_revert_pr", args, "L4" as never, false)).toMatchObject({ verdict: "reject", guard: "tool.privilege" });
    expect(authorizeTool("open_revert_pr", { ...args, dry_run: true }, undefined as never, false).verdict).toBe("reject");
  });

  it.each([
    ["kill switch on", { killSwitch: true, autonomy: "L3" }],
    ["L0", { autonomy: "L0" }],
    ["L1", { autonomy: "L1" }],
    ["unknown level", { autonomy: "L9" }],
  ])("an escalate-level action is never refused or held (%s)", (_label, p) => {
    const g = runSafetyChain({ action: action({ level: "escalate", channel: "none" as never, allowlisted: false, blastRadius: { scope: "service", objects: [], services: ["s"], description: "a human" } as never }), argsDigest: "d", killSwitch: false, policy, nowMs: T, ...(p as Partial<SafetyContext>) } as SafetyContext);
    expect(g.outcome).toBe("execute");
    expect(g.trace).toHaveLength(DEFAULT_GUARDS.length);
    for (const t of g.trace) expect(t).toMatchObject({ outcome: "pass", reason: ESCALATION_EXEMPT_REASON });
  });

  it("the kill switch and L0 still refuse every other action", () => {
    expect(gate({ killSwitch: true }).outcome).toBe("refused");
    expect(gate({ autonomy: "L0" }).outcome).toBe("refused");
  });
});

describe("exclusion rule ids are own keys only (bug 7)", () => {
  it.each([["constructor"], ["__proto__"], ["toString"], ["canary", "hasOwnProperty"]])("%s is rejected by validation and by resolveRules", (...ids) => {
    const problems = validateSloPatch({ exclusions: ids });
    expect(problems.some((p) => p.field === "exclusions" && /unknown rule id/.test(p.problem))).toBe(true);
    const bad = ids.find((i) => i !== "canary")!;
    expect(() => resolveRules([bad])).toThrow(UnknownExclusionRuleError);
  });
  it("known ids still resolve", () => {
    expect(validateSloPatch({ exclusions: ["canary", "retry_attempt"] })).toEqual([]);
    expect(resolveRules(["canary"]).map((r) => r.id)).toEqual(["canary"]);
  });
});

describe("tool-call budget (bug 8)", () => {
  it("maxToolCalls = 2 stops after exactly 2 calls (>=, like steps)", () => {
    const g = new BudgetGuard({ ...DEFAULT_AGENT_BUDGET, maxToolCalls: 2 }, 0);
    g.toolCalls = 1;
    expect(g.exceeded(0)).toBeNull();
    g.toolCalls = 2;
    expect(g.exceeded(0)?.guard).toBe("budget.tool_calls");
  });
});

describe("idempotency lease fencing and heartbeat (bug 4, in-memory reference store)", () => {
  type W = { applied: number };
  let seq = 0;
  const ctx = (nowMs: number, leaseTicker?: LeaseTicker) => ({ newId: () => `H-${++seq}`, nowMs, incidentId: "INC-H", ...(leaseTicker ? { leaseTicker } : {}) });
  const cmd = (gate: Promise<void> | null, p: Partial<RemediationCommand<W>> = {}): RemediationCommand<W> => ({
    actionId: "a1",
    idempotencyKey: "k1",
    argsDigest: "args",
    precondition: async () => ({ ok: true, value: undefined }),
    execute: async (w) => {
      if (gate) await gate;
      w.applied++;
      return { status: "applied", detail: `apply #${w.applied}` };
    },
    undo: async () => ({ status: "applied", detail: "undo" }),
    ...p,
  });
  /** A ticker the test drives by hand. */
  const manualTicker = () => {
    const ticks: (() => void)[] = [];
    const ticker: LeaseTicker = (_every, tick) => {
      ticks.push(tick);
      return () => ticks.splice(ticks.indexOf(tick), 1);
    };
    return { ticker, fire: () => ticks.forEach((t) => t()), active: () => ticks.length };
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("a slow executor that lost its lease cannot overwrite the takeover's outcome: LEASE_LOST is reported", async () => {
    let clock = T;
    const store = new InMemoryIdempotencyStore({ leaseMs: 60_000, clock: () => clock });
    const world = { applied: 0 };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = manualTicker(); // never fired: the heartbeat is lost (e.g. a long GC pause / network partition)
    const first = executeOnce(store, cmd(gate), world, human, ctx(clock, t.ticker));
    await flush();
    clock += 61_000;
    const second = await executeOnce(store, cmd(null), world, human, ctx(clock));
    release();
    const firstR = await first;
    expect(second.ok && second.value.leaseRecovered).toBe(true);
    expect(firstR.ok).toBe(false);
    if (!firstR.ok) {
      expect(firstR.error.code).toBe("LEASE_LOST");
      expect(firstR.error.events[0].payload).toMatchObject({ leaseLost: true });
    }
    expect((await store.get("k1"))?.outcome?.detail).toBe("apply #1"); // the takeover's outcome stands
    expect(t.active()).toBe(0); // heartbeat stopped
  });

  it("the heartbeat renews the lease while execute() runs, so a live executor is never taken over", async () => {
    let clock = T;
    const store = new InMemoryIdempotencyStore({ leaseMs: 60_000, clock: () => clock });
    const world = { applied: 0 };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = manualTicker();
    const first = executeOnce(store, cmd(gate), world, human, ctx(clock, t.ticker));
    await flush();
    for (let i = 0; i < 4; i++) {
      clock += 40_000; // 160 s in total, well past the 60 s lease
      t.fire();
      await flush();
    }
    const second = await executeOnce(store, cmd(null), world, human, ctx(clock));
    expect(!second.ok && second.error.code).toBe("IN_PROGRESS");
    release();
    const firstR = await first;
    expect(firstR.ok && firstR.value.outcome.detail).toBe("apply #1");
    expect(world.applied).toBe(1);
  });

  it("renewal stops after maxLeaseHoldMs so a hung executor still becomes recoverable", async () => {
    let clock = T;
    const store = new InMemoryIdempotencyStore({ leaseMs: 60_000, clock: () => clock });
    const world = { applied: 0 };
    const t = manualTicker();
    void executeOnce(store, cmd(new Promise<void>(() => {}), { maxLeaseHoldMs: 60_000 }), world, human, ctx(clock, t.ticker));
    await flush();
    for (let i = 0; i < 6; i++) {
      clock += 20_000;
      t.fire(); // ticks every leaseMs/3 = 20 s; only the first 3 (60 s) renew
      await flush();
    }
    clock += 1;
    expect((await store.get("k1"))?.leaseExpired).toBe(true);
  });

  it("complete() is fenced on the owner and on in_progress", async () => {
    const store = new InMemoryIdempotencyStore({ leaseMs: 60_000 });
    await store.putIfAbsent({ idempotencyKey: "f", actionId: "a", argsDigest: "d", state: "in_progress", firstAtMs: T, actor: human, replays: [], leaseOwner: "A" });
    expect(await store.renewLease("f", "B")).toBe(false);
    expect(await store.complete("f", { status: "applied", detail: "B" }, "B")).toBe(false);
    expect(await store.complete("f", { status: "applied", detail: "A" }, "A")).toBe(true);
    expect(await store.complete("f", { status: "applied", detail: "again" })).toBe(false); // done is final
    expect((await store.get("f"))?.outcome?.detail).toBe("A");
  });
});
