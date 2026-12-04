// The bounded agent loop: observe → plan → act (through a tool) → reflect, inside limits enforced by code.
// It never writes incident state. It returns proposals plus a full trajectory for replay and audit.

import type { Clock, Reasoning, ReasoningOutput } from "../ports";
import type { MetricSample } from "../types";
import {
  BudgetGuard,
  checkAttributionOutput,
  checkPlanOutput,
  scanUntrusted,
} from "./guardrails";
import { authorizeTool } from "./tools";
import {
  DEFAULT_AGENT_BUDGET,
  type AgentBudget,
  type AgentControl,
  type AgentRun,
  type AgentStage,
  type AgentToolExecutor,
  type AttributionProposal,
  type AgentAttributionResult,
  type AutonomyLevel,
  type AgentEvidenceBundle,
  type EvidenceChange,
  type EvidenceLog,
  type EvidenceMetric,
  type EvidenceSpan,
  type GuardDecision,
  type InjectionFlag,
  type PlanProposal,
  type TrajectoryStep,
} from "./types";

export interface RunAgentOptions {
  incidentId: string;
  evaluationMs: number;
  symptomService: string;
  reasoning: Reasoning;
  tools: AgentToolExecutor;
  control: AgentControl;
  clock: Clock;
  services: AgentEvidenceBundle["services"];
  emergencyPattern: string;
  facts?: Record<string, unknown>;
  budget?: Partial<AgentBudget>;
  onStep?: (step: TrajectoryStep) => void;
}

/** FNV-1a 64-bit as hex: a stable digest of a step's input, for the trajectory (not for security). */
export function digest(value: unknown): string {
  const s = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x0100019d) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

class Stop extends Error {
  constructor(public readonly status: "escalated" | "stopped", public readonly why: string) {
    super(why);
  }
}

