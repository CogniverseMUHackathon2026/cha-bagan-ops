// R4/R5/R11 unit tests: least-invasive-first plans that never restart the victim, idempotent execution
// with recorded replays, Saga compensation in reverse, verification with a hold period, loop detection.

import { describe, expect, it } from "vitest";
import {
  GIT_SAGA_STEPS,
  InMemoryIdempotencyStore,
  LADDER,
  budgetConsumedFraction,
  executeOnce,
  firstStepIsNotRestart,
  gitRevertSaga,
  nextAttempt,
  proposePlan,
  runSaga,
  verifyRecovery,
  type FailureMechanism,
  type RemediationCommand,
  type RemediationPlan,
  type SagaStep,
} from "@ops/core";
import { MIN, human, revision } from "../helpers";

const NOW = Date.parse("2026-12-03T02:05:00+06:00");

function plan(mechanism: FailureMechanism, withRevision = true): RemediationPlan {
  const r = revision();
  let n = 0;
  return proposePlan({
    incidentId: "INC-004",
    planId: "PLAN-1",
    mechanism,
    failingService: "payments-api",
    constrainedService: "ledger-service",
    attribution: withRevision ? { objectKind: r.objectKind, objectName: r.objectName, field: r.field, previousValue: r.previousValue, currentValue: r.currentValue, changeEvent: r.commitSha, revisionId: r.id } : null,
    revision: withRevision ? r : null,
    route: "/v1/payments/charge",
    pod: "payments-api-1273a-1d2d9",
    canaryRollout: "payments-api",
    newActionId: () => `ACT-${++n}`,
  });
}

const MECHANISMS: FailureMechanism[] = ["pool_overflow", "host_ejection", "deadline", "upstream_error", "rate_limited", "canary", "pod_crash", "retry_storm", "unknown"];

