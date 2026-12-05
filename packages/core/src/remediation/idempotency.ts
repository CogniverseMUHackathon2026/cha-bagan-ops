// R5: Command with idempotency key, precondition, execute, undo. The same key applies the side
// effect once; a replay returns the original outcome and is recorded (never silently dropped).
// Validation order follows Section 12: identifiers → idempotency → (approval, done by the gate) → preconditions.
//
// Leases: a reservation (in_progress) holds a lease. If the executor dies mid-action the lease runs out and a
// later submission with the same key AND the same arguments may take the reservation over (atomically: exactly
// one claimant wins) and run the action; the takeover is recorded as a `lease_recovered` replay entry. A live
// lease still answers IN_PROGRESS; different arguments still get IDEMPOTENCY_KEY_REUSED.
//
// Fencing: every reservation carries an owner token (set by putIfAbsent and by takeOverExpired). complete()
// succeeds only for the current owner of an in_progress reservation, so an executor that lost its lease can
// never overwrite the outcome of the executor that took over; it is reported as LEASE_LOST instead. While
// execute() runs, the executor renews its lease every leaseMs/3 (store.renewLease, driven by an injectable
// ticker), so a slow-but-alive executor is never presumed dead. Renewal stops after maxLeaseHoldMs so a hung
// executor still becomes recoverable.

import type { Actor, EventContext, IncidentEvent, Result } from "../lifecycle/types";

export interface ExecutionOutcome {
  /** "accepted": the effect was started asynchronously (a GitOps PR was opened); completion is reported later, never assumed. */
  status: "applied" | "failed" | "accepted";
  detail: string;
  before?: unknown;
  after?: unknown;
}

/** A later submission of the same key. `lease_recovered` marks a submission that took over a dead executor's reservation. */
export interface ReplayEntry {
  atMs: number;
  actor: Actor;
  kind?: "replay" | "lease_recovered";
}

/** Lease length a reservation gets when neither the command nor the store says otherwise. */
export const DEFAULT_IDEMPOTENCY_LEASE_MS = 60_000;

export interface ExecutionRecord {
  idempotencyKey: string;
  actionId: string;
  argsDigest: string;
  state: "in_progress" | "done";
  outcome?: ExecutionOutcome;
  firstAtMs: number;
  actor: Actor;
  replays: ReplayEntry[];
  /** Requested lease for an in_progress reservation (putIfAbsent input; the store's default when absent). */
  leaseMs?: number;
  /** When the in_progress reservation's lease ends, on the store's clock (read back by get). */
  leaseExpiresAtMs?: number;
  /** True when the record is in_progress and its lease has run out: the executor is presumed dead (store's clock). */
  leaseExpired?: boolean;
  /** Fencing token of the executor that currently holds the reservation (putIfAbsent / takeOverExpired). */
  leaseOwner?: string;
}

/** A submission's claim on a reservation whose lease has expired. */
export interface LeaseClaim {
  argsDigest: string;
  atMs: number;
  actor: Actor;
  leaseMs?: number;
  /** Fencing token of the claimant; it becomes the reservation's owner when the claim wins. */
  owner?: string;
}

/** Port: the shared store (Postgres in production, memory in tests). putIfAbsent must be atomic. */
export interface IdempotencyStore {
  /** The store's default lease length (used to pace lease renewal when the command sets none). */
  readonly leaseMs?: number;
  get(key: string): Promise<ExecutionRecord | undefined>;
  putIfAbsent(record: ExecutionRecord): Promise<boolean>;
  /**
   * Records the outcome. Only an in_progress reservation is completed, and when `owner` is given only while
   * that owner still holds it (fencing). Returns false when nothing was completed (the lease was lost);
   * stores that predate fencing may return void, which is treated as success.
   */
  complete(key: string, outcome: ExecutionOutcome, owner?: string): Promise<boolean | void>;
  recordReplay(key: string, replay: ReplayEntry): Promise<void>;
  /**
   * Lease recovery (optional). Atomically take over an in_progress reservation whose lease has expired, only
   * when the args digest matches: renew the lease and append a `lease_recovered` entry to the replays.
   * Exactly one concurrent claimant wins (true); a live lease, a done record or another digest → false.
   */
  takeOverExpired?(key: string, claim: LeaseClaim): Promise<boolean>;
  /**
   * Lease heartbeat (optional): extends the lease of an in_progress reservation still held by `owner`.
   * Returns false when the reservation is done or another claimant owns it (this executor lost its lease).
   */
  renewLease?(key: string, owner: string, leaseMs?: number): Promise<boolean>;
}

