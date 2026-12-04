// R1 / R8 unit tests: the honest indicator, the exclusions and their counterfactuals, the burn ladder and
// the budget, on scenarios A-D. Expected values are derived from each fixture's own rows (so any seed must
// pass); the statement's printed numbers, errata-corrected (Section 17), are asserted for the shipped seed.

import { describe, expect, it } from "vitest";
import {
  EXCLUSION_RULES,
  assignSeverity,
  UnknownExclusionRuleError,
  evaluateSlo,
  resolveRules,
  sliFromMetrics,
  sloPolicyFor,
  validateSloPatch,
  applySloPatch,
  type RequestObservation,
  type SloPolicy,
} from "@ops/core";
import { MIN, SHIPPED_SEED, config, scenario } from "../helpers";

const policy = sloPolicyFor(config, "payments-api");

function evaluate(id: string, p: SloPolicy = policy) {
  const s = scenario(id);
  return {
    s,
    ev: evaluateSlo({ rows: s.requests, services: config.services, policy: p, ladder: config.burnLadder, nowMs: s.evaluationMs, dataStartMs: s.windowStartMs }),
    mp: sliFromMetrics(s.metrics, p.exclusions),
  };
}

const removedBy = (ev: ReturnType<typeof evaluateSlo>, rule: string) => ev.exclusions.find((x) => x.ruleId === rule)!;

describe("configuration (nothing hard-coded)", () => {
  it("objective, window, exclusions and ladder come from config/platform.json", () => {
    expect(policy.objective).toBe(0.999);
    expect(policy.windowDays).toBe(30);
    expect(policy.exclusions).toEqual(["off_edge_path", "canary", "rate_limited", "retry_attempt"]);
    expect(config.burnLadder.map((t) => [t.tier, t.longWindowMin, t.shortWindowMin, t.threshold])).toEqual([
      [1, 60, 5, 14.4],
      [2, 360, 30, 6],
      [3, 1440, 120, 3],
      [4, 4320, 360, 1],
    ]);
  });

  it("errata #11: tiers 1-2 page, tiers 3-4 (3× over 1 d / 2 h, 1× over 3 d / 6 h) open a ticket", () => {
    expect(config.burnLadder.map((t) => [t.tier, t.action])).toEqual([
      [1, "page"],
      [2, "page"],
      [3, "ticket"],
      [4, "ticket"],
    ]);
  });

  it("validates an SLO patch field by field and rejects unknown exclusion rules", () => {
    expect(validateSloPatch({ objective: 0.99 })).toEqual([]);
    expect(validateSloPatch({ objective: 1 }).map((p) => p.field)).toEqual(["objective"]);
    expect(validateSloPatch({ windowDays: 2.5 }).map((p) => p.field)).toEqual(["windowDays"]);
    expect(validateSloPatch({ exclusions: ["canary", "magic"] })[0].problem).toMatch(/unknown rule id\(s\): magic/);
    expect(validateSloPatch({ exclusions: ["canary", "canary"] })[0].problem).toMatch(/duplicates/);
    expect(validateSloPatch({ burnLadder: [{ tier: 1, longWindowMin: 5, shortWindowMin: 60, threshold: 14.4, action: "page" }] })[0].field).toBe("burnLadder[0]");
    expect(applySloPatch(policy, { objective: 0.99 })).toEqual({ ...policy, objective: 0.99 });
  });

  it("an unknown rule in configuration fails loudly instead of being ignored", () => {
    expect(() => resolveRules(["canary", "not_a_rule"])).toThrow(UnknownExclusionRuleError);
  });
});

