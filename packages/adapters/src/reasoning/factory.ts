// Picks the reasoning adapter from the environment. Keys are read here and nowhere else, and never logged.
//   REASONING_ADAPTER = gemini | deepseek | rules | fault   (default: gemini if a key exists, else rules)
//   GEMINI_API_KEY, GEMINI_MODEL (default gemini-2.5-flash), DEEPSEEK_API_KEY, DEEPSEEK_MODEL (default deepseek-chat)
//   REASONING_FAULTS_PATH (default fixtures/agentic/llm-faults.json), REASONING_TIMEOUT_MS

import { resolve } from "node:path";
import type { Clock, Reasoning } from "@ops/core";
import { DeepSeekReasoning } from "./deepseek";
import { FaultReasoning, loadFaultSteps } from "./fault";
import { GeminiReasoning } from "./gemini";
import { usableKey } from "./http";
import { ResilientReasoning } from "./resilient";
import { RulesReasoning } from "./rules";

export type ReasoningAdapterKind = "gemini" | "deepseek" | "rules" | "fault";

export interface ReasoningSelection {
  requested: string;
  adapter: ReasoningAdapterKind;
  model?: string;
  /** Whether a usable key was found; the key itself is never returned. */
  keyPresent: boolean;
  /** Set when the requested adapter could not be used and rules stands in. */
  degradedReason?: string;
}

export function describeReasoningEnv(env: Record<string, string | undefined> = process.env): ReasoningSelection {
  const requested = (env.REASONING_ADAPTER ?? "").trim().toLowerCase() || "gemini";
  if (requested === "rules" || requested === "fault") return { requested, adapter: requested, keyPresent: false };
  if (requested === "deepseek") {
    const key = usableKey(env.DEEPSEEK_API_KEY);
    return key
      ? { requested, adapter: "deepseek", model: env.DEEPSEEK_MODEL || "deepseek-chat", keyPresent: true }
      : { requested, adapter: "rules", keyPresent: false, degradedReason: "DEEPSEEK_API_KEY is not set" };
  }
  if (requested !== "gemini") return { requested, adapter: "rules", keyPresent: false, degradedReason: `unknown REASONING_ADAPTER "${requested}"` };
  const key = usableKey(env.GEMINI_API_KEY);
  return key
    ? { requested, adapter: "gemini", model: env.GEMINI_MODEL || "gemini-2.5-flash", keyPresent: true }
    : { requested, adapter: "rules", keyPresent: false, degradedReason: "GEMINI_API_KEY is not set" };
}

export function createReasoningFromEnv(
  env: Record<string, string | undefined> = process.env,
  opts: { clock?: Clock; cwd?: string } = {},
): { reasoning: Reasoning; selection: ReasoningSelection } {
  const selection = describeReasoningEnv(env);
  const timeoutMs = Number(env.REASONING_TIMEOUT_MS) || 20_000;
  switch (selection.adapter) {
    case "fault": {
      const path = env.REASONING_FAULTS_PATH || resolve(opts.cwd ?? process.cwd(), "fixtures/agentic/llm-faults.json");
      return { reasoning: new FaultReasoning(loadFaultSteps(path)), selection };
    }
    case "gemini":
      return {
        reasoning: new ResilientReasoning(new GeminiReasoning({ apiKey: usableKey(env.GEMINI_API_KEY)!, model: selection.model, timeoutMs }), { clock: opts.clock, timeoutMs: timeoutMs + 2_000 }),
        selection,
      };
    case "deepseek":
      return {
        reasoning: new ResilientReasoning(new DeepSeekReasoning({ apiKey: usableKey(env.DEEPSEEK_API_KEY)!, model: selection.model, timeoutMs }), { clock: opts.clock, timeoutMs: timeoutMs + 2_000 }),
        selection,
      };
    default:
      return {
        reasoning: new RulesReasoning(selection.degradedReason ? `rules (degraded: ${selection.degradedReason})` : "rules"),
        selection,
      };
  }
}
