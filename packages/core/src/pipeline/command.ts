// The IncidentCommand driving port's handler (Command pattern) and an in-memory CommandBus.
// The decision is a small chain in the Section 12 validation order, all pure:
//   1. validation   — the command is for this incident
//   2. idempotency  — same key + same command → the original result (nothing appended twice); same key + other command → refused
//   3. safety chain — for commands that move an action (request_approval, approve, execute_auto): runSafetyChain, unchanged
//   4. lifecycle    — the State machine's dispatch(), unchanged; invalid transitions are refused by construction
// It returns the events to append (or the refusal events to record). Persistence belongs to the bus.

import { dispatch, fold, makeEvent, type IncidentState, type LifecycleCommand } from "../lifecycle/machine";
import type { Actor, IncidentEvent } from "../lifecycle/types";
import type {
  Clock,
  CommandBus,
  IncidentCommand,
  IncidentCommandContext,
  IncidentCommandHandler,
  IncidentCommandRefusal,
  IncidentCommandResult,
} from "../ports";
import { digestOf } from "../remediation/types";
import { runSafetyChain } from "../safety/chain";
import { DEFAULT_GUARDS } from "../safety/guards";
import type { ApprovalGrant, GateDecision, Guard, SafetyContext } from "../safety/types";

export const COMMAND_PLATFORM_ACTOR: Actor = { id: "platform", role: "platform", kind: "system" };

/** Commands that move an action and therefore pass the safety chain first. */
export const GATED_COMMANDS = new Set<IncidentCommand["kind"]>(["request_approval", "approve", "execute_auto"]);

/** The lifecycle command a port-level command carries. */
export function lifecycleCommandOf(cmd: IncidentCommand): LifecycleCommand {
  return { kind: cmd.kind, ...cmd.payload } as LifecycleCommand;
}

/** What an idempotency key is bound to: the command, its incident, its arguments and who sent it. */
export function commandDigest(cmd: IncidentCommand): string {
  return digestOf({ kind: cmd.kind, incidentId: cmd.incidentId, actor: { id: cmd.actor.id, role: cmd.actor.role, kind: cmd.actor.kind }, payload: cmd.payload });
}

export interface PriorCommand {
  digest: string;
  result: IncidentCommandResult;
}

function refuse(
  state: IncidentState,
  cmd: IncidentCommand,
  refusal: IncidentCommandRefusal,
  events: IncidentEvent[] = [],
  gate?: GateDecision,
): IncidentCommandResult {
  const after = events.length ? fold(state.id, [...state.events, ...events]).status : state.status;
  return {
    ok: false,
    incidentId: state.id,
    command: cmd.kind,
    events,
    statusBefore: state.status,
    statusAfter: after,
    refusal,
    ...(gate ? { gate } : {}),
    ...(cmd.idempotencyKey ? { idempotencyKey: cmd.idempotencyKey } : {}),
  };
}

/**
 * Decide one command against the current state. Pure: same state, command and context → same result. `guards` is the
 * safety chain (default DEFAULT_GUARDS; the app's gate is guardsWithRegressionPrediction()).
 */