describe("scenario A: connection pool collapsed (R1)", () => {
  const { s, ev, mp } = evaluate("A");
  const failed = s.requests.filter((r) => r.outcome === "error").length;

  it("raw and user-visible both 4,260 / 30,000 = 14.2% (no exclusion applies)", () => {
    expect(ev.raw).toMatchObject({ total: s.requests.length, bad: failed });
    expect(ev.measured.bad).toBe(failed);
    expect(ev.exclusions.every((x) => x.removed === 0)).toBe(true);
    if (SHIPPED_SEED) {
      expect(ev.raw.total).toBe(30_000);
      expect(ev.raw.bad).toBe(4_260); // errata #11: use 4,260
      expect(ev.measured.errorRate).toBeCloseTo(0.142, 6);
    }
  });

  it("burn 142× clears tier 1 on both windows and pages (sustained reading, Appendix C)", () => {
    const t1 = ev.tiers[0];
    expect(t1.long.burn).toBeCloseTo(ev.measured.errorRate / 0.001, 6);
    expect(t1.fires).toBe(true);
    expect(ev.decision).toBe("page");
    expect(ev.firing?.tier).toBe(1);
    expect(t1.explanation).toMatch(/1h burn .*5m burn .*14\.4×/);
    if (SHIPPED_SEED) expect(t1.short.burn).toBeCloseTo(142, 6);
  });

  it("shows a single-window rate beside the two-window decision", () => {
    expect(ev.singleWindow.minutes).toBe(5);
    expect(ev.singleWindow.threshold).toBe(14.4);
    expect(ev.singleWindow.burn).toBeCloseTo(ev.tiers[0].short.burn, 9);
  });

  it("budget: 4,260 of 259,200 allowed failures = 1.64% in five minutes (Appendix C)", () => {
    expect(ev.budget.requestRatePerSec).toBeCloseTo(s.requests.length / 300, 9);
    expect(ev.budget.consumedFailures).toBe(failed);
    if (SHIPPED_SEED) {
      expect(ev.budget.allowedFailures).toBeCloseTo(259_200, 3);
      expect(ev.budget.consumedFraction).toBeCloseTo(0.0164, 4);
    }
  });

  it("the metric path reproduces the same indicator (Appendix A.3/A.4)", () => {
    expect(mp.available).toBe(true);
    expect(mp.counts.total).toBe(ev.measured.total);
    expect(mp.counts.bad).toBe(ev.measured.bad);
  });

  it("errata #5: with a clean prior 55 min the 1h burn is 11.8× (< 14.4×) and tier 1 does not fire", () => {
    const clean = evaluate("A", { ...policy, historyAssumption: "clean_prior" }).ev;
    const t1 = clean.tiers[0];
    expect(t1.long.coverage).toBeCloseTo(5 / 60, 9);
    expect(t1.long.burn).toBeCloseTo(ev.measured.errorRate / 0.001 / 12, 6);
    if (SHIPPED_SEED) expect(t1.long.burn).toBeCloseTo(11.83, 2);
    expect(t1.short.burn).toBeGreaterThan(14.4);
    expect(t1.fires).toBe(false);
    expect(clean.assumptionNote).toMatch(/healthy/);
  });

  it("changing the objective to 99% recomputes burn and tiers from the same rows (no re-ingest)", () => {
    const loose = evaluate("A", { ...policy, objective: 0.99 }).ev;
    expect(loose.measured).toEqual(ev.measured);
    expect(loose.tiers[0].short.burn).toBeCloseTo(ev.tiers[0].short.burn / 10, 6);
    expect(loose.tiers[0].fires).toBe(false); // 14.2× < 14.4×
    expect(loose.tiers[1].fires).toBe(true); // 14.2× ≥ 6×
    expect(loose.firing?.tier).toBe(2);
    expect(loose.budget.allowedFailures).toBeCloseTo(ev.budget.allowedFailures * 10, 3);
  });
});

