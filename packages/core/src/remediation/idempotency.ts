// R5: Command with idempotency key, precondition, execute, undo. The same key applies the side
// effect once; a replay returns the original outcome and is recorded (never silently dropped).
// Validation order follows Section 12: identifiers → idempotency → (approval, done by the gate) → preconditions.

import type { Actor, EventContext, IncidentEvent, Result } from "../lifecycle/types";

export interface ExecutionOutcome {
  status: "applied" | "failed";
  detail: string;
  before?: unknown;
  after?: unknown;
}

export interface ExecutionRecord {
  idempotencyKey: string;
  actionId: string;
  argsDigest: string;
  state: "in_progress" | "done";
  outcome?: ExecutionOutcome;
  firstAtMs: number;
  actor: Actor;
  replays: { atMs: number; actor: Actor }[];
}

/** Port: the shared store (Postgres in production, memory in tests). putIfAbsent must be atomic. */
export interface IdempotencyStore {
  get(key: string): Promise<ExecutionRecord | undefined>;
  putIfAbsent(record: ExecutionRecord): Promise<boolean>;
  complete(key: string, outcome: ExecutionOutcome): Promise<void>;
  recordReplay(key: string, replay: { atMs: number; actor: Actor }): Promise<void>;
}

export interface RemediationCommand<W> {
  actionId: string;
  idempotencyKey: string;
  argsDigest: string;
  precondition(world: W): Promise<Result<void, string>>;
  execute(world: W): Promise<ExecutionOutcome>;
  undo(world: W): Promise<ExecutionOutcome>;
}

export interface ExecuteSuccess {
  outcome: ExecutionOutcome;
  replayed: boolean;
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
  });
  if (!reserved) {
    // Lost a race with an identical submission: answer as a replay.
    const winner = await store.get(cmd.idempotencyKey);
    if (winner) return replay(winner);
  }

  let outcome: ExecutionOutcome;
  try {
    outcome = await cmd.execute(world);
  } catch (e) {
    outcome = { status: "failed", detail: e instanceof Error ? e.message : String(e) };
  }
  await store.complete(cmd.idempotencyKey, outcome);
  return {
    ok: true,
    value: {
      outcome,
      replayed: false,
      events: [ev(outcome.status === "applied" ? "action_executed" : "action_refused", { before: outcome.before, after: outcome.after, detail: outcome.detail, status: outcome.status })],
    },
  };
}

/** Reference in-memory store (tests, fixture mode). Pure: no I/O. */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private records = new Map<string, ExecutionRecord>();
  async get(key: string) {
    const r = this.records.get(key);
    return r ? { ...r, replays: [...r.replays] } : undefined;
  }
  async putIfAbsent(record: ExecutionRecord) {
    if (this.records.has(record.idempotencyKey)) return false;
    this.records.set(record.idempotencyKey, { ...record, replays: [...record.replays] });
    return true;
  }
  async complete(key: string, outcome: ExecutionOutcome) {
    const r = this.records.get(key);
    if (r) {
      r.state = "done";
      r.outcome = outcome;
    }
  }
  async recordReplay(key: string, replay: { atMs: number; actor: Actor }) {
    this.records.get(key)?.replays.push(replay);
  }
}