describe("planner: the recovery ladder (R4)", () => {
  it("the ladder is retry → refresh → circuit-break → fall back → roll back → quarantine → escalate", () => {
    expect([...LADDER]).toEqual(["retry_backoff", "refresh", "circuit_break", "fallback", "roll_back", "quarantine", "escalate"]);
  });

  for (const m of MECHANISMS) {
    describe(m, () => {
      const p = plan(m, m !== "unknown");
      it("is ordered least → most invasive and ends with escalation", () => {
        const idx = p.actions.map((a) => a.ladderIndex);
        expect(idx).toEqual([...idx].sort((a, b) => a - b));
        expect(p.actions.at(-1)?.level).toBe("escalate");
        for (const a of p.actions) expect(a.ladderIndex).toBe(LADDER.indexOf(a.level));
      });
      it("never starts by restarting or scaling the service that shows the symptom", () => {
        expect(firstStepIsNotRestart(p, "payments-api")).toBe(true);
        expect(p.actions.some((a) => /restart|scale/i.test(`${a.title} ${a.description}`) && a.blastRadius.services.includes("payments-api"))).toBe(false);
        expect(p.notes[0]).toMatch(/Not proposed: restarting or scaling payments-api/);
      });
      it("every action carries an idempotency class, a reversibility assessment and a blast radius", () => {
        for (const a of p.actions) {
          expect(["idempotent", "non_idempotent", "irreversible"]).toContain(a.idempotency);
          expect(a.reversibility.length).toBeGreaterThan(3);
          expect(a.blastRadius.description.length).toBeGreaterThan(3);
        }
      });
    });
  }

  it("pool overflow: offers the Git revert (not allowlisted) and the live patch, 200 restored", () => {
    const p = plan("pool_overflow");
    const git = p.actions.find((a) => a.channel === "git_pr")!;
    const live = p.actions.find((a) => a.channel === "live_cluster")!;
    expect(git.allowlisted).toBe(false);
    expect(git.args).toMatchObject({ from: "20", to: "200", revert_of: "a41f9c2" });
    expect(live.target).toMatchObject({ kind: "DestinationRule", name: "ledger-service" });
    expect(p.notes.join(" ")).toMatch(/more retries/);
  });

  it("no supported cause: the plan is escalation only", () => {
    expect(plan("unknown", false).actions.map((a) => a.level)).toEqual(["escalate"]);
  });

  it("the plan digest is stable for identical inputs (loop detection relies on it)", () => {
    expect(plan("pool_overflow").digest).toBe(plan("pool_overflow").digest);
    expect(plan("pool_overflow").digest).not.toBe(plan("canary").digest);
  });

  describe("re-plan against the live value (scenario H/M: the revert already landed)", () => {
    const at = (liveValue: string | null | undefined, mechanism: FailureMechanism = "retry_storm") => {
      const r = revision();
      let n = 0;
      return proposePlan({
        incidentId: "INC-008",
        planId: "PLAN-008-2",
        mechanism,
        failingService: "payments-api",
        constrainedService: "ledger-service",
        attribution: { objectKind: r.objectKind, objectName: r.objectName, field: r.field, previousValue: r.previousValue, currentValue: r.currentValue, changeEvent: r.commitSha, revisionId: r.id },
        revision: r,
        liveValue,
        route: "/v1/payments/charge",
        newActionId: () => `ACT-2-${++n}`,
      });
    };

    it("cause already reverted (live = previous value): the same revert is not proposed again", () => {
      const p = at("200");
      expect(p.actions.some((a) => a.level === "roll_back" || a.revertsRevisionId)).toBe(false);
      expect(p.notes.join(" ")).toMatch(/Not proposed: reverting a41f9c2 again; .* already holds 200 on the cluster/);
    });

    it("…it climbs to the next rung: load shedding on the route (circuit-break), then escalation", () => {
      const p = at("200");
      expect(p.actions.map((a) => a.level)).toEqual(["circuit_break", "escalate"]);
      expect(p.actions[0]).toMatchObject({ channel: "mesh_runtime", args: { route: "/v1/payments/charge", retries: 0, shed: true } });
      expect(p.actions[0].args.from).toBeUndefined();
    });

    it("…even when the mechanism was not yet classified as a retry storm, a landed revert means shed load, not revert", () => {
      const p = at("200", "pool_overflow");
      expect(p.actions.map((a) => a.level)).toEqual(["circuit_break", "escalate"]);
    });

    it("the re-plan digest differs from the first plan, so loop detection lets it proceed once", () => {
      expect(at("200").digest).not.toBe(at("20").digest);
      expect(nextAttempt([{ planDigest: at("20").digest, outcome: "failed" }], at("200").digest).decision).toBe("proceed");
    });

    it("cause still live: the revert is proposed with args.from = the live value", () => {
      const git = at("20", "pool_overflow").actions.find((a) => a.channel === "git_pr")!;
      expect(git.args).toMatchObject({ from: "20", to: "200" });
    });

    it("live value drifted from Git: the precondition uses the live value, not the revision's", () => {
      const p = at("27", "pool_overflow");
      for (const a of p.actions.filter((x) => x.level === "roll_back")) expect(a.args.from).toBe("27");
      expect(p.actions.find((a) => a.channel === "git_pr")!.description).toMatch(/back from 27 to 200/);
    });

    it("live value not observed (null/undefined): falls back to the revision's current value", () => {
      expect(at(null, "pool_overflow").actions.find((a) => a.channel === "git_pr")!.args.from).toBe("20");
      expect(at(undefined, "pool_overflow").actions.find((a) => a.channel === "git_pr")!.args.from).toBe("20");
    });
  });

  it("firstStepIsNotRestart catches a plan that starts by restarting the victim", () => {
    const p = plan("pool_overflow");
    const bad = { ...p, actions: [{ ...p.actions[0], title: "Rollout restart payments-api", blastRadius: { ...p.actions[0].blastRadius, services: ["payments-api"] } }, ...p.actions] };
    expect(firstStepIsNotRestart(bad, "payments-api")).toBe(false);
  });
});

// ---------- idempotent execution (Command) ----------

interface World {
  maxConnections: number;
  applied: number;
}
function command(p: Partial<RemediationCommand<World>> = {}): RemediationCommand<World> {
  return {
    actionId: "ACT-003",
    idempotencyKey: "revert-ledger-maxconn",
    argsDigest: "args-1",
    precondition: async (w) => (w.maxConnections === 20 ? { ok: true, value: undefined } : { ok: false, error: `maxConnections is ${w.maxConnections}, expected 20` }),
    execute: async (w) => {
      const before = w.maxConnections;
      w.maxConnections = 200;
      w.applied++;
      return { status: "applied", detail: "20 → 200", before, after: 200 };
    },
    undo: async (w) => {
      w.maxConnections = 20;
      return { status: "applied", detail: "restored 20" };
    },
    ...p,
  };
}
let seq = 0;
const ctx = (nowMs = NOW) => ({ newId: () => `EV-${++seq}`, nowMs, incidentId: "INC-004" });