describe("scenario B: canary is failing (errata #1: 0.07%, 0.7×)", () => {
  const { s, ev, mp } = evaluate("B");
  const canary = s.requests.filter((r) => r.isCanary);
  const stable = s.requests.filter((r) => !r.isCanary);
  const stableBad = stable.filter((r) => r.outcome === "error").length;

  it("removes every canary request, counted and explained", () => {
    const x = removedBy(ev, "canary");
    expect(x.removed).toBe(canary.length);
    expect(x.reason).toBe("rollout = canary");
    expect(x.samples.length).toBeGreaterThan(0);
    for (const id of x.samples) expect(s.requests.find((r) => r.id === id)?.isCanary).toBe(true);
  });

  it("user-visible indicator is the stable traffic only and stays under the page threshold", () => {
    expect(ev.measured).toMatchObject({ total: stable.length, bad: stableBad });
    expect(ev.decision).toBe("none");
    expect(ev.tiers.every((t) => !t.fires)).toBe(true);
    if (SHIPPED_SEED) {
      expect(canary.length).toBe(4_242);
      expect(canary.every((r) => r.outcome === "error")).toBe(true);
      expect(ev.measured.total).toBe(25_758);
      expect(ev.measured.bad).toBe(18);
      expect(ev.measured.errorRate).toBeCloseTo(0.0007, 4);
      expect(ev.tiers[0].short.burn).toBeCloseTo(0.7, 1);
    }
  });

  it("shows the counterfactual: without the canary rule the platform would page at 14.2%", () => {
    const x = removedBy(ev, "canary");
    expect(x.errorRateWithout).toBeCloseTo(ev.raw.errorRate, 9);
    expect(x.burnWithout).toBeGreaterThan(14.4);
    if (SHIPPED_SEED) expect(x.errorRateWithout).toBeCloseTo(0.142, 6);
  });

  it("the metric path applies the same rule by label and agrees", () => {
    expect(mp.counts.total).toBe(ev.measured.total);
    expect(mp.counts.bad).toBe(ev.measured.bad);
    expect(mp.removed.canary).toBe(canary.length);
  });
});

describe("scenario C: mesh is shedding", () => {
  const { s, ev, mp } = evaluate("C");
  const shed = s.requests.filter((r) => r.meshRejected);

  it("the rate-limited requests are excluded by the stated rule and counted separately", () => {
    const x = removedBy(ev, "rate_limited");
    expect(x.removed).toBe(shed.length);
    expect(x.label).toMatch(/rate limiter/);
    expect(x.reason).toMatch(/mesh_rejected = true/);
    expect(ev.measured.total).toBe(s.requests.length - shed.length);
    if (SHIPPED_SEED) {
      expect(shed.length).toBe(9_000);
      expect(ev.measured.bad).toBe(10);
      expect(ev.measured.total).toBe(21_000);
    }
  });

  it("user-visible error rate is shown separately from the raw 30% and does not page", () => {
    expect(ev.raw.errorRate).toBeGreaterThan(0.29);
    expect(ev.measured.errorRate).toBeLessThan(0.001);
    expect(ev.decision).toBe("none");
  });

  it("the metric path separates 429 shedding from application 503s", () => {
    expect(mp.removed.rate_limited).toBe(shed.length);
    expect(mp.counts.bad).toBe(ev.measured.bad);
  });
});

