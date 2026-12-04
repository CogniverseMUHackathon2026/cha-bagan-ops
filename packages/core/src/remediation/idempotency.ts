// R5: Command with idempotency key, precondition, execute, undo. The same key applies the side
// effect once; a replay returns the original outcome and is recorded (never silently dropped).
// Validation order follows Section 12: identifiers → idempotency → (approval, done by the gate) → preconditions.
//
// Leases: a reservation (in_progress) holds a lease. If the executor dies mid-action the lease runs out and a
// later submission with the same key AND the same arguments may take the reservation over (atomically: exactly
// one claimant wins) and run the action; the takeover is recorded as a `lease_recovered` replay entry. A live
// lease still answers IN_PROGRESS; different arguments still get IDEMPOTENCY_KEY_REUSED.

import type { Actor, EventContext, IncidentEvent, Result } from "../lifecycle/types";

export interface ExecutionOutcome {
  status: "applied" | "failed";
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
}

/** A submission's claim on a reservation whose lease has expired. */
export interface LeaseClaim {
  argsDigest: string;
  atMs: number;
  actor: Actor;
  leaseMs?: number;
}

/** Port: the shared store (Postgres in production, memory in tests). putIfAbsent must be atomic. */
export interface IdempotencyStore {
  get(key: string): Promise<ExecutionRecord | undefined>;
  putIfAbsent(record: ExecutionRecord): Promise<boolean>;
  complete(key: string, outcome: ExecutionOutcome): Promise<void>;
  recordReplay(key: string, replay: ReplayEntry): Promise<void>;
  /**
   * Lease recovery (optional). Atomically take over an in_progress reservation whose lease has expired, only
   * when the args digest matches: renew the lease and append a `lease_recovered` entry to the replays.
   * Exactly one concurrent claimant wins (true); a live lease, a done record or another digest → false.
   */
  takeOverExpired?(key: string, claim: LeaseClaim): Promise<boolean>;
}

export interface RemediationCommand<W> {
  actionId: string;
  idempotencyKey: string;
  argsDigest: string;
  /** How long the reservation is held before another submission may presume this executor dead. */
  leaseMs?: number;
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
  code: "IDEMPOTENCY_KEY_REUSED" | "PRECONDITION_FAILED" | "IN_PROGRESS";
  message: string;
  events: IncidentEvent[];
}

export async function executeOnce<W>(
  store: IdempotencyStore,
  cmd: RemediationCommand<W>,
  world: W,
  actor: Actor,
  ctx: EventContext & { incidentId: string },
): Promise<Result<ExecuteSuccess, ExecuteFailure>> {
  const ev = (type: IncidentEvent["type"], payload: Record<string, unknown>): IncidentEvent => ({
    id: ctx.newId(),
    entityId: ctx.incidentId,
    type,
    actor,
    ts: ctx.nowMs,
    payload: { actionId: cmd.actionId, idempotencyKey: cmd.idempotencyKey, ...payload },
  });

  const run = async (recoveredFrom?: ExecutionRecord): Promise<Result<ExecuteSuccess, ExecuteFailure>> => {
    let outcome: ExecutionOutcome;
    try {
      outcome = await cmd.execute(world);
    } catch (e) {
      outcome = { status: "failed", detail: e instanceof Error ? e.message : String(e) };
    }
    await store.complete(cmd.idempotencyKey, outcome);
    const marker = recoveredFrom
      ? { leaseRecovered: { originalAtMs: recoveredFrom.firstAtMs, originalActor: recoveredFrom.actor.id, leaseExpiredAtMs: recoveredFrom.leaseExpiresAtMs ?? null } }
      : {};
    return {
      ok: true,
      value: {
        outcome,
        replayed: false,
        ...(recoveredFrom ? { leaseRecovered: true } : {}),
        events: [ev(outcome.status === "applied" ? "action_executed" : "action_refused", { before: outcome.before, after: outcome.after, detail: outcome.detail, status: outcome.status, ...marker })],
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
    const won = await store.takeOverExpired!(cmd.idempotencyKey, { argsDigest: cmd.argsDigest, atMs: ctx.nowMs, actor, leaseMs: cmd.leaseMs });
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
  private readonly leaseMs: number;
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
    r.replays.push({ atMs: claim.atMs, actor: claim.actor, kind: "lease_recovered" });
    return true;
  }
  async complete(key: string, outcome: ExecutionOutcome) {
    const r = this.records.get(key);
    if (r) {
      r.state = "done";
      r.outcome = outcome;
    }
  }
  async recordReplay(key: string, replay: ReplayEntry) {
    this.records.get(key)?.replays.push({ ...replay });
  }
}