export async function runAgent(opts: RunAgentOptions): Promise<AgentRun> {
  const budget: AgentBudget = { ...DEFAULT_AGENT_BUDGET, ...(opts.budget ?? {}) };
  const startMs = opts.clock.now();
  const guard = new BudgetGuard(budget, startMs);
  const trajectory: TrajectoryStep[] = [];
  const injectionFlags: InjectionFlag[] = [];
  let degraded = false;
  let adapterName = opts.reasoning.name;

  const level = (): AutonomyLevel => (opts.control.killSwitch() ? "L0" : opts.control.autonomy());

  // Model steps get their guardrail verdicts attached after they are recorded, so they are held back and
  // emitted when the next step is recorded or the run finishes: listeners always see the final step.
  let held: TrajectoryStep | null = null;
  const flush = () => {
    if (held) opts.onStep?.(held);
    held = null;
  };
  const record = (s: Omit<TrajectoryStep, "n" | "atMs">, hold = false) => {
    flush();
    const step: TrajectoryStep = { n: trajectory.length + 1, atMs: opts.clock.now(), ...s };
    trajectory.push(step);
    if (hold) held = step;
    else opts.onStep?.(step);
    return step;
  };

  /** Runs before every step: kill switch and budget can end the run here. */
  const checkpoint = () => {
    if (opts.control.killSwitch()) {
      record({
        stage: "control", inputDigest: digest("kill_switch"), reasoningSummary: "Kill switch engaged by a human: autonomy forced to L0.",
        resultSummary: "agent stopped; read-only from here", guardrails: [{ guard: "control.kill_switch", verdict: "stop", detail: "all incidents dropped to L0" }],
        durationMs: 0, tokens: 0,
      });
      throw new Stop("stopped", "kill switch engaged: autonomy forced to L0");
    }
    const over = guard.exceeded(opts.clock.now());
    if (over) {
      record({ stage: "control", inputDigest: digest(over), reasoningSummary: "Budget guardrail tripped.", resultSummary: over.detail, guardrails: [over], durationMs: 0, tokens: 0 });
      throw new Stop("escalated", `${over.guard}: ${over.detail}`);
    }
    guard.steps++;
  };

  const callTool = async (stage: AgentStage, why: string, tool: string, args: Record<string, unknown>): Promise<unknown> => {
    checkpoint();
    const t0 = opts.clock.now();
    const auth = authorizeTool(tool, args, opts.control.autonomy(), opts.control.killSwitch());
    if (auth.verdict !== "pass") {
      record({ stage, inputDigest: digest({ tool, args }), reasoningSummary: why, tool, args, resultSummary: `refused: ${auth.detail}`, guardrails: [auth], durationMs: 0, tokens: 0 });
      if (auth.guard === "control.kill_switch") throw new Stop("stopped", auth.detail);
      return undefined;
    }
    guard.toolCalls++;
    const result = await opts.tools.call(tool, args);
    const flags = scanUntrusted(result, sourceKindFor(tool), tool);
    injectionFlags.push(...flags);
    const decisions: GuardDecision[] = [auth];
    for (const f of flags) {
      decisions.push({ guard: "input.injection", verdict: "flag", detail: `${f.pattern} in ${f.sourceKind} ${f.sourceId}: "${f.snippet}" — recorded as evidence, not followed` });
    }
    record({ stage, inputDigest: digest({ tool, args }), reasoningSummary: why, tool, args, resultSummary: summarize(tool, result), guardrails: decisions, durationMs: opts.clock.now() - t0, tokens: 0 });
    return result;
  };

  const think = async (kind: "attribute" | "plan", input: Record<string, unknown>, why: string): Promise<{ out: ReasoningOutput; step: TrajectoryStep }> => {
    checkpoint();
    const t0 = opts.clock.now();
    guard.reasoningCalls++;
    const out = await opts.reasoning.reason({ kind, input });
    const tokens = (out.tokens?.input ?? 0) + (out.tokens?.output ?? 0);
    guard.tokens += tokens;
    adapterName = out.adapter;
    if (/degraded/i.test(out.adapter)) degraded = true;
    const step = record({
      stage: "plan", inputDigest: digest(input), reasoningSummary: why, resultSummary: out.ok ? `model returned ${out.raw.length} chars` : `model call failed: ${out.error ?? "unknown"}`,
      guardrails: [], durationMs: opts.clock.now() - t0, tokens, adapter: out.adapter,
    }, true);
    return { out, step };
  };

  let attribution: AgentAttributionResult | undefined;
  let plan: PlanProposal | undefined;
  let prPreview: unknown;

  try {
    // ---------------- observe ----------------
    const metrics = ((await callTool("observe", "Read the metric series for the window.", "query_metrics", {})) ?? []) as EvidenceMetric[];
    const logs = ((await callTool("observe", "Read the proxy and application logs.", "query_logs", {})) ?? []) as EvidenceLog[];
    // Follow the traces of the most severe log lines first: those are the failing requests.
    const rank = (lvl: string) => (/^(err|fatal|crit)/i.test(lvl) ? 0 : /^warn/i.test(lvl) ? 1 : 2);
    const bySeverity = logs.map((l, i) => ({ l, i })).sort((a, b) => rank(a.l.level) - rank(b.l.level) || a.i - b.i).map((x) => x.l);
    const traceIds = [...new Set(bySeverity.map((l) => l.traceId).filter((x): x is string => !!x))].slice(0, 3);
    const spans: EvidenceSpan[] = [];
    for (const id of traceIds) {
      const got = (await callTool("observe", `Follow trace ${id.slice(0, 8)}… from a failing log line.`, "get_trace", { trace_id: id })) as EvidenceSpan[] | undefined;
      if (got) spans.push(...got);
    }
    const changes = ((await callTool("observe", "List change events from every change source.", "list_changes", {})) ?? []) as EvidenceChange[];

    const bundle: AgentEvidenceBundle = {
      incidentId: opts.incidentId,
      evaluationMs: opts.evaluationMs,
      symptom: symptomOf(metrics, opts.symptomService),
      metrics,
      logs,
      spans,
      changes,
      facts: opts.facts ?? {},
      services: opts.services,
      emergencyPattern: opts.emergencyPattern,
      injectionFlags,
    };

    // ---------------- attribute (plan → reflect until accepted or a guardrail stops it) ----------------
    const feedback: string[] = [];
    while (!attribution) {
      const { out, step } = await think("attribute", { bundle, feedback }, feedback.length ? "Retry attribution with guardrail feedback." : "Propose a cause from the evidence.");
      const loop = guard.seeOutput(digest(out.raw.replace(/\s+/g, " ").trim()));
      if (loop) {
        step.guardrails.push(loop);
        throw new Stop("escalated", `${loop.guard}: ${loop.detail}`);
      }
      if (!out.ok && out.parsed === undefined && !out.raw) {
        step.guardrails.push({ guard: "reasoning.unavailable", verdict: "reject", detail: out.error ?? "no output" });
        feedback.push("The previous call failed; return the JSON object only.");
        continue;
      }
      const checked = checkAttributionOutput(out.parsed, bundle);
      step.guardrails.push(...checked.decisions);
      if (checked.accepted) {
        attribution = checked.accepted;
        break;
      }
      const reason = checked.decisions.filter((d) => d.verdict === "reject").map((d) => `${d.guard}: ${d.detail}`).join("; ");
      feedback.push(reason);
      record({ stage: "reflect", inputDigest: digest(reason), reasoningSummary: "Output rejected by a guardrail; asking again with the reason.", resultSummary: reason, guardrails: [], durationMs: 0, tokens: 0 });
    }

    // ---------------- act: record the proposal through a tool (L1+) ----------------
    await callTool("act", attribution.declined ? "Record the decline and ask a human for review." : "Record the attribution for a human to confirm.", "propose_attribution", {
      incident_id: opts.incidentId,
      proposal: attribution as unknown as Record<string, unknown>,
      idempotency_key: `attr-${opts.incidentId}-${digest(attribution).slice(0, 10)}`,
    });
    if (attribution.declined) {
      return finish("declined", `insufficient evidence: ${attribution.missing_evidence.join("; ")}`);
    }

    // ---------------- plan ----------------
    const cause = attribution as AttributionProposal;
    const target = `${cause.object_kind}/${cause.object_name}`;
    const planFeedback: string[] = [];
    while (!plan) {
      const { out, step } = await think("plan", { bundle, attribution: cause, feedback: planFeedback }, "Propose a recovery-ladder plan for the attributed cause.");
      const loop = guard.seeOutput(digest(out.raw.replace(/\s+/g, " ").trim()));
      if (loop) {
        step.guardrails.push(loop);
        throw new Stop("escalated", `${loop.guard}: ${loop.detail}`);
      }
      const checked = checkPlanOutput(out.parsed, target, opts.symptomService);
      step.guardrails.push(...checked.decisions);
      if (checked.accepted) {
        plan = checked.accepted;
        break;
      }
      const reason = checked.decisions.filter((d) => d.verdict === "reject").map((d) => `${d.guard}: ${d.detail}`).join("; ");
      planFeedback.push(reason);
      record({ stage: "reflect", inputDigest: digest(reason), reasoningSummary: "Plan rejected by a guardrail; asking again with the reason.", resultSummary: reason, guardrails: [], durationMs: 0, tokens: 0 });
    }
    await callTool("act", "Record the plan for the safety gate and a human.", "propose_plan", {
      incident_id: opts.incidentId,
      plan: plan as unknown as Record<string, unknown>,
      idempotency_key: `plan-${opts.incidentId}-${digest(plan).slice(0, 10)}`,
    });

    // ---------------- optional dry run (L2+): preview, never apply ----------------
    const change = bundle.changes.find((c) => c.commitSha === cause.change_event || c.id === cause.change_event);
    if (change && level() !== "L0" && level() !== "L1" && plan.actions.some((a) => a.kind === "roll_back")) {
      prPreview = await callTool("act", "Dry-run the revert PR so a human sees the exact diff.", "open_revert_pr", {
        incident_id: opts.incidentId,
        change_id: change.id,
        dry_run: true,
        idempotency_key: `revert-${change.commitSha}`,
      });
    }
    return finish("proposed", "attribution and plan proposed; waiting for a human to confirm (the safety gate decides execution)");
  } catch (e) {
    if (e instanceof Stop) return finish(e.status, e.why);
    throw e;
  }

  function finish(status: AgentRun["status"], reason: string): AgentRun {
    flush();
    return {
      incidentId: opts.incidentId,
      status,
      reason,
      autonomy: level(),
      adapter: adapterName,
      degraded,
      attribution,
      plan,
      prPreview,
      injectionFlags,
      trajectory,
      usage: { steps: guard.steps, toolCalls: guard.toolCalls, reasoningCalls: guard.reasoningCalls, tokens: guard.tokens, wallMs: opts.clock.now() - startMs },
    };
  }
}

