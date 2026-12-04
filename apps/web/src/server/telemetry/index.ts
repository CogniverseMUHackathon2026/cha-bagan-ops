// The platform's own instrumentation API (R13): a span per pipeline stage, per tool call and per LLM
// call, matching metrics, and logs correlated to the active trace. Uses only @opentelemetry/api and
// api-logs, so it is a cheap no-op when the SDK is not running (tests, scripts, OTEL_SDK_DISABLED).
// It never throws into the caller: telemetry must not take the platform down.

import { metrics, SpanKind, SpanStatusCode, trace, type Attributes, type Span } from "@opentelemetry/api";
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

export function instruments() {
  if (!inst) {
    const m = meter();
    inst = {
      stageDuration: m.createHistogram("ops.stage.duration", { unit: "s", description: "Duration of one pipeline stage run" }),
      stageRuns: m.createCounter("ops.stage.runs", { description: "Pipeline stage runs by outcome" }),
      toolCalls: m.createCounter("ops.tool.calls", { description: "Agent tool calls by tool and outcome" }),
      toolDuration: m.createHistogram("ops.tool.duration", { unit: "s", description: "Agent tool call duration" }),
      llmCalls: m.createCounter("ops.llm.calls", { description: "Reasoning (LLM) calls by adapter, task and outcome" }),
      llmDuration: m.createHistogram("ops.llm.duration", { unit: "s", description: "Reasoning call duration" }),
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

async function inSpan<T>(name: string, attributes: Attributes, kind: SpanKind, fn: (span: Span) => Promise<T>, onEnd: (ok: boolean, seconds: number, err?: unknown) => void): Promise<T> {
  const t0 = performance.now();
  return tracer().startActiveSpan(name, { kind, attributes }, async (span) => {
    try {
      const out = await fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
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
      span.end();
    }
  });
}

/** One span per pipeline stage (observe, attribute, plan, ...). */
export function withStageSpan<T>(stage: string, attrs: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  return inSpan(`stage ${stage}`, { "ops.stage": stage, ...attrs }, SpanKind.INTERNAL, fn, (ok, s) => {
    const i = instruments();
    i.stageDuration.record(s, { stage, outcome: ok ? "ok" : "error" });
    i.stageRuns.add(1, { stage, outcome: ok ? "ok" : "error" });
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
