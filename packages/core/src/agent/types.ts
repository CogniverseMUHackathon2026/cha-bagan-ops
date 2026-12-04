// Types for the bounded agent (R15/R16). The agent never writes incident state: it returns
// proposals and a trajectory; state changes only through tool results and human decisions.

export type AutonomyLevel = "L0" | "L1" | "L2" | "L3";

export const AUTONOMY_ORDER: Record<AutonomyLevel, number> = { L0: 0, L1: 1, L2: 2, L3: 3 };

export type GuardVerdict = "pass" | "flag" | "reject" | "stop";

export interface GuardDecision {
  /** Named guardrail, e.g. "input.injection", "output.schema", "output.evidence_exists", "policy.allowlist", "budget.loop_detection". */
  guard: string;
  verdict: GuardVerdict;
  detail: string;
}

export interface InjectionFlag {
  kind: "prompt_injection_suspected";
  sourceKind: "log" | "commit" | "span" | "metric_label" | "pr" | "other";
  sourceId: string;
  field: string;
  pattern: string;
  snippet: string;
}

// ---------- evidence bundle the reasoning adapters receive (all of it untrusted data) ----------

export interface EvidenceMetric {
  id: string;
  name: string;
  labels: Record<string, string>;
  value: number;
}
export interface EvidenceLog {
  id: string;
  service: string;
  level: string;
  message: string;
  traceId?: string;
  tsMs: number;
}
export interface EvidenceSpan {
  id: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string | null;
  service: string;
  spanKind: string;
  statusCode?: number;
  attributes: Record<string, string | number | boolean>;
}
export interface EvidenceChange {
  id: string;
  source: string;
  repository: string;
  path: string;
  objectKind: string;
  objectName: string;
  field: string;
  previousValue: string;
  currentValue: string;
  commitSha: string;
  author: string;
  authorKind: string;
  mergedBy?: string;
  committedAtMs: number;
  mergedAtMs?: number;
  syncedAtMs?: number;
  message: string;
  isEmergency: boolean;
  changeRecordId?: string;
}

export interface AgentEvidenceBundle {
  incidentId: string;
  evaluationMs: number;
  /** Symptom summary computed by rules from the metric path (not by the model). */
  symptom: {
    service: string;
    errorsByFlag: Record<string, number>;
    errorsByStatus: Record<string, number>;
  };
  metrics: EvidenceMetric[];
  logs: EvidenceLog[];
  spans: EvidenceSpan[];
  changes: EvidenceChange[];
  /** Platform facts (pods, GitOps controller, change records) from the cluster/GitOps adapters. */
  facts: Record<string, unknown>;
  services: { id: string; owner: string; edgePath: boolean }[];
  emergencyPattern: string;
  injectionFlags: InjectionFlag[];
}

// ---------- model outputs after validation ----------

export interface AttributionProposal {
  declined?: false;
  object_kind: string;
  object_name: string;
  field: string;
  previous_value: string;
  current_value: string;
  change_event: string;
  mechanism: string;
  evidence_ids: string[];
  ruled_out: string[];
  unknowns: string[];
  intent_reading: string;
  narrative: string;
  related_changes?: { field: string; previous_value: string; current_value: string }[];
}

export interface DeclinedAttribution {
  declined: true;
  missing_evidence: string[];
  narrative?: string;
}

export type AgentAttributionResult = AttributionProposal | DeclinedAttribution;

export const LADDER_KINDS = [
  "retry_backoff",
  "refresh",
  "circuit_break",
  "fallback",
  "roll_back",
  "quarantine",
  "escalate",
] as const;
export type LadderKind = (typeof LADDER_KINDS)[number];

export interface PlanAction {
  ladder_level: number;
  kind: LadderKind;
  target: string;
  field?: string;
  to_value?: string;
  rationale: string;
}

export interface PlanProposal {
  actions: PlanAction[];
  summary?: string;
}

// ---------- trajectory ----------

export type AgentStage = "observe" | "plan" | "act" | "reflect" | "control";

export interface TrajectoryStep {
  n: number;
  stage: AgentStage;
  atMs: number;
  inputDigest: string;
  reasoningSummary: string;
  tool?: string;
  args?: Record<string, unknown>;
  resultSummary: string;
  guardrails: GuardDecision[];
  durationMs: number;
  tokens: number;
  adapter?: string;
}

export type AgentStatus =
  | "proposed" // attribution (+ plan) proposed, waiting for human confirmation
  | "declined" // agent declined to attribute → NEEDS_REVIEW
  | "escalated" // guardrail/budget stopped it → a human owns it
  | "stopped"; // kill switch

export interface AgentRun {
  incidentId: string;
  status: AgentStatus;
  reason: string;
  autonomy: AutonomyLevel;
  adapter: string;
  degraded: boolean;
  attribution?: AgentAttributionResult;
  plan?: PlanProposal;
  prPreview?: unknown;
  injectionFlags: InjectionFlag[];
  trajectory: TrajectoryStep[];
  usage: { steps: number; toolCalls: number; reasoningCalls: number; tokens: number; wallMs: number };
}

export interface AgentBudget {
  maxSteps: number;
  maxToolCalls: number;
  maxReasoningCalls: number;
  maxTokens: number;
  maxWallMs: number;
  /** The same model output this many times = a loop. */
  maxIdenticalOutputs: number;
}

export const DEFAULT_AGENT_BUDGET: AgentBudget = {
  maxSteps: 40,
  maxToolCalls: 12,
  maxReasoningCalls: 8,
  maxTokens: 60_000,
  maxWallMs: 120_000,
  maxIdenticalOutputs: 2,
};

/** Human controls, read before every step. */
export interface AgentControl {
  autonomy(): AutonomyLevel;
  killSwitch(): boolean;
}

/** Executes allowlisted tools. Implemented by adapters (fixtures, DB, Git). */
export interface AgentToolExecutor {
  call(tool: string, args: Record<string, unknown>): Promise<unknown>;
}