export function decideIncidentCommand(state: IncidentState, cmd: IncidentCommand, ctx: IncidentCommandContext, prior?: PriorCommand, guards: Guard[] = DEFAULT_GUARDS): IncidentCommandResult {
  // 1. validation
  if (cmd.incidentId !== state.id) {
    return refuse(state, cmd, { code: "INCIDENT_MISMATCH", by: "validation", message: `Command is for ${cmd.incidentId}, not ${state.id}` });
  }

  // 2. idempotency
  if (cmd.idempotencyKey && prior) {
    if (prior.digest !== commandDigest(cmd)) {
      return refuse(state, cmd, {
        code: "IDEMPOTENCY_KEY_REUSED",
        by: "idempotency",
        message: `Idempotency key "${cmd.idempotencyKey}" was already used for a different command (${prior.result.command}); use a new key`,
      });
    }
    return { ...prior.result, events: [], replayed: true, statusBefore: state.status, statusAfter: state.status };
  }

  // 3. safety chain for commands that move an action
  let gate: GateDecision | undefined;
  let safety: SafetyContext | null = null;
  if (GATED_COMMANDS.has(cmd.kind) && ctx.safetyFor) {
    const actionId = (cmd.payload as { actionId: string }).actionId;
    safety = ctx.safetyFor(actionId);
    if (!safety) return refuse(state, cmd, { code: "ACTION_NOT_FOUND", by: "validation", message: `Action ${actionId} is not in the current plan` });
    if (cmd.kind === "approve") {
      // Evaluate this person's grant, bound to the exact arguments: the approval guard decides whether it counts.
      const grant: ApprovalGrant = { actionId, argsDigest: safety.argsDigest, approvedBy: cmd.actor.id, role: cmd.actor.role, approverKind: cmd.actor.kind, atMs: ctx.events.nowMs };
      safety = { ...safety, approval: grant };
    }
    gate = runSafetyChain(safety, guards);
    const approvalVerdict = gate.trace.find((t) => t.guardId === "approval");
    if (cmd.kind === "approve" && (approvalVerdict?.facts?.refusal === "role_mismatch" || approvalVerdict?.facts?.refusal === "not_human")) {
      return refuse(state, cmd, { code: "ROLE_REQUIRED", by: "safety", guard: "approval", message: approvalVerdict.reason }, [], gate);
    }
    if (gate.outcome === "refused") {
      const recorded: IncidentEvent[] = [];
      if (cmd.kind === "execute_auto") {
        // An attempted action that the chain refuses is recorded (and escalated when the guard says a human owns it).
        recorded.push(
          makeEvent(ctx.events, state.id, "action_refused", cmd.actor, {
            actionId,
            code: "GUARD_REFUSED",
            reason: gate.summary,
            blockedBy: gate.blockedBy ?? null,
            heldBy: gate.heldBy,
            ...(cmd.idempotencyKey ? { idempotencyKey: cmd.idempotencyKey } : {}),
          }),
        );
        if (gate.escalate) {
          const esc = dispatch(fold(state.id, [...state.events, ...recorded]), { kind: "escalate", reason: gate.summary }, COMMAND_PLATFORM_ACTOR, ctx.events);
          if (esc.ok) recorded.push(...esc.value);
        }
      }
      return refuse(state, cmd, { code: "GUARD_REFUSED", by: "safety", guard: gate.blockedBy, message: gate.summary }, recorded, gate);
    }
    if (cmd.kind === "execute_auto" && gate.outcome === "requires_approval") {
      return refuse(
        state,
        cmd,
        { code: "APPROVAL_REQUIRED", by: "safety", guard: gate.heldBy[0], message: `Action ${actionId} needs approval from a ${gate.approverRole}: ${gate.summary}` },
        [],
        gate,
      );
    }
  }

  // 4. the State machine
  const r = dispatch(state, lifecycleCommandOf(cmd), cmd.actor, ctx.events);
  if (!r.ok) {
    return refuse(state, cmd, { code: r.error.code, by: "lifecycle", message: r.error.message }, r.error.recorded, gate);
  }
  if (safety) {
    // Bind approval requests and decisions to the exact arguments (what approvalGrantFor reads back).
    for (const e of r.value) if (e.type === "approval_requested" || e.type === "approval_decided") Object.assign(e.payload, { argsDigest: safety.argsDigest });
  }
  return {
    ok: true,
    incidentId: state.id,
    command: cmd.kind,
    events: r.value,
    statusBefore: state.status,
    statusAfter: fold(state.id, [...state.events, ...r.value]).status,
    ...(gate ? { gate } : {}),
    ...(cmd.idempotencyKey ? { idempotencyKey: cmd.idempotencyKey } : {}),
  };
}

/** The handler behind the IncidentCommand port. */
export class IncidentCommandDispatcher implements IncidentCommandHandler {
  constructor(
    private readonly priorFor: (incidentId: string, key: string) => PriorCommand | undefined = () => undefined,
    private readonly guards: Guard[] = DEFAULT_GUARDS,
  ) {}

