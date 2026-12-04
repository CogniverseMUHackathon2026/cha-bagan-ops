// The platform's own instrumentation API (R13): a span per pipeline stage, per tool call and per LLM
// call, matching metrics, and logs correlated to the active trace. Uses only @opentelemetry/api and
// api-logs, so it is a cheap no-op when the SDK is not running (tests, scripts, OTEL_SDK_DISABLED).
// It never throws into the caller: telemetry must not take the platform down.

import { context, metrics, SpanKind, SpanStatusCode, trace, type Attributes, type AttributeValue, type Span } from "@opentelemetry/api";
import { logs, SeverityNumber } from "@opentelemetry/api-logs";

export { telemetryHealth, type SelfTelemetryHealth } from "./health";

const SCOPE = "cha-bagan-ops";
const tracer = () => trace.getTracer(SCOPE);
const meter = () => metrics.getMeter(SCOPE);

// Instruments are created lazily so they bind to the real MeterProvider once the SDK has started.
let inst:
  | {
      stageDuration: ReturnType<ReturnType<typeof meter>["createHistogram"]>;
      stageRuns: ReturnType<ReturnType<typeof meter>["createCounter"]>;
      toolCalls: ReturnType<ReturnType<typeof meter>["createCounter"]>;
      toolDuration: ReturnType<ReturnType<typeof meter>["createHistogram"]>;
      llmCalls: ReturnType<ReturnType<typeof meter>["createCounter"]>;
      llmDuration: ReturnType<ReturnType<typeof meter>["createHistogram"]>;
      llmTokens: ReturnType<ReturnType<typeof meter>["createCounter"]>;
      selfHealReverts: ReturnType<ReturnType<typeof meter>["createCounter"]>;
    }
  | undefined;

// Sub-second buckets: the SDK default (0, 5, 10, 25 ... s) puts every pipeline stage in the first bucket, so a p95
// would only ever read "under 5 s". Stages, tools and model calls run in milliseconds to tens of seconds.
const SECONDS_BUCKETS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

export function instruments() {
  if (!inst) {
    const m = meter();
    const advice = { explicitBucketBoundaries: SECONDS_BUCKETS };
    inst = {
      stageDuration: m.createHistogram("ops.stage.duration", { unit: "s", description: "Duration of one pipeline stage run", advice }),
      stageRuns: m.createCounter("ops.stage.runs", { description: "Pipeline stage runs by outcome" }),
      toolCalls: m.createCounter("ops.tool.calls", { description: "Agent tool calls by tool and outcome" }),
      toolDuration: m.createHistogram("ops.tool.duration", { unit: "s", description: "Agent tool call duration", advice }),
      llmCalls: m.createCounter("ops.llm.calls", { description: "Reasoning (LLM) calls by adapter, task and outcome" }),
      llmDuration: m.createHistogram("ops.llm.duration", { unit: "s", description: "Reasoning call duration", advice }),
      llmTokens: m.createCounter("ops.llm.tokens", { description: "Reasoning tokens by adapter and direction" }),
      selfHealReverts: m.createCounter("ops.selfheal.reverts", { description: "Platform actions reverted by a self-healing controller" }),
    };
  }
  return inst;
}

function safe(fn: () => void) {
  try {
    fn();
  } catch {
    /* telemetry must never break the caller */
  }
}

/** A span that records nothing: handed to the caller when the tracer itself fails, so the work still runs. */
const NOOP_SPAN = trace.wrapSpanContext({ traceId: "00000000000000000000000000000000", spanId: "0000000000000000", traceFlags: 0 });

/** Sets attributes on a span, dropping undefined/null values and never throwing (telemetry must not break the caller). */
export function setSpanAttrs(span: Span | undefined, attrs: Record<string, AttributeValue | null | undefined>) {
  safe(() => {
    if (!span) return;
    const clean: Attributes = {};
    for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) clean[k] = v;
    span.setAttributes(clean);
  });
}

async function inSpan<T>(name: string, attributes: Attributes, kind: SpanKind, fn: (span: Span) => Promise<T>, onEnd: (ok: boolean, seconds: number, err?: unknown) => void): Promise<T> {
  const t0 = performance.now();
  let entered = false;
  try {
    return await startActive(name, attributes, kind, fn, onEnd, t0, () => (entered = true));
  } catch (err) {
    // Only a failure of the tracer itself (before fn ran) is swallowed: the work then runs without a span.
    if (entered) throw err;
    return fn(NOOP_SPAN);
  }
}

