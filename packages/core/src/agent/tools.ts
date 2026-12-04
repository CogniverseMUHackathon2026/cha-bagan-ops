// Tool contracts: allowlist, argument schemas and least privilege per autonomy level.
// No shell, no raw cluster write. Every write tool needs dry_run + idempotency_key.

import type { Schema } from "./schema";
import { validate } from "./schema";
import { AUTONOMY_ORDER, type AutonomyLevel, type GuardDecision } from "./types";

export interface ToolContract {
  name: string;
  description: string;
  effect: "read" | "propose" | "write";
  /** Lowest autonomy level allowed to call it. */
  minLevel: AutonomyLevel;
  args: Schema;
}

const optStr: Schema = { type: "string", minLength: 1, maxLength: 200 };
const key: Schema = { type: "string", minLength: 8, maxLength: 120, pattern: /^[A-Za-z0-9._:-]+$/ };

export const TOOL_CONTRACTS: Record<string, ToolContract> = {
  query_metrics: {
    name: "query_metrics",
    description: "Read metric series for the incident window (optionally by name / label match).",
    effect: "read",
    minLevel: "L0",
    args: {
      type: "object",
      additionalProperties: false,
      properties: { name: optStr, labels: { type: "object", properties: {}, additionalProperties: true } },
    },
  },
  query_logs: {
    name: "query_logs",
    description: "Read log lines (optionally by service, trace id or substring).",
    effect: "read",
    minLevel: "L0",
    args: {
      type: "object",
      additionalProperties: false,
      properties: { service: optStr, trace_id: { type: "string", pattern: /^[0-9a-f]{8,64}$/ }, contains: optStr },
    },
  },
  get_trace: {
    name: "get_trace",
    description: "Read every span of one trace.",
    effect: "read",
    minLevel: "L0",
    args: {
      type: "object",
      additionalProperties: false,
      required: ["trace_id"],
      properties: { trace_id: { type: "string", pattern: /^[0-9a-f]{8,64}$/ } },
    },
  },
  list_changes: {
    name: "list_changes",
    description: "List change events (Git, GitOps, Kubernetes audit, feature flags) for candidate objects.",
    effect: "read",
    minLevel: "L0",
    args: {
      type: "object",
      additionalProperties: false,
      properties: { object_kind: optStr, object_name: optStr, since_ms: { type: "number", min: 0 } },
    },
  },
  propose_attribution: {
    name: "propose_attribution",
    description: "Record an attribution proposal (or a decline) for a human to confirm or correct.",
    effect: "propose",
    minLevel: "L1",
    args: {
      type: "object",
      additionalProperties: false,
      required: ["incident_id", "proposal", "idempotency_key"],
      properties: {
        incident_id: optStr,
        proposal: { type: "object", properties: {}, additionalProperties: true },
        idempotency_key: key,
      },
    },
  },
  propose_plan: {
    name: "propose_plan",
    description: "Record a recovery-ladder plan proposal for the safety gate and a human.",
    effect: "propose",
    minLevel: "L1",
    args: {
      type: "object",
      additionalProperties: false,
      required: ["incident_id", "plan", "idempotency_key"],
      properties: {
        incident_id: optStr,
        plan: { type: "object", properties: {}, additionalProperties: true },
        idempotency_key: key,
      },
    },
  },
  open_revert_pr: {
    name: "open_revert_pr",
    description: "Open (or dry-run) a revert pull request for one change event in the config repository.",
    effect: "write",
    minLevel: "L2",
    args: {
      type: "object",
      additionalProperties: false,
      required: ["incident_id", "change_id", "dry_run", "idempotency_key"],
      properties: {
        incident_id: optStr,
        change_id: optStr,
        dry_run: { type: "boolean" },
        idempotency_key: key,
      },
    },
  },
};

/** Checks allowlist, kill switch, autonomy and argument schema before any tool runs. */
export function authorizeTool(
  tool: string,
  args: Record<string, unknown>,
  level: AutonomyLevel,
  killSwitch: boolean,
): GuardDecision {
  const contract = TOOL_CONTRACTS[tool];
  if (!contract) return { guard: "tool.allowlist", verdict: "reject", detail: `"${tool}" is not an allowlisted tool` };
  const effective: AutonomyLevel = killSwitch ? "L0" : level;
  // An autonomy value outside L0-L3 would compare as undefined (every `<` false → allowed): fail closed instead.
  if (!Object.hasOwn(AUTONOMY_ORDER, effective)) {
    return { guard: "tool.privilege", verdict: "reject", detail: `unknown autonomy level "${String(effective)}": ${tool} refused (failing closed)` };
  }
  if (AUTONOMY_ORDER[effective] < AUTONOMY_ORDER[contract.minLevel]) {
    return {
      guard: killSwitch ? "control.kill_switch" : "tool.privilege",
      verdict: "reject",
      detail: `${tool} needs ${contract.minLevel}; agent is at ${effective}${killSwitch ? " (kill switch on)" : ""}`,
    };
  }
  const problems = validate(args, contract.args, "args");
  if (problems.length) return { guard: "tool.args", verdict: "reject", detail: problems.join("; ") };
  if (contract.effect === "write" && args.dry_run === false && AUTONOMY_ORDER[effective] < AUTONOMY_ORDER.L3) {
    return { guard: "tool.privilege", verdict: "reject", detail: `${tool} without dry_run needs L3 and the safety gate; agent is at ${effective}` };
  }
  return { guard: "tool.allowlist", verdict: "pass", detail: `${tool} allowed at ${effective}` };
}