/** Calls `tick` every `everyMs` until the returned stop function is called. Injectable for tests. */
export type LeaseTicker = (everyMs: number, tick: () => void) => () => void;

/** Default ticker: a plain interval timer (unref'd where the runtime supports it, so it never keeps a process alive). */
export const intervalLeaseTicker: LeaseTicker = (everyMs, tick) => {
  const t = setInterval(tick, everyMs) as unknown as { unref?: () => void };
  t.unref?.();
  return () => clearInterval(t as unknown as ReturnType<typeof setInterval>);
};

export interface RemediationCommand<W> {
  actionId: string;
  idempotencyKey: string;
  argsDigest: string;
  /** How long the reservation is held before another submission may presume this executor dead. */
  leaseMs?: number;
  /** Stop renewing the lease after this long, so a hung executor becomes recoverable (default 10 × leaseMs). */
  maxLeaseHoldMs?: number;
  precondition(world: W): Promise<Result<void, string>>;
  execute(world: W): Promise<ExecutionOutcome>;
  undo(world: W): Promise<ExecutionOutcome>;
}

export interface ExecuteSuccess {
  outcome: ExecutionOutcome;
  replayed: boolean;
  /** True when this submission took over an expired reservation left by a dead executor and ran the action. */
  leaseRecovered?: boolean;
  events: IncidentEvent[];
}

export interface ExecuteFailure {
  /** LEASE_LOST: this executor ran the action but another executor had taken its reservation over meanwhile. */
  code: "IDEMPOTENCY_KEY_REUSED" | "PRECONDITION_FAILED" | "IN_PROGRESS" | "LEASE_LOST";
  message: string;
  events: IncidentEvent[];
}