function startActive<T>(name: string, attributes: Attributes, kind: SpanKind, fn: (span: Span) => Promise<T>, onEnd: (ok: boolean, seconds: number, err?: unknown) => void, t0: number, enter: () => void): Promise<T> {
  return tracer().startActiveSpan(name, { kind, attributes }, async (span) => {
    enter();
    try {
      const out = await fn(span);
      safe(() => span.setStatus({ code: SpanStatusCode.OK }));
      safe(() => onEnd(true, (performance.now() - t0) / 1000));
      return out;
    } catch (err) {
      safe(() => {
        span.recordException(err instanceof Error ? err : new Error(String(err)));
        span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
        onEnd(false, (performance.now() - t0) / 1000, err);
      });
      throw err;
    } finally {
      safe(() => span.end());
    }
  });
}

/** Synchronous variant for pure stages (blast, severity, gate). Never throws because of telemetry. */
export function withStageSpanSync<T>(stage: string, attrs: Attributes, fn: (span: Span) => T): T {
  let span: Span | undefined;
  const t0 = performance.now();
  try {
    span = tracer().startSpan(`stage ${stage}`, { kind: SpanKind.INTERNAL, attributes: { "ops.stage": stage, ...attrs } });
  } catch {
    span = undefined;
  }
  const end = (ok: boolean, err?: unknown) =>
    safe(() => {
      if (!span) return;
      if (ok) span.setStatus({ code: SpanStatusCode.OK });
      else {
        span.recordException(err instanceof Error ? err : new Error(String(err)));
        span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
      }
      span.end();
      const i = instruments();
      i.stageDuration.record((performance.now() - t0) / 1000, { stage, outcome: ok ? "ok" : "error" });
      i.stageRuns.add(1, { stage, outcome: ok ? "ok" : "error" });
    });
  let out: T;
  try {
    out = span ? context.with(trace.setSpan(context.active(), span), () => fn(span!)) : fn(NOOP_SPAN);
  } catch (err) {
    end(false, err);
    throw err;
  }
  end(true);
  return out;
}

/** One span per pipeline stage (observe, attribute, plan, ...). */
export function withStageSpan<T>(stage: string, attrs: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  return inSpan(`stage ${stage}`, { "ops.stage": stage, ...attrs }, SpanKind.INTERNAL, fn, (ok, s) => {
    const i = instruments();
    i.stageDuration.record(s, { stage, outcome: ok ? "ok" : "error" });
    i.stageRuns.add(1, { stage, outcome: ok ? "ok" : "error" });
  });
}

/**
 * Wall clock with sub-millisecond resolution, the Clock a core pipeline runs on when its StageRecords become spans
 * (Date.now() would time most pure stages at 0 ms).
 */
export const stageClock = { now: () => performance.timeOrigin + performance.now() };

/** A finished core pipeline stage (structural copy of @ops/core StageRecord). */
export interface StageRecordLike {
  pipeline: string;
  stage: string;
  index: number;
  status: "ok" | "stopped" | "skipped" | "error";
  startedAtMs: number;
  endedAtMs: number;
  summary: string;
  reason?: string;
  attributes: Record<string, string | number | boolean>;
}

/**
 * Records one core pipeline stage (Pipes and Filters StageRecord, R13) as a `stage <name>` span after it ran, timed by
 * the record itself (the pipeline's Clock), so a pure synchronous chain still yields one span per stage. The span
 * carries the record's attributes, its status, summary and stop/skip reason, then `attrs` (the caller's richer view
 * of the stage's output, which wins on a clash). `name` renames the stage for dashboards; `startMs` widens the span
 * to include I/O done for the stage before the chain ran. ops.stage.duration / ops.stage.runs are recorded as for
 * withStageSpan. Never throws.
 */
