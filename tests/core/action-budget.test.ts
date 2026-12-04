// P0 regression: Section 20 "Budget: per hour: maximum executed actions". Before this guard there was no limit,
// so an L3 platform could execute allowlisted actions without bound. The limit lives in config/platform.json
// (safety.maxExecutedActionsPerHour); the safety chain refuses (and escalates) any further non-escalation action
// once the last hour's executed actions reach it, and fails closed when the count or the limit is unusable.

import { describe, expect, it } from "vitest";
import {
  DEFAULT_GUARDS,
  actionDigest,
  analyzeIncident,
  runSafetyChain,
  safetyPolicyFrom,
  type PlatformConfig,
  type ProposedAction,
  type SafetyContext,
} from "@ops/core";
import { config, scenario } from "../helpers";

const NOW = Date.parse("2026-12-03T02:05:00+06:00");
const LIMIT = (config.safety as Record<string, unknown>).maxExecutedActionsPerHour as number;

/** An L3-runnable action: idempotent, reversible, allowlisted, one route, no config change undone. */
const breaker: ProposedAction = {
  id: "ACT-1-1",
  level: "circuit_break",
  ladderIndex: 2,
  title: "Circuit-break calls to ledger-service",
  description: "",
  target: { kind: "DestinationRule", name: "ledger-service", field: "outlierDetection" },
  args: { upstream: "ledger-service", mode: "fail_fast" },
  idempotency: "idempotent",
  reversible: true,
  reversibility: "remove the temporary breaker",
  blastRadius: { scope: "single_route", objects: ["DestinationRule/ledger-service"], services: ["payments-api"], description: "one upstream route" },
  channel: "mesh_runtime",
  allowlisted: true,
  rationale: "",
};
const escalation: ProposedAction = { ...breaker, id: "ACT-1-9", level: "escalate", target: undefined, channel: "none", blastRadius: { scope: "none", objects: [], services: [], description: "no system change" } };

function gate(p: Partial<SafetyContext> & { cfg?: PlatformConfig } = {}) {
  const { cfg, ...rest } = p;
  return runSafetyChain({
    action: breaker,
    argsDigest: actionDigest(breaker),
    autonomy: "L3",
    killSwitch: false,
    gitops: null,
    nowMs: NOW,
    policy: safetyPolicyFrom(cfg ?? config),
    ...rest,
  } as SafetyContext);
}
const withSafety = (extra: Record<string, unknown>): PlatformConfig => ({ ...config, safety: { ...config.safety, ...extra } }) as PlatformConfig;

describe("per-hour executed-action budget (P0)", () => {
  it("the limit is in config/platform.json (safety.maxExecutedActionsPerHour) and reaches the safety policy", () => {
    expect(Number.isInteger(LIMIT) && LIMIT > 0).toBe(true);
    expect((safetyPolicyFrom(config) as unknown as Record<string, unknown>).maxExecutedActionsPerHour).toBe(LIMIT);
    expect((safetyPolicyFrom(withSafety({ maxExecutedActionsPerHour: 2 })) as unknown as Record<string, unknown>).maxExecutedActionsPerHour).toBe(2);
  });

  it("the budget is a guard of the default chain", () => {
    expect(DEFAULT_GUARDS.map((g) => g.id)).toContain("action_budget");
  });

  it("under the limit: an L3 allowlisted action still runs autonomously", () => {
    const d = gate({ executedActionsLastHour: LIMIT - 1 });
    expect(d).toMatchObject({ outcome: "execute", mode: "autonomous" });
    expect(d.trace.find((t) => t.guardId === "action_budget")).toMatchObject({ outcome: "pass", facts: { used: LIMIT - 1, limit: LIMIT } });
  });

  it("at the limit: the next action is refused by the budget and the incident escalates", () => {
    const d = gate({ executedActionsLastHour: LIMIT });
    expect(d.outcome).toBe("refused");
    expect(d.blockedBy).toBe("action_budget");
    expect(d.escalate).toBe(true);
  });

  it("a configured limit is honoured (2/h: the third action is refused)", () => {
    expect(gate({ cfg: withSafety({ maxExecutedActionsPerHour: 2 }), executedActionsLastHour: 1 }).outcome).toBe("execute");
    expect(gate({ cfg: withSafety({ maxExecutedActionsPerHour: 2 }), executedActionsLastHour: 2 }).blockedBy).toBe("action_budget");
  });

  it("a human approval does not lift the budget", () => {
    const approval = { actionId: breaker.id, argsDigest: actionDigest(breaker), approvedBy: "sre-demo", role: "platform-engineer", approverKind: "human" as const, atMs: NOW };
    const d = gate({ autonomy: "L2", approval, executedActionsLastHour: LIMIT });
    expect(d.outcome).toBe("refused");
    expect(d.blockedBy).toBe("action_budget");
  });

  it("fails closed: the count of executed actions is unknown", () => {
    expect(gate({ executedActionsLastHour: undefined }).blockedBy).toBe("action_budget");
    expect(gate({ executedActionsLastHour: Number.NaN }).blockedBy).toBe("action_budget");
  });

  it("fails closed: the configured limit is not a usable number", () => {
    for (const bad of [-1, 1.5, "5", null]) {
      expect(gate({ cfg: withSafety({ maxExecutedActionsPerHour: bad }), executedActionsLastHour: 0 }).blockedBy).toBe("action_budget");
    }
  });

  it("escalation is never limited", () => {
    expect(gate({ action: escalation, argsDigest: actionDigest(escalation), executedActionsLastHour: LIMIT + 50 }).outcome).toBe("execute");
  });

  it("the incident pipeline passes the hour's count to the gate (every change refused at the limit, none under it)", () => {
    const s = scenario("A");
    const run = (executedActionsLastHour: number) => {
      const got = analyzeIncident({
        incidentId: "INC-A", planId: "PLAN-A", windowStartMs: s.windowStartMs, windowEndMs: s.windowEndMs, evaluationMs: s.evaluationMs,
        requests: s.requests, metrics: s.metrics, logs: s.logs, spans: s.spans, revisions: s.revisions, context: s.context, config,
        gate: { autonomy: "L3", killSwitch: false, executedActionsLastHour } as never,
      }, { now: () => NOW });
      return got.plan!.actions.filter((a) => a.level !== "escalate").map((a) => got.gates.find((g) => g.actionId === a.id)!.decision);
    };
    const atLimit = run(LIMIT);
    expect(atLimit.length).toBeGreaterThan(0);
    expect(atLimit.every((d) => d.outcome === "refused" && d.blockedBy === "action_budget")).toBe(true);
    expect(run(LIMIT - 1).some((d) => d.blockedBy === "action_budget")).toBe(false);
  });
});
