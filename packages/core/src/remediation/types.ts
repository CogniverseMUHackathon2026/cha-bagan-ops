// R4: proposed recovery actions, each with its ladder level and safety classification.

/** The ordered recovery ladder, least to most invasive (R4). */
export const LADDER = [
  "retry_backoff",
  "refresh",
  "circuit_break",
  "fallback",
  "roll_back",
  "quarantine",
  "escalate",
] as const;
export type LadderLevel = (typeof LADDER)[number];

export const LADDER_LABEL: Record<LadderLevel, string> = {
  retry_backoff: "Retry with backoff",
  refresh: "Refresh",
  circuit_break: "Circuit-break",
  fallback: "Fall back",
  roll_back: "Roll back",
  quarantine: "Quarantine",
  escalate: "Escalate to a human",
};

export type IdempotencyClass = "idempotent" | "non_idempotent" | "irreversible";

/** How the change reaches the system: through Git (the controller applies it) or out of band. */
export type ChangeChannel = "git_pr" | "live_cluster" | "mesh_runtime" | "none";

export interface ActionBlastRadius {
  scope: "none" | "single_route" | "single_pod" | "single_object" | "service" | "multi_service";
  objects: string[];
  services: string[];
  description: string;
}

export interface ActionTarget {
  kind: string;
  name: string;
  field?: string;
  repository?: string;
  path?: string;
}

export interface ProposedAction {
  id: string;
  level: LadderLevel;
  ladderIndex: number;
  title: string;
  description: string;
  target?: ActionTarget;
  args: Record<string, string | number | boolean>;
  idempotency: IdempotencyClass;
  reversible: boolean;
  reversibility: string;
  blastRadius: ActionBlastRadius;
  channel: ChangeChannel;
  /** On the L3 allowlist: may run without a human if every guard passes. */
  allowlisted: boolean;
  /** The configuration revision this action would undo, if any. */
  revertsRevisionId?: string;
  rationale: string;
}

export interface RemediationPlan {
  id: string;
  incidentId: string;
  actions: ProposedAction[];
  /** Stable digest of the plan's actions, used to detect a repeated identical plan (loop). */
  digest: string;
  notes: string[];
}

/** Deterministic, order-sensitive digest of action arguments (no crypto dependency). */
export function digestOf(value: unknown): string {
  const text = stableStringify(value);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 + c, 2246822519);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

export function actionDigest(a: ProposedAction): string {
  return digestOf({ level: a.level, target: a.target ?? null, args: a.args, channel: a.channel });
}
