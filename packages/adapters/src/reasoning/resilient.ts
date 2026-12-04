// Resilience around a model adapter: timeout, a bounded retry budget, and a circuit breaker.
// When the model is unavailable the call falls back to the rules adapter, labelled degraded.

import type { Clock, Reasoning, ReasoningOutput, ReasoningTask } from "@ops/core";
import { ReasoningHttpError } from "./http";
import { RulesReasoning } from "./rules";

export type BreakerState = "closed" | "open" | "half_open";

export class CircuitBreaker {
  private failures = 0;
  private openedAtMs = 0;
  state: BreakerState = "closed";

  constructor(
    private readonly clock: Clock,
    private readonly failureThreshold = 3,
    private readonly cooldownMs = 60_000,
  ) {}

  /** True when a call may go to the primary (closed, or half-open trial after the cooldown). */
  allow(): boolean {
    if (this.state === "open" && this.clock.now() - this.openedAtMs >= this.cooldownMs) this.state = "half_open";
    return this.state !== "open";
  }

  success() {
    this.failures = 0;
    this.state = "closed";
  }

  failure() {
    this.failures++;
    if (this.state === "half_open" || this.failures >= this.failureThreshold) {
      this.state = "open";
      this.openedAtMs = this.clock.now();
    }
  }
}

export interface ResilientOptions {
  clock?: Clock;
  timeoutMs?: number;
  /** Retries per call (after the first attempt). */
  retriesPerCall?: number;
  /** Retries across the adapter's lifetime: a retry budget, so an outage cannot multiply load. */
  retryBudget?: number;
  failureThreshold?: number;
  cooldownMs?: number;
  fallback?: Reasoning;
}

export class ResilientReasoning implements Reasoning {
  readonly name: string;
  readonly breaker: CircuitBreaker;
  private retriesLeft: number;
  private readonly fallback: Reasoning;
  /** Last reason the primary was skipped or failed (no secrets: errors are redacted at the source). */
  lastFailure?: string;

  constructor(private readonly primary: Reasoning, private readonly opts: ResilientOptions = {}) {
    this.name = primary.name;
    this.breaker = new CircuitBreaker(opts.clock ?? { now: () => Date.now() }, opts.failureThreshold ?? 3, opts.cooldownMs ?? 60_000);
    this.retriesLeft = opts.retryBudget ?? 6;
    this.fallback = opts.fallback ?? new RulesReasoning();
  }

  async reason(task: ReasoningTask): Promise<ReasoningOutput> {
    if (!this.breaker.allow()) return this.degraded(task, `${this.primary.name} circuit open`);
    const attempts = 1 + (this.opts.retriesPerCall ?? 1);
    for (let a = 0; a < attempts; a++) {
      try {
        const out = await withTimeout(this.primary.reason(task), this.opts.timeoutMs ?? 25_000);
        this.breaker.success();
        return out;
      } catch (e) {
        this.breaker.failure();
        this.lastFailure = e instanceof Error ? e.message : String(e);
        const retryable = !(e instanceof ReasoningHttpError) || e.retryable;
        if (!retryable || this.retriesLeft <= 0 || !this.breaker.allow() || a === attempts - 1) break;
        this.retriesLeft--;
      }
    }
    return this.degraded(task, `${this.primary.name} unavailable: ${this.lastFailure ?? "unknown error"}`);
  }

  private async degraded(task: ReasoningTask, why: string): Promise<ReasoningOutput> {
    const out = await this.fallback.reason(task);
    return { ...out, adapter: `${this.fallback.name} (degraded: ${why})` };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReasoningHttpError(`timed out after ${ms} ms`, null, true)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}