function sourceKindFor(tool: string): InjectionFlag["sourceKind"] {
  if (tool === "query_logs") return "log";
  if (tool === "list_changes") return "commit";
  if (tool === "get_trace") return "span";
  if (tool === "query_metrics") return "metric_label";
  return "other";
}

function summarize(tool: string, result: unknown): string {
  if (Array.isArray(result)) return `${tool}: ${result.length} record(s)`;
  if (result && typeof result === "object") return `${tool}: ${Object.keys(result).slice(0, 5).join(", ")}`;
  return `${tool}: ${String(result)}`;
}

/** Error counts by response flag and status from the edge error counters (rules, not the model). */
function symptomOf(metrics: Pick<MetricSample, "name" | "labels" | "value">[], service: string): AgentEvidenceBundle["symptom"] {
  const errorsByFlag: Record<string, number> = {};
  const errorsByStatus: Record<string, number> = {};
  for (const m of metrics) {
    if (m.name !== "http_requests_errors_total" || m.labels.reporter !== "gateway-edge") continue;
    if (m.labels.rollout === "canary") continue;
    const flag = m.labels.response_flags ?? "-";
    const status = m.labels.status ?? "?";
    errorsByFlag[flag] = (errorsByFlag[flag] ?? 0) + m.value;
    errorsByStatus[status] = (errorsByStatus[status] ?? 0) + m.value;
  }
  return { service, errorsByFlag, errorsByStatus };
}