  handle(state: IncidentState, command: IncidentCommand, ctx: IncidentCommandContext): IncidentCommandResult {
    const prior = command.idempotencyKey ? this.priorFor(command.incidentId, command.idempotencyKey) : undefined;
    return decideIncidentCommand(state, command, ctx, prior, this.guards);
  }
}

export interface InMemoryCommandBusOptions {
  clock: Clock;
  newId?: () => string;
  /** Safety context for an action of an incident (from the current plan and analysis); omit to skip the safety chain. */
  safetyFor?: (incidentId: string, actionId: string, state: IncidentState) => SafetyContext | null;
  /** The safety chain's guards. Default DEFAULT_GUARDS; pass guardsWithRegressionPrediction() for the app's gate. */
  guards?: Guard[];
}

/**
 * Reference CommandBus: event streams and idempotency records in memory (the Postgres bus keeps both in the shared
 * store, R17). Dispatch is synchronous between load and append, so two commands never interleave on one incident.
 * Subscribers (Observer) receive every appended event; a throwing subscriber never undoes a command.
 */
export class InMemoryCommandBus implements CommandBus {
  private readonly streams = new Map<string, IncidentEvent[]>();
  private readonly keys = new Map<string, PriorCommand>();
  private readonly subscribers: ((events: IncidentEvent[]) => void)[] = [];
  private readonly handler: IncidentCommandDispatcher;
  private seq = 0;
  private readonly newId: () => string;

  constructor(private readonly opts: InMemoryCommandBusOptions) {
    this.newId = opts.newId ?? (() => `CMD-EV-${String(++this.seq).padStart(5, "0")}`);
    this.handler = new IncidentCommandDispatcher((incidentId, key) => this.keys.get(`${incidentId}:${key}`), opts.guards);
  }

  /** Start a stream (e.g. with the events of detect()). */
  open(incidentId: string, events: IncidentEvent[] = []): void {
    if (this.streams.has(incidentId)) throw new Error(`${incidentId} already exists`);
    this.streams.set(incidentId, [...events]);
    if (events.length) this.publish(events);
  }

  state(incidentId: string): IncidentState | null {
    const s = this.streams.get(incidentId);
    return s ? fold(incidentId, s) : null;
  }

  events(incidentId: string): IncidentEvent[] {
    return [...(this.streams.get(incidentId) ?? [])];
  }

  subscribe(fn: (events: IncidentEvent[]) => void): () => void {
    this.subscribers.push(fn);
    return () => {
      const i = this.subscribers.indexOf(fn);
      if (i >= 0) this.subscribers.splice(i, 1);
    };
  }

  async dispatch(command: IncidentCommand): Promise<IncidentCommandResult> {
    const stream = this.streams.get(command.incidentId);
    if (!stream) {
      return {
        ok: false,
        incidentId: command.incidentId,
        command: command.kind,
        events: [],
        statusBefore: "DETECTED",
        statusAfter: "DETECTED",
        refusal: { code: "INCIDENT_NOT_FOUND", by: "validation", message: `Incident ${command.incidentId} was not found` },
      };
    }
    const state = fold(command.incidentId, stream);
    const result = this.handler.handle(state, command, {
      events: { newId: this.newId, nowMs: this.opts.clock.now() },
      safetyFor: this.opts.safetyFor ? (actionId) => this.opts.safetyFor!(command.incidentId, actionId, state) : undefined,
    });
    if (result.events.length) {
      stream.push(...result.events);
      this.publish(result.events);
    }
    if (command.idempotencyKey && !result.replayed && result.refusal?.code !== "IDEMPOTENCY_KEY_REUSED") {
      this.keys.set(`${command.incidentId}:${command.idempotencyKey}`, { digest: commandDigest(command), result });
    }
    return result;
  }

  private publish(events: IncidentEvent[]) {
    for (const fn of this.subscribers) {
      try {
        fn(events);
      } catch {
        // Observer: a subscriber failure never changes the command's outcome.
      }
    }
  }
}