describe("scenario D: retries amplified it (errata #4)", () => {
  const { s, ev, mp } = evaluate("D");
  const firstAttempts = s.requests.filter((r) => r.attemptNumber === 1);
  const retries = s.requests.filter((r) => r.attemptNumber > 1);
  const failedAttempts = s.requests.filter((r) => r.outcome === "error").length;

  it("collapses retries: one user request counts once, with its final outcome", () => {
    expect(removedBy(ev, "retry_attempt").removed).toBe(retries.length);
    expect(ev.measured.total).toBe(firstAttempts.length);
    if (SHIPPED_SEED) {
      expect(ev.measured.bad).toBe(1_200);
      expect(ev.measured.errorRate).toBeCloseTo(0.04, 9);
    }
  });

  it("internal attempt error rate is 3,600 / 32,400 = 11.1%, not 12%", () => {
    expect(ev.raw.total).toBe(s.requests.length);
    expect(ev.raw.bad).toBe(failedAttempts);
    if (SHIPPED_SEED) {
      expect(ev.raw.bad).toBe(3_600);
      expect(ev.raw.total).toBe(32_400);
      expect(ev.raw.errorRate).toBeCloseTo(0.1111, 4);
    }
  });

  it("3 attempts per failed request; load amplification total ÷ (total − retry) ≈ 1.08× from the counters", () => {
    expect(failedAttempts / ev.measured.bad).toBeCloseTo(3, 9);
    const total = s.metrics.find((m) => m.name === "upstream_rq_total")!.value;
    const retry = s.metrics.find((m) => m.name === "upstream_rq_retry")!.value;
    expect(total).toBe(s.requests.length);
    expect(retry).toBe(retries.length);
    expect(total / (total - retry)).toBeCloseTo(1.08, 2);
  });

  it("the budget is charged on the user-visible rate, not the internal one", () => {
    expect(ev.budget.consumedFailures).toBe(ev.measured.bad);
    expect(ev.tiers[0].short.burn).toBeCloseTo(ev.measured.errorRate / 0.001, 6);
    expect(mp.counts.bad).toBe(ev.measured.bad);
  });
});

describe("burn ladder: both windows must burn together", () => {
  // One request per second for an hour; errors only where we put them. Sustained-history reading.
  const nowMs = Date.parse("2026-12-03T03:00:00+06:00");
  const startMs = nowMs - 60 * MIN;
  function rows(errorAt: (secondsBeforeNow: number) => boolean): RequestObservation[] {
    return Array.from({ length: 3600 }, (_, i) => {
      const ts = startMs + i * 1000;
      return {
        id: `R-${i}`,
        tsMs: ts,
        route: "/v1/payments/charge",
        service: "payments-api",
        outcome: errorAt((nowMs - ts) / 1000) ? "error" : "success",
        attemptNumber: 1,
        isCanary: false,
        meshRejected: false,
        latencyMs: 50,
      } as RequestObservation;
    });
  }
  const run = (r: RequestObservation[]) =>
    evaluateSlo({ rows: r, services: config.services, policy, ladder: config.burnLadder, nowMs, dataStartMs: startMs });

  it("a 5-minute spike alone does not page tier 1 (short burns, long does not)", () => {
    // 15% errors in the last 5 minutes only → 5m burn 150×, 1h burn 12.5×.
    const ev = run(rows((s) => s <= 300 && s % 20 < 3));
    const t1 = ev.tiers[0];
    expect(t1.short.burn).toBeGreaterThan(14.4);
    expect(t1.long.burn).toBeLessThan(14.4);
    expect(t1.fires).toBe(false);
    expect(t1.explanation).toMatch(/not both over threshold/);
    expect(ev.singleWindow.wouldFire).toBe(true); // what a single-window rule would have done
  });

  it("an old burn that has stopped does not page (long burns, short is clean)", () => {
    const ev = run(rows((s) => s > 600 && s % 10 === 0)); // 10% errors, ended 10 min ago
    expect(ev.tiers[0].long.burn).toBeGreaterThan(14.4);
    expect(ev.tiers[0].short.burn).toBe(0);
    expect(ev.tiers[0].fires).toBe(false);
  });

  it("a sustained 2% burn (20×) fires tier 1 and every lower tier", () => {
    const ev = run(rows((s) => s % 50 === 0));
    expect(ev.tiers.map((t) => t.fires)).toEqual([true, true, true, true]);
    expect(ev.firing?.tier).toBe(1);
    expect(ev.decision).toBe("page");
  });

  it("a sustained 0.8% burn (8×) skips tier 1 and pages on tier 2", () => {
    const ev = run(rows((s) => s % 125 === 0));
    expect(ev.tiers[0].fires).toBe(false);
    expect(ev.tiers[1].fires).toBe(true);
    expect(ev.firing?.tier).toBe(2);
  });

  it("errata #11: a sustained 0.4% burn (4×) fires only the slow tiers → a ticket, not a page", () => {
    const ev = run(rows((s) => s % 250 === 0));
    expect(ev.tiers.map((t) => t.fires)).toEqual([false, false, true, true]);
    expect(ev.firing?.tier).toBe(3);
    expect(ev.decision).toBe("ticket");
    expect(ev.firing?.explanation).toMatch(/TICKET/);
  });

  it("a page tier wins over the ticket tiers when both fire (decision follows the fastest firing tier)", () => {
    const ev = run(rows((s) => s % 50 === 0));
    expect(ev.tiers.filter((t) => t.fires).map((t) => t.action)).toEqual(["page", "page", "ticket", "ticket"]);
    expect(ev.decision).toBe("page");
  });

  it("severity: a ticket-only burn is recorded but never SEV-1 (only a page tier pages)", () => {
    const ticket = run(rows((s) => s % 250 === 0));
    const page = run(rows((s) => s % 50 === 0));
    const blast = (ev: typeof ticket) =>
      ({ userVisible: ev.measured, internal: ev.measured, subset: null, pods: [] }) as unknown as Parameters<typeof assignSeverity>[0]["blast"];
    expect(assignSeverity({ slo: page, blast: blast(page) }).severity).toBe("SEV-1");
    const t = assignSeverity({ slo: ticket, blast: blast(ticket) });
    expect(t.severity).not.toBe("SEV-1");
    expect(t.severity).toBe("SEV-3");
  });

  it("a healthy service fires nothing", () => {
    const ev = run(rows(() => false));
    expect(ev.decision).toBe("none");
    expect(ev.budget.remainingFraction).toBe(1);
  });
});

