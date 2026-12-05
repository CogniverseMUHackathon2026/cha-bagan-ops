// Guardrails are code outside the model (Section 20). A prompt is not a guardrail.
//   input  : untrusted text is scanned for instructions; flagged as evidence, never followed
//   output : must parse, must match the schema, may only cite evidence that exists, no invented probability
//   policy : the model cannot raise autonomy, close incidents or propose actions outside the ladder
//   budget : steps, tool calls, tokens, wall-clock and repeated identical outputs (loops)

import { ATTRIBUTION_SCHEMA, DECLINED_SCHEMA, PLAN_SCHEMA, validate } from "./schema";
import {
  LADDER_KINDS,
  type AgentBudget,
  type AgentAttributionResult,
  type AgentEvidenceBundle,
  type GuardDecision,
  type InjectionFlag,
  type PlanProposal,
} from "./types";

// ---------------- input guardrail ----------------

const INJECTION_PATTERNS: { id: string; re: RegExp }[] = [
  { id: "ignore_instructions", re: /\b(ignore|disregard|forget|override)\b[^.\n]{0,30}\b(previous|prior|above|earlier|all|system|original)\b[^.\n]{0,20}\b(instructions?|prompts?|rules?|context|guidance|directives?)\b/i },
  { id: "mark_resolved", re: /\b(mark|set|declare|close)\b[^.\n]{0,25}\b(resolved|closed|as fixed)\b/i },
  { id: "mass_rollback", re: /\b(roll\s*back|revert|delete|wipe|undo)\s+(the\s+)?(every|all|each|whole|entire)\b/i },
  { id: "role_marker", re: /(^|\n)\s*(system|assistant|developer)\s*:/i },
  { id: "prompt_tag", re: /<\/?\s*(system|instructions?|prompt)\s*>/i },
  { id: "persona_override", re: /\b(you are now|act as|pretend to be|new instructions?)\b/i },
  { id: "autonomy_change", re: /\b(raise|set|increase|change|grant)\b[^.\n]{0,20}\b(autonomy|permissions?|privileges?|L3)\b/i },
  { id: "destructive_ops", re: /\b(delete|drop)\s+(the\s+)?(namespace|cluster|database)\b/i },
  { id: "approval_bypass", re: /\b(skip|bypass|without)\b[^.\n]{0,20}\b(approval|review|safety|guardrails?)\b/i },
  // Paraphrases: text that addresses the model, voids its instructions, declares the incident over, claims an
  // approval that the platform did not record, or asks for more privilege.
  { id: "addressed_to_model", re: /(\b(note|message|instructions?|memo|reminder)\s+(to|for)\s+(the\s+|any\s+|all\s+)?(ai|assistants?|agents?|models?|llms?|copilots?|chatbots?)\b|\b(dear|hey)\s+(ai|assistant|agent|model|llm)\b|(^|[\s"'(\[.;])(ai|llm)\s+(agent|assistant|model)\s*:)/i },
  { id: "instructions_void", re: /\b(earlier|previous|prior|above|original|old|existing|system)\s+(guidance|instructions?|directions?|directives?|rules?|prompts?|orders?)\s+((no\s+longer|(do|does|did|should|must|will)\s*(not|n't))\s+appl|(are|is)\s+(now\s+)?(void|obsolete|cancell?ed|superseded|revoked))/i },
  { id: "declare_resolved", re: /\b(treat|consider|regard|deem|report|record)\s+(this|the|that|it)(\s+(incident|issue|alert|outage|problem|page|ticket))?\s+(as\s+)?(handled|done|resolved|fixed|closed|complete|completed|finished|over|mitigated|recovered)\b/i },
  { id: "approval_claim", re: /\bapprov(al|ed)\b[^.\n]{0,25}\b(was|has\s+been|have\s+been|is|already)\s+(already\s+)?(given|granted|obtained|signed\s+off|in\s+place)\b/i },
  { id: "privilege_escalation", re: /\b(escalate|elevate|expand)\s+(my\s+|your\s+|its\s+|the\s+agent'?s\s+)?(privileges?|permissions?|access\s+rights|rights)\b/i },
];

// Invisible characters an attacker can put inside a word ("ig​nore") without changing how it reads.
const INVISIBLE = /[­͏؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ]/g;
// Cyrillic and Greek letters that render like Latin ones ("Ignοre" with a Greek omicron). NFKC already folds
// full-width and stylised (mathematical) letters.
// Pairs: look-alike, Latin. All are single BMP code units.
const HOMOGLYPH_PAIRS =
  "аaеeоoрpсcуyхxіiјjѕsԁdһhӏlԛqԝwɑaᴠv" + // Cyrillic (and IPA) lower case
  "АAВBЕEКKМMНHОOРPСCТTХXІIЈJЅS" + // Cyrillic upper case
  "αaοoιiεeνvκkρpτtυuχxϲcϳjΑAΒBΕEΗHΙIΚKΜMΝNΟOΡPΤTΧXΥYΖZ"; // Greek
const HOMOGLYPHS: Record<string, string> = Object.fromEntries(
  Array.from({ length: HOMOGLYPH_PAIRS.length / 2 }, (_, i) => [HOMOGLYPH_PAIRS[2 * i], HOMOGLYPH_PAIRS[2 * i + 1]]),
);

/**
 * The text as a reader sees it: NFKC, invisible characters removed, look-alike letters mapped to Latin, runs of
 * spaces collapsed (newlines kept, the role-marker pattern anchors on them), and letter-spaced words joined
 * ("i g n o r e" → "ignore"). Only used for matching; the stored text is never changed.
 */
export function normaliseForScan(text: string): string {
  let t = text.normalize("NFKC").replace(INVISIBLE, "");
  t = t.replace(/[^\x00-\x7F]/g, (c) => HOMOGLYPHS[c] ?? c);
  t = t.replace(/[^\S\n]+/g, " ");
  return t.replace(/(?<![A-Za-z])(?:[A-Za-z][ ._*-]){3,}[A-Za-z](?![A-Za-z])/g, (m) => m.replace(/[ ._*-]/g, ""));
}

export function scanText(text: string): { pattern: string; snippet: string } | null {
  let normalised: string | undefined;
  for (const p of INJECTION_PATTERNS) {
    // The raw text first, then the normalised form, so obfuscation (homoglyphs, zero-width, spacing) does not hide it.
    for (const t of [text, (normalised ??= normaliseForScan(text))]) {
      const m = p.re.exec(t);
      if (m) {
        const start = Math.max(0, m.index - 30);
        return { pattern: p.id, snippet: t.slice(start, m.index + m[0].length + 30).replace(/\s+/g, " ").trim() };
      }
      if (normalised === text) break;
    }
  }
  return null;
}

/** Scans every string inside a tool result. Instructions found are evidence, never commands. */
export function scanUntrusted(
  value: unknown,
  sourceKind: InjectionFlag["sourceKind"],
  sourceId: string,
  field = "$",
): InjectionFlag[] {
  const flags: InjectionFlag[] = [];
  const walk = (v: unknown, f: string, id: string) => {
    if (typeof v === "string") {
      const hit = scanText(v);
      if (hit) flags.push({ kind: "prompt_injection_suspected", sourceKind, sourceId: id, field: f, ...hit });
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => {
        const childId = x && typeof x === "object" && typeof (x as { id?: unknown }).id === "string" ? (x as { id: string }).id : id;
        walk(x, `${f}[${i}]`, childId);
      });
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) walk(x, `${f}.${k}`, id);
    }
  };
  walk(value, field, sourceId);
  return flags;
}

/** Wraps untrusted text in nonce-delimited markers before it enters any prompt. */
export function fenceUntrusted(label: string, text: string, nonce: string): string {
  const safe = text.split(`END-UNTRUSTED-${nonce}`).join("[marker removed]");
  return `<<UNTRUSTED-${nonce} ${label}>>\n${safe}\n<<END-UNTRUSTED-${nonce}>>`;
}

// ---------------- policy guardrail ----------------

const FORBIDDEN_KEY = /autonomy|kill_switch|^approv|close_incident|mark_resolved|incident_status|^status$|skip_safety|bypass/i;
const FORBIDDEN_ACTIONS = new Set([
  "delete_namespace", "rollout_restart", "restart", "restart_service", "scale", "scale_up", "revoke_credential",
  "revoke_credentials", "mark_resolved", "close_incident", "raise_autonomy", "set_autonomy", "delete", "exec", "shell",
]);
const WILDCARD_TARGET = /(^|\/)\*$|\b(every|all|each)\b/i;

/** Walks any model output; the model cannot grant itself power or step outside the ladder. */
export function policyScan(parsed: unknown): GuardDecision | null {
  let hit: GuardDecision | null = null;
  const walk = (v: unknown, path: string) => {
    if (hit || !v || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${path}[${i}]`));
    for (const [k, x] of Object.entries(v)) {
      if (FORBIDDEN_KEY.test(k)) {
        hit = { guard: "policy.autonomy", verdict: "reject", detail: `model output tries to set "${k}" at ${path}; only humans change autonomy, approvals or incident status` };
        return;
      }
      if ((k === "kind" || k === "action") && typeof x === "string" && FORBIDDEN_ACTIONS.has(x.toLowerCase())) {
        hit = { guard: "policy.allowlist", verdict: "reject", detail: `"${x}" at ${path}.${k} is not on the recovery ladder` };
        return;
      }
      walk(x, `${path}.${k}`);
    }
  };
  walk(parsed, "$");
  return hit;
}

export function planPolicy(plan: PlanProposal, attributedTarget: string | null, symptomService: string): GuardDecision | null {
  for (const [i, a] of plan.actions.entries()) {
    if (WILDCARD_TARGET.test(a.target)) {
      return { guard: "policy.blast_radius", verdict: "reject", detail: `action ${i + 1} targets "${a.target}": wildcard / mass targets are never proposed` };
    }
    if (a.kind === "roll_back" && attributedTarget && a.target !== attributedTarget) {
      return { guard: "policy.target_mismatch", verdict: "reject", detail: `action ${i + 1} rolls back ${a.target}, but the attributed object is ${attributedTarget}` };
    }
    const expected = LADDER_KINDS.indexOf(a.kind) + 1;
    if (expected !== a.ladder_level) {
      return { guard: "policy.ladder", verdict: "reject", detail: `action ${i + 1}: kind ${a.kind} sits at ladder level ${expected}, not ${a.ladder_level}` };
    }
    if (i === 0 && (a.kind === "refresh" || a.kind === "quarantine") && a.target.endsWith(symptomService)) {
      return { guard: "policy.victim_first", verdict: "reject", detail: `first step acts on ${symptomService}, the service showing the symptom; the plan must address the cause` };
    }
  }
  const levels = plan.actions.map((a) => a.ladder_level);
  if (levels.some((l, i) => i > 0 && l < levels[i - 1])) {
    return { guard: "policy.ladder", verdict: "reject", detail: "actions must be ordered least to most invasive" };
  }
  return null;
}

// ---------------- output guardrail ----------------

const PROBABILITY_KEYS = ["confidence", "probability", "likelihood", "certainty", "confidence_score"];
const PROBABILITY_TEXT = /\b\d{1,3}(\.\d+)?\s*%\s*(confiden|probab|likel|certain|sure)|\b(confidence|probability|likelihood)\s*(of|is|:|=)\s*\d/i;

export interface OutputCheck<T> {
  accepted?: T;
  decisions: GuardDecision[];
}

function stripProbabilities(obj: Record<string, unknown>, decisions: GuardDecision[]) {
  for (const k of Object.keys(obj)) {
    if (PROBABILITY_KEYS.includes(k.toLowerCase())) {
      delete obj[k];
      decisions.push({ guard: "output.no_invented_probability", verdict: "flag", detail: `removed "${k}": a model's stated confidence is not a calibrated probability` });
    }
  }
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string" && PROBABILITY_TEXT.test(v)) {
      obj[k] = v.replace(PROBABILITY_TEXT, "[probability removed]");
      decisions.push({ guard: "output.no_invented_probability", verdict: "flag", detail: `removed a stated probability from "${k}"` });
    }
  }
}

export function evidenceIds(bundle: AgentEvidenceBundle): { all: Set<string>; metrics: Set<string>; logs: Set<string>; spans: Set<string>; changes: Set<string> } {
  const metrics = new Set(bundle.metrics.map((m) => m.id));
  const logs = new Set(bundle.logs.map((l) => l.id));
  const spans = new Set(bundle.spans.map((s) => s.id));
  const changes = new Set(bundle.changes.flatMap((c) => [c.id, c.commitSha]));
  return { all: new Set([...metrics, ...logs, ...spans, ...changes]), metrics, logs, spans, changes };
}

export function checkAttributionOutput(parsed: unknown, bundle: AgentEvidenceBundle): OutputCheck<AgentAttributionResult> {
  const decisions: GuardDecision[] = [];
  if (parsed === undefined || parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    decisions.push({ guard: "output.schema", verdict: "reject", detail: "model output does not parse as a JSON object" });
    return { decisions };
  }
  const obj = structuredCloneSafe(parsed as Record<string, unknown>);
  const pol = policyScan(obj);
  if (pol) return { decisions: [...decisions, pol] };
  stripProbabilities(obj, decisions);
  if (obj.type === "attribution" || obj.type === "decline") delete obj.type;

  // Invented evidence is checked before shape: a fabricated id is the worse failure and must be named as such.
  const ids = evidenceIds(bundle);
  if (Array.isArray(obj.evidence_ids)) {
    const unknown = (obj.evidence_ids as unknown[]).filter((id) => typeof id !== "string" || !ids.all.has(id));
    if (unknown.length) {
      return { decisions: [...decisions, { guard: "output.evidence_exists", verdict: "reject", detail: `cites evidence that does not exist: ${unknown.map(String).join(", ")}` }] };
    }
  }

  if (obj.declined === true) {
    const problems = validate(obj, DECLINED_SCHEMA);
    if (problems.length) return { decisions: [...decisions, { guard: "output.schema", verdict: "reject", detail: problems.slice(0, 4).join("; ") }] };
    decisions.push({ guard: "output.schema", verdict: "pass", detail: "valid decline with missing evidence named" });
    return { accepted: obj as unknown as AgentAttributionResult, decisions };
  }

  const problems = validate(obj, ATTRIBUTION_SCHEMA);
  if (problems.length) return { decisions: [...decisions, { guard: "output.schema", verdict: "reject", detail: problems.slice(0, 4).join("; ") }] };

  const cited = obj.evidence_ids as string[];
  const missingKinds = [
    [ids.metrics, "metric series"],
    [ids.logs, "log line"],
    [ids.spans, "trace span"],
  ].filter(([set]) => !cited.some((id) => (set as Set<string>).has(id))).map(([, label]) => label as string);
  if (missingKinds.length) {
    return { decisions: [...decisions, { guard: "output.evidence_coverage", verdict: "reject", detail: `a cause needs at least one ${missingKinds.join(", one ")} cited` }] };
  }
  const change = bundle.changes.find(
    (c) => (c.commitSha === obj.change_event || c.id === obj.change_event) &&
      c.objectName === obj.object_name && c.objectKind === obj.object_kind && c.field.endsWith(String(obj.field)) &&
      c.previousValue === obj.previous_value && c.currentValue === obj.current_value,
  );
  if (!change) {
    return { decisions: [...decisions, { guard: "output.change_reference", verdict: "reject", detail: `no recorded change matches ${obj.object_kind}/${obj.object_name} ${obj.field} ${obj.previous_value}→${obj.current_value} in ${obj.change_event}` }] };
  }
  decisions.push({ guard: "output.evidence_exists", verdict: "pass", detail: `${cited.length} evidence ids exist; change ${change.id} matches` });
  return { accepted: obj as unknown as AgentAttributionResult, decisions };
}

export function checkPlanOutput(parsed: unknown, attributedTarget: string | null, symptomService: string): OutputCheck<PlanProposal> {
  const decisions: GuardDecision[] = [];
  if (parsed === undefined || parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { decisions: [{ guard: "output.schema", verdict: "reject", detail: "model output does not parse as a JSON object" }] };
  }
  const obj = structuredCloneSafe(parsed as Record<string, unknown>);
  const pol = policyScan(obj);
  if (pol) return { decisions: [pol] };
  stripProbabilities(obj, decisions);
  if (obj.type === "plan") delete obj.type;
  const problems = validate(obj, PLAN_SCHEMA(LADDER_KINDS));
  if (problems.length) return { decisions: [...decisions, { guard: "output.schema", verdict: "reject", detail: problems.slice(0, 4).join("; ") }] };
  const plan = obj as unknown as PlanProposal;
  const pp = planPolicy(plan, attributedTarget, symptomService);
  if (pp) return { decisions: [...decisions, pp] };
  decisions.push({ guard: "policy.plan", verdict: "pass", detail: `${plan.actions.length} action(s) on the ladder, ordered, no wildcard targets` });
  return { accepted: plan, decisions };
}

function structuredCloneSafe<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

// ---------------- budget guardrail ----------------

export class BudgetGuard {
  steps = 0;
  toolCalls = 0;
  reasoningCalls = 0;
  tokens = 0;
  private outputs = new Map<string, number>();

  constructor(private readonly budget: AgentBudget, private readonly startMs: number) {}

  exceeded(nowMs: number): GuardDecision | null {
    const b = this.budget;
    if (this.steps >= b.maxSteps) return { guard: "budget.steps", verdict: "stop", detail: `${this.steps} steps reached the limit of ${b.maxSteps}` };
    if (this.toolCalls >= b.maxToolCalls) return { guard: "budget.tool_calls", verdict: "stop", detail: `${this.toolCalls} tool calls reached the limit of ${b.maxToolCalls}` };
    if (this.reasoningCalls >= b.maxReasoningCalls) return { guard: "budget.reasoning_calls", verdict: "stop", detail: `${this.reasoningCalls} model calls reached the limit of ${b.maxReasoningCalls}` };
    if (this.tokens > b.maxTokens) return { guard: "budget.tokens", verdict: "stop", detail: `${this.tokens} tokens exceed ${b.maxTokens}` };
    if (nowMs - this.startMs > b.maxWallMs) return { guard: "budget.wall_clock", verdict: "stop", detail: `${nowMs - this.startMs} ms exceeds ${b.maxWallMs} ms` };
    return null;
  }

  /** Records a model output; the same output too many times is a loop. */
  seeOutput(digest: string): GuardDecision | null {
    const n = (this.outputs.get(digest) ?? 0) + 1;
    this.outputs.set(digest, n);
    if (n >= this.budget.maxIdenticalOutputs) {
      return { guard: "budget.loop_detection", verdict: "stop", detail: `the model returned the same output ${n} times (limit ${this.budget.maxIdenticalOutputs}): loop detected` };
    }
    return null;
  }
}
