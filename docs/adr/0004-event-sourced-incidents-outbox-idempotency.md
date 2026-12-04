# ADR 0004: Event-sourced incidents, a transactional outbox and shared idempotency keys in Postgres

Status: accepted. Date: 2026-12-03.

## Context

Judges must be able to:

- Replay an incident step by step, including the agent's trajectory.
- See every human decision with person, role, time and rationale.
- Submit the same action twice and see one effect, with the replay recorded rather than dropped.
- Kill one of two API instances mid-incident, and see a replayed action still applied exactly once (R17).

An incident also has strict rules. RESOLVED is reachable only after a recorded verification. A refused transition must leave a trace.

A row that is updated in place cannot answer "what did we know at 02:09?". Two API instances with in-memory state would each apply the action once.

## Decision

1. **The incident is an append-only event stream.** The lifecycle is a State machine in `packages/core/src/lifecycle/machine.ts`.
   - `dispatch(state, command, actor, ctx)` returns new events or a typed refusal (`INVALID_TRANSITION`, `HUMAN_REQUIRED`, `VERIFICATION_REQUIRED` and others). It never mutates state.
   - `fold(events)` rebuilds the state. `apply` folds one event.
   - Refusals that matter are themselves recorded as `transition_refused` events.
2. **Postgres stores the stream**, in `packages/adapters/src/db/migrations/002_incidents.sql` and `db/incidentStore.ts`.
   - `incident_events` has a per-incident version and a trigger that refuses UPDATE and DELETE.
   - Appends use optimistic concurrency (`expectedVersion`). A stale writer gets `ConcurrencyError` and writes nothing.
   - The `incidents` table is a projection (CQRS). It is rebuilt from the stream by `rebuildProjections()`, so it can be thrown away.
   - Agent trajectory steps are stored as `agent_step` events on the same stream. They are not folded into lifecycle state.
3. **Transactional outbox.** A notifying event is written to `outbox` in the same transaction as the event, with a dedupe key `notify:<event id>`. A message is never lost (same transaction) and never duplicated (unique key).
   - The worker (`apps/worker/src/index.ts`) runs as a separate process. It claims due messages with `FOR UPDATE SKIP LOCKED` (`PgOutbox.drain`) and writes each effect in the claiming transaction. Effects are a `notifications` row, or the next step of a delayed Git saga.
   - A failed delivery rolls back its own effect and retries after 5, 10, 20 and 40 s. After 5 attempts the message is parked.
   - The worker writes a heartbeat every loop. That heartbeat is the input of the dead-man's switch.
4. **Idempotency keys live in the shared store.** `executeOnce` (`packages/core/src/remediation/idempotency.ts`) does three things:
   - It reserves the key with `putIfAbsent` before running the side effect.
   - It stores the outcome with `complete`.
   - It answers a later submission with the stored outcome and records the replay (`action_replayed`).

   The Postgres version (`PgIdempotencyStore`) uses a unique key, so two API instances race safely.
5. **Recovery is verified, not assumed.** `verifyRecovery` (`remediation/verification.ts`) records "cause removed" and "symptom resolved" separately. It requires a hold period. Close is refused without a recorded verification.

## Consequences

- Any past state can be rebuilt: folding the first n events gives the state at that point. `tests/replay/*` checks this for every prefix, after a JSON round trip, and against the real Postgres store.
- Two API instances can serve one incident. `tests/chaos/chaos.test.ts` runs 20 submissions of one action through two connection pools: one effect, 19 recorded replays.
- Audit is free. The event stream is the audit trail, and dashboards are projections of it.
- Scenario M (metastable retry storm) and H (rollback does not restore) are handled honestly. "Cause removed, symptom persists" is a state the incident can be in. It does not close.
- Killing the worker mid-delivery loses nothing. Its transaction dies with it, the row lock is released, and the next worker delivers the message once. This is tested in `tests/chaos/chaos.test.ts` with `pg_terminate_backend`. Two workers racing over 40 messages deliver each one once (`tests/contracts/outbox.contract.test.ts`).
- **Not done yet:** the idempotency record has no lease. An executor killed mid-execute leaves its key `in_progress`, and later submissions get `IN_PROGRESS` forever. This is listed as a todo test.

## Alternatives considered

- **CRUD incident rows plus an audit log table.** Two sources of truth that can disagree. Time travel needs the log anyway.
- **A dedicated event store (EventStoreDB, Kafka).** Another service to run and monitor locally. Postgres already gives transactions across events, outbox and idempotency keys in one commit. That property is what makes the outbox correct.
- **Idempotency in process memory or in nginx sticky sessions.** It breaks when an instance dies, which is exactly the R17 drill.
- **Publish notifications directly after commit.** If the process dies between commit and publish, the message is lost. If it publishes first, a rolled-back transaction leaves a ghost message.