export async function executeOnce<W>(
  store: IdempotencyStore,
  cmd: RemediationCommand<W>,
  world: W,
  actor: Actor,
  ctx: EventContext & { incidentId: string; leaseTicker?: LeaseTicker },
): Promise<Result<ExecuteSuccess, ExecuteFailure>> {
  // This submission's fencing token: unique per executeOnce call (made only when it reserves or claims a key).
  let ownerToken: string | undefined;
  const owner = () => (ownerToken ??= `${actor.id}#${ctx.newId()}`);
  const leaseMs = cmd.leaseMs ?? store.leaseMs ?? DEFAULT_IDEMPOTENCY_LEASE_MS;
  const ev = (type: IncidentEvent["type"], payload: Record<string, unknown>): IncidentEvent => ({
    id: ctx.newId(),
    entityId: ctx.incidentId,
    type,
    actor,
    ts: ctx.nowMs,
    payload: { actionId: cmd.actionId, idempotencyKey: cmd.idempotencyKey, ...payload },
  });

  const run = async (recoveredFrom?: ExecutionRecord): Promise<Result<ExecuteSuccess, ExecuteFailure>> => {
    // Heartbeat: renew the lease while execute() runs, so a slow executor is never mistaken for a dead one.
    let renewalLost = false;
    let stopHeartbeat = () => {};
    if (store.renewLease) {
      const renew = store.renewLease.bind(store);
      const maxHoldMs = cmd.maxLeaseHoldMs ?? leaseMs * 10;
      let heldMs = 0;
      const everyMs = Math.max(1, Math.floor(leaseMs / 3));
      stopHeartbeat = (ctx.leaseTicker ?? intervalLeaseTicker)(everyMs, () => {
        heldMs += everyMs;
        if (renewalLost || heldMs > maxHoldMs) return;
        renew(cmd.idempotencyKey, owner(), leaseMs).then(
          (ok) => {
            if (!ok) renewalLost = true;
          },
          () => {}, // a failed renewal is retried on the next tick; the lease itself is the safety net
        );
      });
    }
    let outcome: ExecutionOutcome;
    try {
      outcome = await cmd.execute(world);
    } catch (e) {
      outcome = { status: "failed", detail: e instanceof Error ? e.message : String(e) };
    } finally {
      stopHeartbeat();
    }
    const completed = await store.complete(cmd.idempotencyKey, outcome, owner());
    if (completed === false) {
      // Fenced: another executor took the reservation over while this one was still working. Its outcome stands;
      // this executor's effect is reported (it may have been applied twice) instead of silently overwriting.
      const reason = `lease lost: another executor took over key ${cmd.idempotencyKey} while this one was still running; this executor's result (${outcome.status}: ${outcome.detail}) was not recorded, and the side effect may have been applied twice — check the target`;
      return {
        ok: false,
        error: {
          code: "LEASE_LOST",
          message: reason,
          events: [ev("action_refused", { reason, leaseLost: true, renewalRefused: renewalLost, status: outcome.status, detail: outcome.detail, before: outcome.before, after: outcome.after })],
        },
      };
    }
    const marker = recoveredFrom
      ? { leaseRecovered: { originalAtMs: recoveredFrom.firstAtMs, originalActor: recoveredFrom.actor.id, leaseExpiredAtMs: recoveredFrom.leaseExpiresAtMs ?? null } }
      : {};
    return {
      ok: true,
      value: {
        outcome,
        replayed: false,
        ...(recoveredFrom ? { leaseRecovered: true } : {}),
        events: [ev(outcome.status === "applied" ? "action_executed" : outcome.status === "accepted" ? "remediation_started" : "action_refused", { before: outcome.before, after: outcome.after, detail: outcome.detail, status: outcome.status, ...marker })],
      },
    };
  };

  // Lease recovery: the reservation's executor is presumed dead. Check the precondition against the world as it
  // is now (the dead attempt may have changed it), then claim the key atomically; only the winner executes.
  // A failed precondition leaves the reservation untouched (still expired, still recoverable) and refuses.
  // Returns undefined when another claimant won: the caller answers as a replay of the live reservation.
  const recover = async (stale: ExecutionRecord): Promise<Result<ExecuteSuccess, ExecuteFailure> | undefined> => {
    const pre = await cmd.precondition(world);
    if (!pre.ok) {
      return { ok: false, error: { code: "PRECONDITION_FAILED", message: pre.error, events: [ev("action_refused", { reason: pre.error, leaseExpired: true })] } };
    }
    const won = await store.takeOverExpired!(cmd.idempotencyKey, { argsDigest: cmd.argsDigest, atMs: ctx.nowMs, actor, leaseMs: cmd.leaseMs, owner: owner() });
    return won ? run(stale) : undefined;
  };

  const replay = async (existing: ExecutionRecord): Promise<Result<ExecuteSuccess, ExecuteFailure>> => {
    if (existing.argsDigest !== cmd.argsDigest) {
      return {
        ok: false,
        error: {
          code: "IDEMPOTENCY_KEY_REUSED",
          message: `Idempotency key ${cmd.idempotencyKey} was already used for different arguments`,
          events: [ev("action_refused", { reason: "idempotency key reused with different arguments" })],
        },
      };
    }
    if (existing.state === "in_progress" && existing.leaseExpired && store.takeOverExpired) {
      const recovered = await recover(existing);
      if (recovered) return recovered;
      // Another submission took the lease first: answer from its (live) reservation below.
      existing = (await store.get(cmd.idempotencyKey)) ?? existing;
    }
    await store.recordReplay(cmd.idempotencyKey, { atMs: ctx.nowMs, actor });
    if (existing.state === "in_progress" || !existing.outcome) {
      return {
        ok: false,
        error: {
          code: "IN_PROGRESS",
          message: `Action ${cmd.actionId} is already running under key ${cmd.idempotencyKey}`,
          events: [ev("action_replayed", { originalAtMs: existing.firstAtMs, state: "in_progress" })],
        },
      };
    }
    return {
      ok: true,
      value: {
        outcome: existing.outcome,
        replayed: true,
        events: [ev("action_replayed", { originalAtMs: existing.firstAtMs, originalOutcome: existing.outcome.status })],
      },
    };
  };

  const existing = await store.get(cmd.idempotencyKey);
  if (existing) return replay(existing);

  const pre = await cmd.precondition(world);
  if (!pre.ok) {
    return { ok: false, error: { code: "PRECONDITION_FAILED", message: pre.error, events: [ev("action_refused", { reason: pre.error })] } };
  }

  const reserved = await store.putIfAbsent({
    idempotencyKey: cmd.idempotencyKey,
    actionId: cmd.actionId,
    argsDigest: cmd.argsDigest,
    state: "in_progress",
    firstAtMs: ctx.nowMs,
    actor,
    replays: [],
    leaseOwner: owner(),
    ...(cmd.leaseMs !== undefined ? { leaseMs: cmd.leaseMs } : {}),
  });
  if (!reserved) {
    // Lost a race with an identical submission: answer as a replay.
    const winner = await store.get(cmd.idempotencyKey);
    if (winner) return replay(winner);
  }

  return run();
}