export function recordStageSpan(
  r: StageRecordLike,
  opts: { name?: string; parent?: Span; startMs?: number; attrs?: Record<string, AttributeValue | null | undefined> } = {},
) {
  safe(() => {
    const stage = opts.name ?? r.stage;
    const startMs = Math.min(opts.startMs ?? r.startedAtMs, r.startedAtMs);
    const merged: Record<string, AttributeValue | null | undefined> = {
      "ops.stage": stage,
      "ops.pipeline": r.pipeline,
      "ops.stage.index": r.index,
      "ops.stage.status": r.status,
      "ops.stage.summary": r.summary ? clip(r.summary) : undefined,
      "ops.stage.reason": r.reason ? clip(r.reason) : undefined,
      ...r.attributes,
      ...(opts.attrs ?? {}),
    };
    const clean: Attributes = {};
    for (const [k, v] of Object.entries(merged)) if (v !== undefined && v !== null) clean[k] = v;
    const parentCtx = opts.parent ? trace.setSpan(context.active(), opts.parent) : context.active();
    const span = tracer().startSpan(`stage ${stage}`, { kind: SpanKind.INTERNAL, attributes: clean, startTime: startMs }, parentCtx);
    const failed = r.status === "error";
    span.setStatus(failed ? { code: SpanStatusCode.ERROR, message: clip(r.reason ?? r.summary) } : { code: SpanStatusCode.OK });
    span.end(Math.max(startMs, r.endedAtMs));
    if (r.status === "skipped") return; // not run: no duration to record
    const outcome = failed ? "error" : "ok";
    const i = instruments();
    i.stageDuration.record(Math.max(0, r.endedAtMs - startMs) / 1000, { stage, outcome });
    i.stageRuns.add(1, { stage, outcome });
  });
}

/** One span per agent tool call (query_metrics, get_trace, open_revert_pr, ...). */
export function withToolSpan<T>(tool: string, attrs: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  return inSpan(`tool ${tool}`, { "ops.tool": tool, ...attrs }, SpanKind.CLIENT, fn, (ok, s) => {
    const i = instruments();
    i.toolCalls.add(1, { tool, outcome: ok ? "ok" : "error" });
    i.toolDuration.record(s, { tool, outcome: ok ? "ok" : "error" });
  });
}

/** One span per LLM / reasoning call. Pass token counts via the returned span or recordLlmTokens. */
export function withLlmSpan<T>(adapter: string, task: string, fn: (span: Span) => Promise<T>): Promise<T> {
  return inSpan(`llm ${task}`, { "gen_ai.system": adapter, "ops.llm.task": task }, SpanKind.CLIENT, fn, (ok, s) => {
    const i = instruments();
    i.llmCalls.add(1, { adapter, task, outcome: ok ? "ok" : "error" });
    i.llmDuration.record(s, { adapter, task, outcome: ok ? "ok" : "error" });
  });
}

/** Gate decision attributes (R13): outcome, mode, blocking guard, holds and the per-guard verdicts. */
export function gateDecisionAttrs(d: {
  outcome: string;
  mode?: string;
  approverRole?: string;
  escalate: boolean;
  blockedBy?: string;
  heldBy: string[];
  trace: Array<{ guardId: string; outcome: string }>;
  summary: string;
}): Record<string, AttributeValue | undefined> {
  return {
    "ops.gate.outcome": d.outcome,
    "ops.gate.mode": d.mode,
    "ops.gate.approver_role": d.approverRole,
    "ops.gate.escalate": d.escalate,
    "ops.gate.blocked_by": d.blockedBy,
    "ops.gate.held_by": d.heldBy,
    "ops.gate.guards": d.trace.map((t) => `${t.guardId}:${t.outcome}`),
    "ops.gate.summary": clip(d.summary),
  };
}

const clip = (s: string, n = 256) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A completed agent trajectory step (structural copy of @ops/core TrajectoryStep). */
export interface AgentStepLike {
  n: number;
  stage: string;
  atMs: number;
  inputDigest: string;
  reasoningSummary: string;
  tool?: string;
  resultSummary: string;
  guardrails: Array<{ guard: string; verdict: string; detail: string }>;
  durationMs: number;
  tokens: number;
  adapter?: string;
}

/**
 * Records one agent step as a span (R13), from the loop's onStep callback: a tool call becomes `tool <name>`, a
 * reasoning call `llm <task>` (adapter, tokens) and a control/reflect step `agent <stage>`; every span carries the
 * step's guardrail verdicts. Steps arrive after they finish, so start/end come from the step's own clock readings.
 * Metrics (ops.tool.*, ops.llm.*) are recorded too. Never throws.
 */