describe("exclusions explain themselves (Strategy + Specification)", () => {
  it("every rule has an id, a label and a human reason", () => {
    for (const [id, rule] of Object.entries(EXCLUSION_RULES)) {
      expect(rule.id).toBe(id);
      expect(rule.label.length).toBeGreaterThan(5);
      expect(rule.reason.length).toBeGreaterThan(5);
    }
  });

  it("each report names the rule, its count, sample ids and the indicator without it", () => {
    const { ev } = evaluate("B");
    for (const x of ev.exclusions) {
      expect(x).toMatchObject({ ruleId: expect.any(String), label: expect.any(String), reason: expect.any(String), removed: expect.any(Number) });
      expect(x.samples.length).toBe(Math.min(5, x.removed));
      // the counterfactual equals a real re-evaluation with that one rule switched off
      const without = evaluate("B", { ...policy, exclusions: policy.exclusions.filter((r) => r !== x.ruleId) }).ev;
      expect(x.errorRateWithout).toBeCloseTo(without.measured.errorRate, 12);
    }
  });

  it("an unknown service is never silently counted as edge traffic (Section 8)", () => {
    const s = scenario("A");
    const rows = [...s.requests.slice(0, 100), { ...s.requests[0], id: "REQ-X", service: "fx-rates-servce", outcome: "error" as const }];
    const ev = evaluateSlo({ rows, services: config.services, policy, ladder: config.burnLadder, nowMs: s.evaluationMs, dataStartMs: s.windowStartMs });
    const off = removedBy(ev, "off_edge_path");
    expect(off.removed).toBe(1);
    expect(off.samples).toEqual(["REQ-X"]);
  });

  it("an off-edge service (fx-rates-cache) is excluded even though its name is near-identical", () => {
    const s = scenario("A");
    const rows = s.requests.slice(0, 50).map((r) => ({ ...r, service: "fx-rates-cache" }));
    const ev = evaluateSlo({ rows, services: config.services, policy, ladder: config.burnLadder, nowMs: s.evaluationMs, dataStartMs: s.windowStartMs });
    expect(removedBy(ev, "off_edge_path").removed).toBe(50);
    expect(ev.measured.noData).toBe(true);
  });
});