/**
 * Reference in-memory store (tests, fixture mode). Pure: no I/O. Leases run on the injected clock
 * (wall-clock milliseconds by default), as the Postgres store's leases run on the database clock.
 */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private records = new Map<string, ExecutionRecord>();
  readonly leaseMs: number;
  private readonly clock: () => number;
  constructor(opts: { leaseMs?: number; clock?: () => number } = {}) {
    this.leaseMs = opts.leaseMs ?? DEFAULT_IDEMPOTENCY_LEASE_MS;
    this.clock = opts.clock ?? (() => Date.now());
  }
  async get(key: string) {
    const r = this.records.get(key);
    if (!r) return undefined;
    const leaseExpired = r.state === "in_progress" && r.leaseExpiresAtMs !== undefined && r.leaseExpiresAtMs < this.clock();
    return { ...r, replays: r.replays.map((x) => ({ ...x })), leaseExpired };
  }
  async putIfAbsent(record: ExecutionRecord) {
    if (this.records.has(record.idempotencyKey)) return false;
    const leaseExpiresAtMs = this.clock() + (record.leaseMs ?? this.leaseMs);
    this.records.set(record.idempotencyKey, { ...record, replays: [...record.replays], leaseExpiresAtMs, leaseExpired: false });
    return true;
  }
  async takeOverExpired(key: string, claim: LeaseClaim) {
    // Check-and-set with no await in between: atomic on the single JS thread.
    const r = this.records.get(key);
    const now = this.clock();
    if (!r || r.state !== "in_progress" || r.argsDigest !== claim.argsDigest || r.leaseExpiresAtMs === undefined || r.leaseExpiresAtMs >= now) return false;
    r.leaseExpiresAtMs = now + (claim.leaseMs ?? this.leaseMs);
    r.leaseOwner = claim.owner;
    r.replays.push({ atMs: claim.atMs, actor: claim.actor, kind: "lease_recovered" });
    return true;
  }
  async renewLease(key: string, owner: string, leaseMs?: number) {
    const r = this.records.get(key);
    if (!r || r.state !== "in_progress" || r.leaseOwner !== owner) return false;
    r.leaseExpiresAtMs = this.clock() + (leaseMs ?? this.leaseMs);
    return true;
  }
  async complete(key: string, outcome: ExecutionOutcome, owner?: string) {
    const r = this.records.get(key);
    if (!r || r.state !== "in_progress" || (owner !== undefined && r.leaseOwner !== owner)) return false;
    r.state = "done";
    r.outcome = outcome;
    return true;
  }
  async recordReplay(key: string, replay: ReplayEntry) {
    this.records.get(key)?.replays.push({ ...replay });
  }
}
