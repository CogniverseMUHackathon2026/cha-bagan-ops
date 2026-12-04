// Safety gate (Chain of Responsibility, Section 19 / Figure 10) types.

import type { PlatformConfig } from "../config";
import type { ConfigRevision } from "../types";
import type { ProposedAction } from "../remediation/types";

/** Section 20 autonomy levels (shared with the agent module). The kill switch forces L0. */
import type { AutonomyLevel } from "../agent/types";
export type { AutonomyLevel };

export const AUTONOMY_LABEL: Record<AutonomyLevel, string> = {
  L0: "Observe: read telemetry and explain",
  L1: "Suggest: a human confirms each proposal",
  L2: "Act with approval: a named human approves the exact action and arguments",
  L3: "Act within guardrails: idempotent, reversible, allowlisted actions run, then report",
};

export interface GitOpsOwnership {
  controller: string;
  repository: string;
  selfHeal: boolean;
  /** Paths inside the repository the controller manages, e.g. "destinationrules/". */
  managedPaths: string[];
  reconcileIntervalSeconds?: number;
  syncWindow?: { open: boolean; reason?: string; opensAtMs?: number } | null;
}

export interface ChangeRecordRef {
  id: string;
  type: string; // "emergency" | "standard" | ...
  status: string; // "open" | "closed"
  openedBy?: string;
}

export interface ApprovalGrant {
  actionId: string;
  /** Digest of the exact arguments approved: an approval never covers different arguments. */
  argsDigest: string;
  approvedBy: string;
  /** The approver's own role. The approval guard refuses a grant whose role is not the action's required approver role. */
  role: string;
  approverKind: "human" | "agent" | "system";
  atMs: number;
}

export interface SafetyPolicy {
  humanRecencyMinutes: number;
  emergencyPattern: string;
  /** Most objects an action may touch and still run without approval. */
  maxAutoBlastObjects: number;
  approvalTimeoutMinutes: number;
  approverRoleByObjectKind: Record<string, string>;
  defaultApproverRole: string;
  /** Section 20 budget: most actions executed platform-wide in the last hour (config safety.maxExecutedActionsPerHour). */
  maxExecutedActionsPerHour: number;
}

export interface SafetyContext {
  action: ProposedAction;
  argsDigest: string;
  /** The change the action would undo or touch, when there is one. */
  targetRevision?: ConfigRevision;
  changeRecords?: ChangeRecordRef[];
  gitops?: GitOpsOwnership | null;
  autonomy: AutonomyLevel;
  killSwitch: boolean;
  approval?: ApprovalGrant | null;
  approvalRequestedAtMs?: number;
  /** Actions executed platform-wide in the last wall-clock hour. Omitted = unknown, which the budget guard refuses. */
  executedActionsLastHour?: number;
  nowMs: number;
  policy: SafetyPolicy;
}

export type GuardOutcome = "pass" | "hold" | "block";

export interface SafetyVerdict {
  outcome: GuardOutcome;
  reason: string;
  /** Only for block: whether a human must now own the outcome (ESCALATED). */
  escalate?: boolean;
  approverRole?: string;
  facts?: Record<string, string | number | boolean>;
}

export interface GuardTrace extends SafetyVerdict {
  guardId: string;
  guardName: string;
  order: number;
}

export interface Guard {
  id: string;
  name: string;
  /** `prior` is every verdict before this guard, so a later guard (approval) can react to holds. */
  check(ctx: SafetyContext, prior: GuardTrace[]): SafetyVerdict;
}

export interface GateDecision {
  outcome: "execute" | "requires_approval" | "refused";
  /** For execute: whether it runs on the agent's own authority (L3) or a human's approval. */
  mode?: "autonomous" | "approved";
  approverRole?: string;
  escalate: boolean;
  blockedBy?: string;
  heldBy: string[];
  trace: GuardTrace[];
  summary: string;
}

export const DEFAULT_SAFETY_POLICY: Omit<SafetyPolicy, "humanRecencyMinutes" | "emergencyPattern"> = {
  maxAutoBlastObjects: 1,
  approvalTimeoutMinutes: 15,
  approverRoleByObjectKind: {
    DestinationRule: "platform-engineer",
    VirtualService: "platform-engineer",
    EnvoyFilter: "platform-engineer",
    Rollout: "service-owner",
    Deployment: "service-owner",
    FeatureFlag: "service-owner",
  },
  defaultApproverRole: "sre-on-call",
  // Used only when a stored config predates safety.maxExecutedActionsPerHour; config/platform.json sets it.
  maxExecutedActionsPerHour: 10,
};

export function safetyPolicyFrom(config: PlatformConfig, overrides: Partial<SafetyPolicy> = {}): SafetyPolicy {
  return {
    ...DEFAULT_SAFETY_POLICY,
    humanRecencyMinutes: config.safety.humanRecencyMinutes,
    emergencyPattern: config.safety.emergencyPattern,
    // An absent key falls back to the default; a present but unusable value is kept so the budget guard fails closed.
    ...(config.safety.maxExecutedActionsPerHour !== undefined ? { maxExecutedActionsPerHour: config.safety.maxExecutedActionsPerHour } : {}),
    ...overrides,
  };
}
