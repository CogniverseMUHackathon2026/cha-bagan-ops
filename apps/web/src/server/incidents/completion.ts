// Step 7 of executeAction: record an execution's outcome on the incident (lifecycle events + outbox, one transaction),
// retried on a concurrent append (the effect itself is already keyed in idempotency_keys and is never re-run here).
//
// Also used to recover a lost completion (R17, "killed after the effect, before the incident is updated"): an instance
// that dies after the idempotency record is DONE with an applied outcome but before this append leaves the incident in
// EXECUTING with no action_executed. A replay of the same key then completes it from the RECORDED outcome, once.

import { dispatch, fold, type Actor, type ExecutionOutcome, type IncidentEvent, type IncidentState, type LifecycleCommand } from "@ops/core";
import { ConcurrencyError, newEventId, type AppendOptions, type IncidentRow } from "@ops/adapters/src/db/incidentStore";

/** What the recorder needs of a loaded incident (the API's Loaded, or the event store's load + a clock). */
export interface CompletionSnapshot {
  row: IncidentRow;
  events: IncidentEvent[];
  state: IncidentState;
  nowMs: number;
}

export interface CompletionSpec {
  incidentId: string;
  /** The client's idempotency key (unscoped), as recorded on the events. */
  key: string;
  action: { id: string; level: string; title: string };
  actor: Actor;
  /** Who records a failure's escalation (the platform). */
  platform: Actor;
  outcome: ExecutionOutcome;
  /** Commands that must run first while the incident is still PLANNING (execute_auto for an autonomous action). */
  pre: [LifecycleCommand, Actor][];
  /** The executor's events for a failed outcome (action_refused), recorded before the escalation. */
  failureEvents: IncidentEvent[];
  /** Merged into the action_executed payload. */
  executed: Record<string, unknown>;
  outbox: AppendOptions["outbox"];
}

export interface CompletionStore {
  append(incidentId: string, events: IncidentEvent[], opts?: AppendOptions): Promise<IncidentRow>;
}

const run = (s: IncidentState, c: LifecycleCommand, who: Actor, nowMs: number) => dispatch(s, c, who, { newId: newEventId, nowMs });

/** The lifecycle events that record `spec.outcome` on `cur` (what is no longer valid is skipped, never forced). */
export function completionEvents(cur: CompletionSnapshot, spec: CompletionSpec, withPre: boolean): IncidentEvent[] {
  const { action, actor, outcome } = spec;
  const steps: [LifecycleCommand, Actor][] = [...(withPre ? spec.pre : [])];
  let extra: IncidentEvent[] = [];
  if (action.level === "escalate") {
    steps.push([{ kind: "escalate", reason: `${actor.id} ran ${action.id}: ${action.title}` }, actor]);
  } else if (outcome.status === "applied") {
    steps.push([{ kind: "complete_execution", actionId: action.id, before: outcome.before, after: outcome.after }, actor]);
  } else {
    extra = spec.failureEvents;
    steps.push([{ kind: "escalate", reason: `Remediation ${action.id} failed: ${outcome.detail}` }, spec.platform]);
  }
  const events: IncidentEvent[] = [...extra];
  let s = fold(spec.incidentId, [...cur.state.events, ...events]);
  for (const [c, who] of steps) {
    const r = run(s, c, who, cur.nowMs);
    if (!r.ok) break; // the effect is recorded in idempotency_keys; the lifecycle reflects what is still valid
    events.push(...r.value);
    s = fold(spec.incidentId, [...s.events, ...r.value]);
  }
  const executed = events.find((e) => e.type === "action_executed");
  if (executed) Object.assign(executed.payload, spec.executed);
  return events;
}

/**
 * Appends the completion with optimistic concurrency, reloading and recomputing on a concurrent append (up to 3 retries).
 * `lead` events (e.g. action_replayed) go first in the same append. With `stillNeeded`, each attempt first asks whether
 * the completion is still missing on the latest state: when it is not (another retry recorded it, or the incident moved
 * on), only `lead` is appended and `recorded` is false, so two concurrent recoveries complete the incident once.
 */
export async function appendCompletion(
  store: CompletionStore,
  first: CompletionSnapshot,
  reload: () => Promise<CompletionSnapshot>,
  spec: CompletionSpec,
  opts: { lead?: IncidentEvent[]; stillNeeded?: (cur: CompletionSnapshot) => boolean } = {},
): Promise<{ row: IncidentRow; recorded: boolean }> {
  const lead = opts.lead ?? [];
  for (let attempt = 0; ; attempt++) {
    const cur = attempt === 0 ? first : await reload();
    if (opts.stillNeeded && !opts.stillNeeded(cur)) {
      return { row: lead.length ? await store.append(spec.incidentId, lead) : cur.row, recorded: false };
    }
    const events = [...lead, ...completionEvents({ ...cur, state: fold(spec.incidentId, [...cur.state.events, ...lead]) }, spec, attempt === 0 || cur.state.status === "PLANNING")];
    try {
      const row = await store.append(spec.incidentId, events, { expectedVersion: cur.row.version, outbox: spec.outbox });
      return { row, recorded: true };
    } catch (e) {
      if (e instanceof ConcurrencyError && attempt < 3) continue;
      throw e;
    }
  }
}

/**
 * Whether a replayed record's outcome may have its completion recovered: only an applied, non-escalation action of the
 * current plan. A GitOps "accepted" outcome never is (its completion comes from the controller's sync, via the driver),
 * nor a failed one (nothing to complete).
 */
export function recoverableOutcome(outcome: ExecutionOutcome | undefined, o: { level: string; route: string; planCurrent: boolean }): outcome is ExecutionOutcome {
  return !!outcome && outcome.status === "applied" && o.level !== "escalate" && o.route !== "gitops" && o.planCurrent;
}

/**
 * True while an applied execution of `actionId` is missing from the incident: it is still EXECUTING (or PLANNING, when
 * the autonomous execute_auto was lost with it) and no action_executed for the action was ever recorded.
 */
export function completionMissing(cur: CompletionSnapshot, actionId: string, allowPlanning: boolean): boolean {
  if (cur.state.status !== "EXECUTING" && !(allowPlanning && cur.state.status === "PLANNING")) return false;
  return !cur.events.some((e) => e.type === "action_executed" && (e.payload as Record<string, unknown>).actionId === actionId);
}
