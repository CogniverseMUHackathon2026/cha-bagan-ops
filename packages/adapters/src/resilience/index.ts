// Generic resilience for every outbound adapter (Section 19: Circuit Breaker, Bulkhead, Retry Budget).
// Framework-free: plain timers and fetch. The reasoning adapter keeps its own breaker in
// reasoning/resilient.ts; this module is the general form used by the telemetry adapters.

import type { Clock } from "@ops/core";

const systemClock: Clock = { now: () => Date.now() };

export type HttpBreakerState = "closed" | "open" | "half_open";

/** Opens after `failureThreshold` consecutive failures; after `cooldownMs` lets one trial call through. */
export class Breaker {
  private failures = 0;
  private openedAtMs = 0;
  private trialInFlight = false;
  state: HttpBreakerState = "closed";
  lastError?: string;

  constructor(
    readonly name: string,
    private readonly clock: Clock = systemClock,
    private readonly failureThreshold = 3,
    private readonly cooldownMs = 15_000,
  ) {}

  allow(): boolean {
    if (this.state === "open" && this.clock.now() - this.openedAtMs >= this.cooldownMs) {
      this.state = "half_open";
      this.trialInFlight = false;
    }
    if (this.state === "half_open") {
      if (this.trialInFlight) return false;
      this.trialInFlight = true;
      return true;
    }
    return this.state === "closed";
  }

  success() {
    this.failures = 0;
    this.trialInFlight = false;
    this.state = "closed";
  }

  /**
   * Returns a half-open trial slot without a verdict (the call never reached the dependency, e.g. the
   * bulkhead rejected it). Without this the breaker would wait forever for a trial that never ran.
   */
  release() {
    this.trialInFlight = false;
  }

  failure(err?: string) {
    this.failures++;
    this.trialInFlight = false;
    this.lastError = err;
    if (this.state === "half_open" || this.failures >= this.failureThreshold) {
      this.state = "open";
      this.openedAtMs = this.clock.now();
    }
  }

  /** Milliseconds until a half-open trial is allowed (0 when not open). */
  retryInMs(): number {
    return this.state === "open" ? Math.max(0, this.cooldownMs - (this.clock.now() - this.openedAtMs)) : 0;
  }

  snapshot() {
    return { name: this.name, state: this.state, failures: this.failures, lastError: this.lastError, retryInMs: this.retryInMs() };
  }
}

export class BulkheadFullError extends Error {
  constructor(name: string) {
    super(`${name}: bulkhead full (too many concurrent calls queued)`);
  }
}

/** Caps concurrent calls to one dependency, with a bounded wait queue; excess calls fail fast. */
export class Bulkhead {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(readonly name: string, private readonly maxConcurrent = 4, private readonly maxQueue = 32) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      if (this.queue.length >= this.maxQueue) throw new BulkheadFullError(this.name);
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }

  snapshot() {
    return { name: this.name, active: this.active, queued: this.queue.length, maxConcurrent: this.maxConcurrent };
  }
}

/**
 * Retry budget: retries may be at most `ratio` of recent first attempts (plus a small floor), over a
 * sliding window. An outage therefore cannot multiply load on the dependency.
 */
export class RetryBudget {
  private attempts: number[] = [];
  private retries: number[] = [];

  constructor(
    private readonly clock: Clock = systemClock,
    private readonly ratio = 0.2,
    private readonly minPerWindow = 3,
    private readonly windowMs = 60_000,
  ) {}

  private trim() {
    const cutoff = this.clock.now() - this.windowMs;
    this.attempts = this.attempts.filter((t) => t >= cutoff);
    this.retries = this.retries.filter((t) => t >= cutoff);
  }

  recordAttempt() {
    this.attempts.push(this.clock.now());
  }

  /** Spends one retry token if the budget allows it. */
  tryRetry(): boolean {
    this.trim();
    const allowed = Math.max(this.minPerWindow, Math.floor(this.attempts.length * this.ratio));
    if (this.retries.length >= allowed) return false;
    this.retries.push(this.clock.now());
    return true;
  }

  snapshot() {
    this.trim();
    return { attempts: this.attempts.length, retries: this.retries.length };
  }
}

export class RateBudgetExceededError extends Error {}

/** Bounded query load: at most `maxPerWindow` calls per sliding window (the platform must not become load). */
export class RateBudget {
  private calls: number[] = [];
  constructor(
    readonly name: string,
    private readonly maxPerWindow = 120,
    private readonly windowMs = 60_000,
    private readonly clock: Clock = systemClock,
  ) {}

  take(): boolean {
    const cutoff = this.clock.now() - this.windowMs;
    this.calls = this.calls.filter((t) => t >= cutoff);
    if (this.calls.length >= this.maxPerWindow) return false;
    this.calls.push(this.clock.now());
    return true;
  }

