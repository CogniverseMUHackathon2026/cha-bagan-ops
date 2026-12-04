// Contract test for the Reasoning port: one shared suite, run against every adapter that can run offline
// (rules, fault, resilient-wrapped, factory-selected). Live LLM adapters run only when a real key is in the
// environment of the test process (the test never reads .env, and never prints a key).

import { describe, expect, it } from "vitest";
import type { Reasoning, ReasoningTask } from "@ops/core";
import {
  DeepSeekReasoning,
  FaultReasoning,
  GeminiReasoning,
  ReasoningHttpError,
  ResilientReasoning,
  RulesReasoning,
  createReasoningFromEnv,
  evidenceFromScenario,
  loadFaultSteps,
  parseModelJson,
  usableKey,
} from "@ops/adapters";
import { bundleFor, repo, scenario } from "../helpers";

const A = scenario("A");
const bundle = bundleFor(A, evidenceFromScenario(A));
const KINDS: ReasoningTask["kind"][] = ["attribute", "plan", "classify_failure", "judge_intent", "narrate"];

interface ContractOptions {
  /** The adapter is allowed to return ok:false (fault replays, live models); it must still resolve. */
  mayFail?: boolean;
  /** The adapter returns deterministic output for the same input. */
  deterministic?: boolean;
  /** Live network adapters are slow. */
  timeoutMs?: number;
}

/** The Reasoning port contract (ports.ts): what every adapter must honour, whatever is behind it. */
function reasoningContract(label: string, make: () => Reasoning, opts: ContractOptions = {}) {
  describe(`Reasoning contract: ${label}`, () => {
    it("has a non-empty name", () => {
      expect(make().name).toMatch(/\S/);
    });

    for (const kind of KINDS) {
      it(`reason({ kind: "${kind}" }) resolves to a well-formed ReasoningOutput`, async () => {
        const r = make();
        const task: ReasoningTask = { kind, input: { bundle } };
        const before = JSON.stringify(task);
        const out = await r.reason(task);
        expect(typeof out.adapter).toBe("string");
        expect(out.adapter.length).toBeGreaterThan(0);
        expect(typeof out.ok).toBe("boolean");
        expect(typeof out.raw).toBe("string"); // raw text is always kept for audit
        if (out.parsed !== undefined) {
          expect(out.parsed !== null && typeof out.parsed === "object" && !Array.isArray(out.parsed)).toBe(true);
          expect(parseModelJson(out.raw)).toEqual(out.parsed); // parsed is derived from raw, nothing invented
        }
        if (out.ok) expect(out.parsed).toBeDefined();
        else {
          expect(opts.mayFail, `${label} returned ok:false: ${out.error}`).toBe(true);
          expect(out.error ?? "").not.toBe("");
        }
        if (out.tokens) {
          expect(out.tokens.input).toBeGreaterThanOrEqual(0);
          expect(out.tokens.output).toBeGreaterThanOrEqual(0);
        }
        expect(JSON.stringify(task)).toBe(before); // the evidence is never mutated
      }, opts.timeoutMs);
    }

    it("treats a missing evidence bundle as a decline or a failure, never as a cause", async () => {
      const out = await make().reason({ kind: "attribute", input: {} });
      const p = out.parsed ?? {};
      const claimsCause = typeof p.object_name === "string" && typeof p.field === "string" && p.declined !== true;
      if (!opts.mayFail) expect(claimsCause).toBe(false);
    }, opts.timeoutMs);

    if (opts.deterministic) {
      it("is deterministic for the same input", async () => {
        const a = await make().reason({ kind: "attribute", input: { bundle } });
        const b = await make().reason({ kind: "attribute", input: { bundle } });
        expect(a.raw).toBe(b.raw);
      });
    }
  });
}

const alwaysDown = (name: string): Reasoning => ({
  name,
  async reason() {
    throw new ReasoningHttpError("HTTP 503: overloaded", 503, true);
  },
});

reasoningContract("rules", () => new RulesReasoning(), { deterministic: true });
reasoningContract("fault (fixtures/agentic/llm-faults.json)", () => new FaultReasoning(loadFaultSteps(repo("fixtures/agentic/llm-faults.json"))), { mayFail: true, deterministic: true });
reasoningContract("fault (inline default script)", () => new FaultReasoning(null), { mayFail: true });
reasoningContract("resilient(rules)", () => new ResilientReasoning(new RulesReasoning()), { deterministic: true });
reasoningContract("resilient(model that is down) → degraded rules", () => new ResilientReasoning(alwaysDown("gemini (down)"), { retriesPerCall: 0, timeoutMs: 1000 }), { deterministic: true });
reasoningContract("factory: REASONING_ADAPTER=rules", () => createReasoningFromEnv({ REASONING_ADAPTER: "rules" }).reasoning, { deterministic: true });
reasoningContract("factory: gemini with a placeholder key → rules (degraded)", () => createReasoningFromEnv({ REASONING_ADAPTER: "gemini", GEMINI_API_KEY: "your-gemini-key-here" }).reasoning);
reasoningContract("factory: REASONING_ADAPTER=fault", () => createReasoningFromEnv({ REASONING_ADAPTER: "fault" }, { cwd: repo() }).reasoning, { mayFail: true });

describe("Reasoning adapters: selection and labelling", () => {
  it("a degraded fallback says so in its adapter label", async () => {
    const out = await new ResilientReasoning(alwaysDown("gemini"), { retriesPerCall: 0 }).reason({ kind: "attribute", input: { bundle } });
    expect(out.adapter).toMatch(/^rules \(degraded: gemini unavailable: HTTP 503/);
  });

  it("keys never surface in the adapter name or the selection", () => {
    const key = "AIzaFAKEKEY-0123456789abcdef";
    const sel = createReasoningFromEnv({ REASONING_ADAPTER: "gemini", GEMINI_API_KEY: key });
    expect(JSON.stringify(sel.selection)).not.toContain(key);
    expect(sel.reasoning.name).not.toContain(key);
  });
});

// Live adapters: only with a real key already in this process's environment. Network calls cost money and
// time, so these are opt-in: set RUN_LIVE_LLM=1 as well.
const live = process.env.RUN_LIVE_LLM === "1";
const geminiKey = usableKey(process.env.GEMINI_API_KEY);
const deepseekKey = usableKey(process.env.DEEPSEEK_API_KEY);
if (live && geminiKey) {
  reasoningContract("gemini (live, behind the breaker)", () => new ResilientReasoning(new GeminiReasoning({ apiKey: geminiKey, timeoutMs: 30_000 }), { timeoutMs: 32_000 }), { mayFail: true, timeoutMs: 120_000 });
} else {
  describe("Reasoning contract: gemini (live)", () => {
    it.skip(`skipped: ${live ? "GEMINI_API_KEY not set to a real key" : "set RUN_LIVE_LLM=1 and GEMINI_API_KEY to run"}`, () => {});
  });
}
if (live && deepseekKey) {
  reasoningContract("deepseek (live, behind the breaker)", () => new ResilientReasoning(new DeepSeekReasoning({ apiKey: deepseekKey, timeoutMs: 30_000 }), { timeoutMs: 32_000 }), { mayFail: true, timeoutMs: 120_000 });
} else {
  describe("Reasoning contract: deepseek (live)", () => {
    it.skip(`skipped: ${live ? "DEEPSEEK_API_KEY not set to a real key" : "set RUN_LIVE_LLM=1 and DEEPSEEK_API_KEY to run"}`, () => {});
  });
}