describe("executeOnce: idempotent, recorded replays (R5)", () => {
  it("same key twice → one effect, two records (action_executed then action_replayed with the original outcome)", async () => {
    const store = new InMemoryIdempotencyStore();
    const world: World = { maxConnections: 20, applied: 0 };
    const first = await executeOnce(store, command(), world, human, ctx());
    const second = await executeOnce(store, command(), world, human, ctx(NOW + 5000));
    expect(world.applied).toBe(1);
    expect(first.ok && first.value.events.map((e) => e.type)).toEqual(["action_executed"]);
    expect(first.ok && first.value.events[0].payload).toMatchObject({ before: 20, after: 200 });
    expect(second.ok && second.value.replayed).toBe(true);
    expect(second.ok && second.value.outcome).toEqual(first.ok && first.value.outcome);
    expect(second.ok && second.value.events[0]).toMatchObject({ type: "action_replayed", payload: { originalAtMs: NOW, originalOutcome: "applied" } });
    expect((await store.get("revert-ledger-maxconn"))?.replays).toHaveLength(1);
  });

  it("a replay is answered with the original outcome even after the world moved on (idempotency before preconditions, Section 12)", async () => {
    const store = new InMemoryIdempotencyStore();
    const world: World = { maxConnections: 20, applied: 0 };
    await executeOnce(store, command(), world, human, ctx());
    world.maxConnections = 200; // precondition would now fail
    const again = await executeOnce(store, command(), world, human, ctx());
    expect(again.ok && again.value.replayed).toBe(true);
    expect(world.applied).toBe(1);
  });

  it("same key with different arguments → IDEMPOTENCY_KEY_REUSED, refusal recorded", async () => {
    const store = new InMemoryIdempotencyStore();
    const world: World = { maxConnections: 20, applied: 0 };
    await executeOnce(store, command(), world, human, ctx());
    const r = await executeOnce(store, command({ argsDigest: "args-2" }), world, human, ctx());
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
      expect(r.error.events.map((e) => e.type)).toEqual(["action_refused"]);
    }
  });

  it("a failed precondition reserves nothing: the same key can run once the precondition holds", async () => {
    const store = new InMemoryIdempotencyStore();
    const world: World = { maxConnections: 200, applied: 0 };
    const refused = await executeOnce(store, command(), world, human, ctx());
    expect(!refused.ok && refused.error.code).toBe("PRECONDITION_FAILED");
    expect(await store.get("revert-ledger-maxconn")).toBeUndefined();
    world.maxConnections = 20;
    const ran = await executeOnce(store, command(), world, human, ctx());
    expect(ran.ok && ran.value.replayed).toBe(false);
    expect(world.applied).toBe(1);
  });

  it("an executor that throws is recorded as failed and is not re-run by a replay", async () => {
    const store = new InMemoryIdempotencyStore();
    let calls = 0;
    const boom = command({ execute: async () => { calls++; throw new Error("cluster API 500"); } });
    const world: World = { maxConnections: 20, applied: 0 };
    const r1 = await executeOnce(store, boom, world, human, ctx());
    const r2 = await executeOnce(store, boom, world, human, ctx());
    expect(r1.ok && r1.value.outcome).toEqual({ status: "failed", detail: "cluster API 500" });
    expect(r1.ok && r1.value.events[0].type).toBe("action_refused");
    expect(r2.ok && r2.value.replayed).toBe(true);
    expect(calls).toBe(1);
  });

  it("undo restores the previous value (Command: execute + undo)", async () => {
    const world: World = { maxConnections: 20, applied: 0 };
    const c = command();
    await c.execute(world);
    await c.undo(world);
    expect(world.maxConnections).toBe(20);
  });
});

// ---------- Saga ----------

function recorder() {
  const log: string[] = [];
  const step = (name: string, ok = true, compensate: boolean | "fails" = true): SagaStep<void> => ({
    name,
    run: async () => (log.push(`run:${name}`), { ok, detail: ok ? "ok" : "failed" }),
    compensate: compensate === false ? undefined : async () => (log.push(`undo:${name}`), { ok: compensate !== "fails", detail: "undo" }),
  });
  return { log, step };
}