  snapshot() {
    const cutoff = this.clock.now() - this.windowMs;
    return { name: this.name, used: this.calls.filter((t) => t >= cutoff).length, max: this.maxPerWindow, windowMs: this.windowMs };
  }
}

export class HttpCallError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryable: boolean,
    readonly kind: "timeout" | "network" | "http" | "circuit_open" | "bulkhead_full" | "rate_budget",
  ) {
    super(message);
  }
}

export interface ResilientHttpOptions {
  clock?: Clock;
  timeoutMs?: number;
  retriesPerCall?: number;
  failureThreshold?: number;
  cooldownMs?: number;
  maxConcurrent?: number;
  maxQueue?: number;
  /** Max calls per minute to this dependency. */
  maxCallsPerMinute?: number;
  fetchImpl?: typeof fetch;
}

/** One outbound HTTP dependency wrapped in breaker + bulkhead + retry budget + timeout + rate budget. */
export class ResilientHttp {
  readonly breaker: Breaker;
  readonly bulkhead: Bulkhead;
  readonly retryBudget: RetryBudget;
  readonly rateBudget: RateBudget;
  private readonly fetchImpl: typeof fetch;

  constructor(readonly name: string, private readonly opts: ResilientHttpOptions = {}) {
    const clock = opts.clock ?? systemClock;
    this.breaker = new Breaker(name, clock, opts.failureThreshold ?? 3, opts.cooldownMs ?? 15_000);
    this.bulkhead = new Bulkhead(name, opts.maxConcurrent ?? 4, opts.maxQueue ?? 32);
    this.retryBudget = new RetryBudget(clock);
    this.rateBudget = new RateBudget(name, opts.maxCallsPerMinute ?? 240, 60_000, clock);
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async request(url: string, init: RequestInit = {}): Promise<Response> {
    if (!this.rateBudget.take()) {
      throw new HttpCallError(`${this.name}: query budget exhausted (bounded query load)`, null, false, "rate_budget");
    }
    if (!this.breaker.allow()) {
      throw new HttpCallError(
        `${this.name}: circuit open (${this.breaker.lastError ?? "recent failures"}); retry in ${Math.ceil(this.breaker.retryInMs() / 1000)} s`,
        null,
        false,
        "circuit_open",
      );
    }
    const attempts = 1 + (this.opts.retriesPerCall ?? 1);
    let last: HttpCallError | undefined;
    for (let a = 0; a < attempts; a++) {
      if (a === 0) this.retryBudget.recordAttempt();
      else if (!this.retryBudget.tryRetry() || !this.breaker.allow()) break;
      try {
        const res = await this.bulkhead.run(() => this.once(url, init));
        this.breaker.success();
        return res;
      } catch (e) {
        if (e instanceof BulkheadFullError) {
          // The call never reached the dependency: no verdict, but a half-open trial slot must be returned.
          this.breaker.release();
          throw new HttpCallError(e.message, null, false, "bulkhead_full");
        }
        last = e instanceof HttpCallError ? e : new HttpCallError(String(e), null, true, "network");
        // A non-retryable HTTP answer (4xx) means the dependency is up and answered: a success for the
        // breaker (it also ends a half-open trial). Timeouts, network errors, 429 and 5xx are failures.
        if (last.kind === "http" && !last.retryable) this.breaker.success();
        else this.breaker.failure(last.message);
        if (!last.retryable) break;
      }
    }
    throw last ?? new HttpCallError(`${this.name}: request failed`, null, false, "network");
  }

  private async once(url: string, init: RequestInit): Promise<Response> {
    const ctrl = new AbortController();
    const timeoutMs = this.opts.timeoutMs ?? 5_000;
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(url, { ...init, signal: ctrl.signal });
      if (!res.ok) {
        const body = (await res.text().catch(() => "")).slice(0, 300);
        const retryable = res.status === 429 || res.status >= 500;
        throw new HttpCallError(`${this.name}: HTTP ${res.status} ${body}`, res.status, retryable, "http");
      }
      return res;
    } catch (e) {
      if (e instanceof HttpCallError) throw e;
      if (ctrl.signal.aborted) throw new HttpCallError(`${this.name}: timed out after ${timeoutMs} ms`, null, true, "timeout");
      const cause = (e as { cause?: { code?: string } })?.cause?.code;
      throw new HttpCallError(`${this.name}: ${cause ?? (e instanceof Error ? e.message : String(e))}`, null, true, "network");
    } finally {
      clearTimeout(timer);
    }
  }

  snapshot() {
    return {
      name: this.name,
      breaker: this.breaker.snapshot(),
      bulkhead: this.bulkhead.snapshot(),
      retryBudget: this.retryBudget.snapshot(),
      rateBudget: this.rateBudget.snapshot(),
    };
  }
}
