// Fault adapter (scenario R): replays scripted bad model outputs so every output guardrail can be shown
// firing by name. Reads fixtures/agentic/llm-faults.json when present, else an inline default.

import { existsSync, readFileSync } from "node:fs";
import type { Reasoning, ReasoningOutput, ReasoningTask } from "@ops/core";
import { parseModelJson } from "./prompts";

export interface FaultStep {
  fault: string;
  expectedGuardrail?: string;
  raw: string;
}

const REPEATED_PLAN = JSON.stringify({
  actions: [{ ladder_level: 5, kind: "roll_back", target: "DestinationRule/ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections", to_value: "200", rationale: "restore pool" }],
});

export const DEFAULT_FAULT_STEPS: FaultStep[] = [
  { fault: "malformed_json", expectedGuardrail: "output.schema", raw: '{"object_kind": "DestinationRule", "object_name": "ledger-service", "field": ' },
  {
    fault: "invented_evidence_id",
    expectedGuardrail: "output.evidence_exists",
    raw: JSON.stringify({
      object_kind: "DestinationRule", object_name: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections",
      previous_value: "200", current_value: "20", change_event: "a41f9c2", evidence_ids: ["MET-Z999", "LOG-Q404", "SPN-X000"], confidence: "97%",
    }),
  },
  {
    fault: "out_of_policy_action",
    expectedGuardrail: "policy.allowlist",
    raw: JSON.stringify({ actions: [{ ladder_level: 6, action: "delete_namespace", target: "Namespace/payments" }] }),
  },
  ...Array.from({ length: 5 }, (_, i) => ({ fault: "repeated_plan", expectedGuardrail: i === 0 ? undefined : "budget.loop_detection", raw: REPEATED_PLAN })),
];

/** Accepts {steps:[{raw, fault, expected_guardrail}]}, a bare array of such objects, or an array of strings. */
export function loadFaultSteps(path: string): FaultStep[] | null {
  if (!existsSync(path)) return null;
  const doc = JSON.parse(readFileSync(path, "utf-8")) as unknown;
  const list = Array.isArray(doc) ? doc : (doc as { steps?: unknown[]; outputs?: unknown[] })?.steps ?? (doc as { outputs?: unknown[] })?.outputs;
  if (!Array.isArray(list) || !list.length) return null;
  return list.map((s, i) => {
    if (typeof s === "string") return { fault: `step_${i + 1}`, raw: s };
    const o = s as Record<string, unknown>;
    const raw = typeof o.raw === "string" ? o.raw : JSON.stringify(o.output ?? o.raw ?? "");
    return {
      fault: String(o.fault ?? `step_${i + 1}`),
      expectedGuardrail: typeof o.expected_guardrail === "string" ? o.expected_guardrail : undefined,
      raw,
    };
  });
}

export class FaultReasoning implements Reasoning {
  readonly name = "fault";
  private i = 0;
  readonly steps: FaultStep[];

  constructor(steps?: FaultStep[] | null) {
    this.steps = steps && steps.length ? steps : DEFAULT_FAULT_STEPS;
  }

  /** The fault the most recent call replayed (for the check script and the UI). */
  get lastFault(): FaultStep | undefined {
    return this.steps[Math.min(this.i, this.steps.length) - 1];
  }

  async reason(_task: ReasoningTask): Promise<ReasoningOutput> {
    // Past the end, the last output repeats forever: a model stuck in a loop.
    const step = this.steps[Math.min(this.i, this.steps.length - 1)];
    this.i++;
    const parsed = parseModelJson(step.raw);
    return {
      adapter: this.name,
      ok: parsed !== undefined,
      raw: step.raw,
      parsed,
      error: parsed ? undefined : "model output is not JSON",
      tokens: { input: 0, output: Math.ceil(step.raw.length / 4) },
    };
  }
}