describe("runSaga: compensations run in reverse on failure (R11)", () => {
  it("all steps succeed → completed, nothing compensated, no escalation", async () => {
    const { log, step } = recorder();
    const r = await runSaga([step("a"), step("b"), step("c")], undefined, () => NOW);
    expect(r).toMatchObject({ status: "completed", escalate: false });
    expect(log).toEqual(["run:a", "run:b", "run:c"]);
  });

  it("failure at step 4 → its own partial work, then 3, 2, 1 are compensated, in that order; escalates", async () => {
    const { log, step } = recorder();
    const r = await runSaga([step("s1"), step("s2"), step("s3"), step("s4", false), step("s5")], undefined, () => NOW);
    expect(r).toMatchObject({ status: "compensated", failedStep: "s4", escalate: true });
    expect(log).toEqual(["run:s1", "run:s2", "run:s3", "run:s4", "undo:s4", "undo:s3", "undo:s2", "undo:s1"]);
    expect(log).not.toContain("run:s5");
  });

  it("steps without a compensation are skipped; a thrown error counts as failure", async () => {
    const { log, step } = recorder();
    const thrower: SagaStep<void> = { name: "boom", run: async () => { throw new Error("network down"); } };
    const r = await runSaga([step("a"), step("b", true, false), thrower], undefined, () => NOW);
    expect(r.failedStep).toBe("boom");
    expect(r.log.find((l) => l.step === "boom")?.detail).toBe("network down");
    expect(log).toEqual(["run:a", "run:b", "undo:a"]);
  });

  it("a failing compensation is reported as compensation_failed (a human must look)", async () => {
    const { step } = recorder();
    const r = await runSaga([step("a", true, "fails"), step("b", false)], undefined, () => NOW);
    expect(r).toMatchObject({ status: "compensation_failed", escalate: true });
  });

  it("the Git revert saga has the R11 steps, and a failed verify closes the PR and re-applies the previous revision", async () => {
    const calls: string[] = [];
    const ok = (n: string) => async () => (calls.push(n), { ok: true, detail: n });
    const steps = gitRevertSaga({
      safetyCheck: ok("safety"),
      openRevertPr: ok("open_pr"),
      closeRevertPr: ok("close_pr"),
      awaitApprovalAndCi: ok("approval_ci"),
      confirmSync: ok("sync"),
      reapplyPreviousRevision: ok("reapply_previous"),
      verify: async () => (calls.push("verify"), { ok: false, detail: "error rate still 100%" }),
    });
    expect(steps.map((s) => s.name)).toEqual([...GIT_SAGA_STEPS]);
    const r = await runSaga(steps, undefined, () => NOW);
    expect(r.status).toBe("compensated");
    expect(calls).toEqual(["safety", "open_pr", "approval_ci", "sync", "verify", "reapply_previous", "close_pr"]);
  });
});

describe("verification and loop detection (R6/R12)", () => {
  const snaps = (rates: number[]) => rates.map((errorRate, i) => ({ atMs: NOW + i * MIN, errorRate, total: 6000 }));

  it("recovered only after the indicator holds at target for the hold period", () => {
    expect(verifyRecovery({ snapshots: snaps([0.0004, 0.0004, 0.0004, 0.0004, 0.0004, 0.0004]), objective: 0.999, holdMs: 5 * MIN, nowMs: NOW + 5 * MIN, causeRemoved: true }).recovered).toBe(true);
    const short = verifyRecovery({ snapshots: snaps([0.0004]), objective: 0.999, holdMs: 5 * MIN, nowMs: NOW + MIN, causeRemoved: true });
    expect(short).toMatchObject({ recovered: false, next: "keep_watching" });
  });

  it("scenario M: cause removed, symptom persists → not recovered, hold load shedding (no re-revert loop)", () => {
    const v = verifyRecovery({ snapshots: snaps([0.08]), objective: 0.999, holdMs: 5 * MIN, nowMs: NOW, causeRemoved: true });
    expect(v).toMatchObject({ causeRemoved: true, symptomResolved: false, recovered: false, next: "hold_load_shedding" });
  });

  it("cause still in effect and still failing → back to planning", () => {
    expect(verifyRecovery({ snapshots: snaps([0.142]), objective: 0.999, holdMs: 5 * MIN, nowMs: NOW, causeRemoved: false }).next).toBe("back_to_planning");
  });

  it("low traffic proves nothing (minRequests guard)", () => {
    const v = verifyRecovery({ snapshots: [{ atMs: NOW, errorRate: 0, total: 3 }], objective: 0.999, holdMs: 0, nowMs: NOW, causeRemoved: true, minRequests: 100 });
    expect(v.recovered).toBe(false);
  });

  it("scenario H: the same failed plan is never retried; the attempt budget escalates", () => {
    expect(nextAttempt([{ planDigest: "p1", outcome: "failed" }], "p1").decision).toBe("escalate");
    expect(nextAttempt([{ planDigest: "p1", outcome: "failed" }], "p2").decision).toBe("proceed");
    expect(nextAttempt(["a", "b", "c"].map((d) => ({ planDigest: d, outcome: "failed" as const })), "d").decision).toBe("escalate");
  });

  it("budget consumed is failed user requests over allowed failures (4,260 / 259,200 = 1.64%)", () => {
    expect(budgetConsumedFraction(4260, 259_200)).toBeCloseTo(0.0164, 4);
    expect(budgetConsumedFraction(1, 0)).toBe(0);
  });
});