export function recordAgentStepSpan(
  step: AgentStepLike,
  meta: { parent?: Span; agentRunId: string; incidentId: string; llmTask?: string; tokens?: { input: number; output: number } },
) {
  safe(() => {
    const verdicts = step.guardrails.map((g) => `${g.guard}:${g.verdict}`);
    const blocked = step.guardrails.some((g) => g.verdict === "reject" || g.verdict === "stop");
    const failed = /^model call failed|^refused/.test(step.resultSummary);
    const outcome = failed ? "error" : blocked ? "rejected" : "ok";
    const isLlm = !step.tool && !!step.adapter;
    const task = meta.llmTask ?? "reason";
    const name = step.tool ? `tool ${step.tool}` : isLlm ? `llm ${task}` : `agent ${step.stage}`;
    const attrs: Record<string, AttributeValue | undefined> = {
      "ops.agent.run_id": meta.agentRunId,
      "ops.incident.id": meta.incidentId,
      "ops.agent.stage": step.stage,
      "ops.agent.step": step.n,
      "ops.agent.input_digest": step.inputDigest,
      "ops.agent.reasoning": clip(step.reasoningSummary),
      "ops.agent.result": clip(step.resultSummary),
      "ops.guardrail.verdicts": verdicts,
      "ops.guardrail.flags": step.guardrails.filter((g) => g.verdict === "flag").length,
      "ops.guardrail.rejects": step.guardrails.filter((g) => g.verdict === "reject" || g.verdict === "stop").length,
      "ops.outcome": outcome,
    };
    if (step.tool) attrs["ops.tool"] = step.tool;
    if (isLlm) {
      attrs["gen_ai.system"] = step.adapter;
      attrs["ops.llm.task"] = task;
      attrs["gen_ai.usage.total_tokens"] = step.tokens;
      if (meta.tokens) {
        attrs["gen_ai.usage.input_tokens"] = meta.tokens.input;
        attrs["gen_ai.usage.output_tokens"] = meta.tokens.output;
      }
    }
    const clean: Attributes = {};
    for (const [k, v] of Object.entries(attrs)) if (v !== undefined) clean[k] = v;
    const startMs = step.atMs - Math.max(0, step.durationMs);
    const ctx = meta.parent ? trace.setSpan(context.active(), meta.parent) : context.active();
    const span = tracer().startSpan(name, { kind: step.tool || isLlm ? SpanKind.CLIENT : SpanKind.INTERNAL, attributes: clean, startTime: startMs }, ctx);
    for (const g of step.guardrails) span.addEvent("guardrail", { "ops.guardrail": g.guard, "ops.guardrail.verdict": g.verdict, "ops.guardrail.detail": clip(g.detail) }, step.atMs);
    span.setStatus(outcome === "error" ? { code: SpanStatusCode.ERROR, message: clip(step.resultSummary) } : { code: SpanStatusCode.OK });
    span.end(Math.max(startMs, step.atMs));

    const i = instruments();
    const seconds = Math.max(0, step.durationMs) / 1000;
    if (step.tool) {
      i.toolCalls.add(1, { tool: step.tool, outcome });
      i.toolDuration.record(seconds, { tool: step.tool, outcome });
    } else if (isLlm) {
      const adapter = step.adapter!;
      i.llmCalls.add(1, { adapter, task, outcome });
      i.llmDuration.record(seconds, { adapter, task, outcome });
      if (meta.tokens) {
        i.llmTokens.add(meta.tokens.input, { adapter, direction: "input" });
        i.llmTokens.add(meta.tokens.output, { adapter, direction: "output" });
      } else if (step.tokens) {
        i.llmTokens.add(step.tokens, { adapter, direction: "total" });
      }
    }
  });
}

export function recordLlmTokens(adapter: string, input: number, output: number) {
  safe(() => {
    const i = instruments();
    i.llmTokens.add(input, { adapter, direction: "input" });
    i.llmTokens.add(output, { adapter, direction: "output" });
    const span = trace.getActiveSpan();
    span?.setAttributes({ "gen_ai.usage.input_tokens": input, "gen_ai.usage.output_tokens": output });
  });
}

/**
 * Counter behind the 14B alert "a self-healing controller reverts a platform action" (ops_selfheal_reverts_total
 * over OTLP). Called by the actions command when the self_heal guard detects that the controller reverts a platform
 * change to the object; /api/metrics also exposes chabagan_selfheal_reverts_total from the event store.
 */
export function recordSelfHealRevert(target: string, controller = "unknown") {
  safe(() => {
    instruments().selfHealReverts.add(1, { target, controller });
    recordLog("warn", `self-heal: ${controller} reverts platform changes to ${target}`, { "ops.selfheal.target": target, "ops.selfheal.controller": controller });
  });
}

const SEV: Record<string, SeverityNumber> = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
};

/** A structured log record, correlated to the active trace by the SDK. */
export function recordLog(level: "debug" | "info" | "warn" | "error", message: string, attributes: Attributes = {}) {
  safe(() => {
    logs.getLogger(SCOPE).emit({ severityNumber: SEV[level], severityText: level.toUpperCase(), body: message, attributes });
  });
}
