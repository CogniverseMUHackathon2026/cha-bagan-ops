// Postgres adapters for incidents (Event Sourcing + CQRS), idempotency keys, the transactional outbox,
// platform settings and the worker heartbeat.
//
// - incident_events is the source of truth: append-only, one row per event, per-incident `version`.
// - incidents is a projection rebuilt by folding the events with the core's `fold` on every append.
// - Every append writes, in ONE transaction: the events, the projection, the history_events audit rows,
//   any extra rows (plans) and the outbox messages (notifications, queued saga steps).
// - Optimistic concurrency: append(expectedVersion) fails with ConcurrencyError if someone else appended first.

import { randomUUID } from "node:crypto";
import {
  fold,
  type Actor,
  type AutonomyLevel,
  DEFAULT_IDEMPOTENCY_LEASE_MS,
  type ExecutionOutcome,
  type LeaseClaim,
  type ReplayEntry,
  type ExecutionRecord,
  type IdempotencyStore,
  type IncidentEvent,
  type IncidentState,
  type RemediationPlan,
} from "@ops/core";
import type { Sql } from "./client";

/* eslint-disable @typescript-eslint/no-explicit-any */

export class ConcurrencyError extends Error {
  constructor(
    public readonly incidentId: string,
    public readonly expected: number,
    public readonly actual: number,
  ) {
    super(`Incident ${incidentId} changed concurrently (expected version ${expected}, found ${actual})`);
  }
}

/** Event types that carry processing/decision state. Agent trajectory and saga progress are recorded but not folded. */
export function isLifecycleEvent(type: string): boolean {
  return !type.startsWith("agent_") && !type.startsWith("saga_");
}

export interface IncidentRow {
  id: string;
  number: number;
  runId: string;
  scenarioId: string;
  service: string | null;
  summary: string;
  status: string;
  severity: string | null;
  severityReason: string | null;
  version: number;
  state: Omit<IncidentState, "events">;
  clockAnchorMs: number;
  wallAnchorMs: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface StoredEvent extends IncidentEvent {
  version: number;
  recordedAtMs: number;
}

export interface OutboxMessage {
  topic: "notification" | "saga_step";
  aggregateId: string;
  dedupeKey?: string;
  payload: Record<string, unknown>;
  /** Delay before a worker may pick it up. */
  delayMs?: number;
}

export interface AppendOptions {
  /** Expected current version; omit for events that do not depend on state (agent trajectory, replays). */
  expectedVersion?: number;
  outbox?: OutboxMessage[];
  plan?: { plan: RemediationPlan; actor: string };
  /** Extra statements run inside the same transaction (e.g. adapter bookkeeping). */
  extra?: (tx: any) => Promise<void>;
}

/** Which events notify someone, and on which channel (dispatched by the worker through the outbox). */
const NOTIFY: Record<string, string> = {
  incident_detected: "oncall",
  cause_attributed: "incident",
  cause_declined: "oncall",
  severity_changed: "incident",
  approval_requested: "approvers",
  approval_decided: "incident",
  action_executed: "incident",
  action_refused: "incident",
  recovery_verified: "incident",
  verification_failed: "oncall",
  incident_escalated: "oncall",
  incident_resolved: "incident",
  incident_reopened: "oncall",
  transition_refused: "incident",
};

function toRow(r: any): IncidentRow {
  return {
    id: r.id,
    number: r.number,
    runId: r.run_id,
    scenarioId: r.scenario_id,
    service: r.service,
    summary: r.summary,
    status: r.status,
    severity: r.severity,
    severityReason: r.severity_reason,
    version: r.version,
    state: r.state,
    clockAnchorMs: Number(r.clock_anchor_ms),
    wallAnchorMs: r.wall_anchor.getTime(),
    createdAtMs: r.created_at.getTime(),
    updatedAtMs: r.updated_at.getTime(),
  };
}

function toStored(r: any): StoredEvent {
  return {
    id: r.id,
    entityId: r.incident_id,
    type: r.event_type,
    actor: r.actor,
    ts: Number(r.ts_ms),
    payload: r.payload ?? {},
    version: r.version,
    recordedAtMs: r.recorded_at.getTime(),
  };
}

const strip = (s: IncidentState): Omit<IncidentState, "events"> => {
  const { events: _events, ...rest } = s;
  return rest;
};

/** Strip `undefined` (JSONB cannot hold it) so payloads round-trip exactly. */
const clean = <T>(v: T): T => JSON.parse(JSON.stringify(v ?? null));

export const newEventId = () => `EVT-${randomUUID()}`;

export class PgIncidentStore {
  constructor(private sql: Sql) {}

  async nextNumber(): Promise<number> {
    const [r] = await this.sql`SELECT nextval('incident_number_seq')::int AS n`;
    return r.n as number;
  }

  /**
   * Creates the incident and its first events atomically. Idempotent per run: if the run already has an
   * incident, nothing is written and the existing row is returned with created=false.
   */
  async create(
    init: { id: string; number: number; runId: string; scenarioId: string; service: string | null; summary: string; clockAnchorMs: number; wallAnchorMs: number },
    events: IncidentEvent[],
    opts: Omit<AppendOptions, "expectedVersion"> = {},
  ): Promise<{ row: IncidentRow; created: boolean }> {
    return this.sql.begin(async (tx: any) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${"incident-run:" + init.runId}))`;
      const [existing] = await tx`SELECT * FROM incidents WHERE run_id = ${init.runId}`;
      if (existing) return { row: toRow(existing), created: false };
      await tx`
        INSERT INTO incidents (id, number, run_id, scenario_id, service, summary, status, clock_anchor_ms, wall_anchor)
        VALUES (${init.id}, ${init.number}, ${init.runId}, ${init.scenarioId}, ${init.service}, ${init.summary}, 'DETECTED',
                ${init.clockAnchorMs}, ${new Date(init.wallAnchorMs)})`;
      await tx`
        INSERT INTO run_triage (run_id, incident_id, decision, reason) VALUES (${init.runId}, ${init.id}, 'incident', ${init.summary})
        ON CONFLICT (run_id) DO UPDATE SET incident_id = EXCLUDED.incident_id, decision = EXCLUDED.decision, reason = EXCLUDED.reason`;
      const row = await this.appendTx(tx, init.id, events, { ...opts, expectedVersion: 0 });
      return { row, created: true };
    }) as Promise<{ row: IncidentRow; created: boolean }>;
  }

  async append(incidentId: string, events: IncidentEvent[], opts: AppendOptions = {}): Promise<IncidentRow> {
    return this.sql.begin((tx: any) => this.appendTx(tx, incidentId, events, opts)) as Promise<IncidentRow>;
  }

  private async appendTx(tx: any, incidentId: string, events: IncidentEvent[], opts: AppendOptions): Promise<IncidentRow> {
    const [cur] = await tx`SELECT * FROM incidents WHERE id = ${incidentId} FOR UPDATE`;
    if (!cur) throw new Error(`Incident ${incidentId} does not exist`);
    if (opts.expectedVersion !== undefined && cur.version !== opts.expectedVersion) {
      throw new ConcurrencyError(incidentId, opts.expectedVersion, cur.version);
    }
    let version: number = cur.version;
    for (const e of events) {
      version++;
      const payload = clean(e.payload);
      await tx`
        INSERT INTO incident_events (incident_id, version, id, event_type, actor, ts_ms, payload)
        VALUES (${incidentId}, ${version}, ${e.id}, ${e.type}, ${tx.json(clean(e.actor) as any)}, ${e.ts}, ${tx.json(payload)})`;
      await tx`
        INSERT INTO history_events (id, entity_id, event_type, actor, ts, payload)
        VALUES (${"HIS-" + e.id}, ${incidentId}, ${e.type}, ${e.actor.id}, now(),
                ${tx.json({ ...payload, actorRole: e.actor.role, actorKind: e.actor.kind, incidentEventId: e.id, version, incidentTsMs: e.ts } as any)})`;
      const channel = NOTIFY[e.type];
      if (channel) {
        await tx`
          INSERT INTO outbox (topic, aggregate_id, dedupe_key, payload)
          VALUES ('notification', ${incidentId}, ${"notify:" + e.id},
                  ${tx.json({ channel, eventType: e.type, eventId: e.id, actor: e.actor.id, subject: `${incidentId}: ${e.type.replace(/_/g, " ")}`, body: summarize(e) } as any)})
          ON CONFLICT (dedupe_key) DO NOTHING`;
      }
    }
    for (const m of opts.outbox ?? []) {
      await tx`
        INSERT INTO outbox (topic, aggregate_id, dedupe_key, payload, available_at)
        VALUES (${m.topic}, ${m.aggregateId}, ${m.dedupeKey ?? null}, ${tx.json(clean(m.payload) as any)},
                now() + make_interval(secs => ${(m.delayMs ?? 0) / 1000}))
        ON CONFLICT (dedupe_key) DO NOTHING`;
    }
    if (opts.plan) {
      await tx`
        INSERT INTO remediation_plans (id, incident_id, digest, plan, actor)
        VALUES (${opts.plan.plan.id}, ${incidentId}, ${opts.plan.plan.digest}, ${tx.json(clean(opts.plan.plan) as any)}, ${opts.plan.actor})`;
    }
    if (opts.extra) await opts.extra(tx);

    // Projection: rebuilt from the full stream, so the read model can never drift from the events.
    const all = (await tx`SELECT * FROM incident_events WHERE incident_id = ${incidentId} ORDER BY version`).map(toStored);
    const state = fold(incidentId, all.filter((e: StoredEvent) => isLifecycleEvent(e.type)));
    const [row] = await tx`
      UPDATE incidents SET status = ${state.status}, severity = ${state.severity ?? null}, severity_reason = ${state.severityReason ?? null},
             version = ${version}, state = ${tx.json(clean(strip(state)) as any)}, updated_at = now()
      WHERE id = ${incidentId} RETURNING *`;
    return toRow(row);
  }

  /** Rebuild every projection from its event stream (CQRS: the read model is disposable). */
  async rebuildProjections(): Promise<number> {
    const ids = (await this.sql`SELECT id FROM incidents ORDER BY number`).map((r: any) => r.id as string);
    for (const id of ids) {
      const events = await this.events(id);
      const state = fold(id, events.filter((e) => isLifecycleEvent(e.type)));
      await this.sql`
        UPDATE incidents SET status = ${state.status}, severity = ${state.severity ?? null}, severity_reason = ${state.severityReason ?? null},
               version = ${events.length ? events[events.length - 1].version : 0}, state = ${this.sql.json(clean(strip(state)) as any)}, updated_at = now()
        WHERE id = ${id}`;
    }
    return ids.length;
  }

  async get(id: string): Promise<IncidentRow | null> {
    const [r] = await this.sql`SELECT * FROM incidents WHERE id = ${id}`;
    return r ? toRow(r) : null;
  }

  async getByRun(runId: string): Promise<IncidentRow | null> {
    const [r] = await this.sql`SELECT * FROM incidents WHERE run_id = ${runId}`;
    return r ? toRow(r) : null;
  }

  async list(f: { status?: string; severity?: string; service?: string; runId?: string; scenarioId?: string; limit?: number } = {}): Promise<IncidentRow[]> {
    const rows = await this.sql`
      SELECT * FROM incidents WHERE true
      ${f.status ? this.sql`AND status = ${f.status}` : this.sql``}
      ${f.severity ? this.sql`AND severity = ${f.severity}` : this.sql``}
      ${f.service ? this.sql`AND service = ${f.service}` : this.sql``}
      ${f.runId ? this.sql`AND run_id = ${f.runId}` : this.sql``}
      ${f.scenarioId ? this.sql`AND scenario_id = ${f.scenarioId}` : this.sql``}
      ORDER BY number DESC LIMIT ${f.limit ?? 200}`;
    return rows.map(toRow);
  }

  async events(incidentId: string, filter: { types?: string[] } = {}): Promise<StoredEvent[]> {
    const rows = await this.sql`
      SELECT * FROM incident_events WHERE incident_id = ${incidentId}
      ${filter.types?.length ? this.sql`AND event_type = ANY(${filter.types}::text[])` : this.sql``}
      ORDER BY version`;
    return rows.map(toStored);
  }

  /**
   * Section 20 budget: actions executed platform-wide (every incident) since `sinceWallMs`, on the wall clock the
   * event store records (recorded_at), not an incident's scenario clock.
   */
  async executedActionsSince(sinceWallMs: number): Promise<number> {
    const [r] = await this.sql`
      SELECT count(*)::int AS n FROM incident_events
      WHERE event_type = 'action_executed' AND recorded_at > ${new Date(sinceWallMs)}`;
    return Number(r?.n ?? 0);
  }

  /** Load the stream and fold it (the authoritative state, independent of the projection). */
  async load(incidentId: string): Promise<{ row: IncidentRow; events: StoredEvent[]; state: IncidentState } | null> {
    const row = await this.get(incidentId);
    if (!row) return null;
    const events = await this.events(incidentId);
    const state = fold(incidentId, events.filter((e) => isLifecycleEvent(e.type)));
    return { row, events, state };
  }

  async recordTriage(runId: string, decision: string, reason: string, incidentId: string | null = null) {
    await this.sql`
      INSERT INTO run_triage (run_id, incident_id, decision, reason) VALUES (${runId}, ${incidentId}, ${decision}, ${reason})
      ON CONFLICT (run_id) DO NOTHING`;
  }

  async triage(runId: string): Promise<{ decision: string; reason: string; incidentId: string | null } | null> {
    const [r] = await this.sql`SELECT * FROM run_triage WHERE run_id = ${runId}`;
    return r ? { decision: r.decision, reason: r.reason, incidentId: r.incident_id } : null;
  }

  async untriagedRuns(limit: number): Promise<string[]> {
    const rows = await this.sql`
      SELECT r.id FROM scenario_runs r LEFT JOIN run_triage t ON t.run_id = r.id
      WHERE t.run_id IS NULL ORDER BY r.started_at DESC LIMIT ${limit}`;
    return rows.map((r: any) => r.id as string);
  }

  /**
   * The newest run of each scenario, if it has not been triaged yet; older untriaged runs of a scenario are
   * recorded as superseded (an explicit request for a run still ensures its incident).
   */
  async latestUntriagedPerScenario(limit: number): Promise<string[]> {
    await this.sql`
      INSERT INTO run_triage (run_id, decision, reason)
      SELECT r.id, 'superseded', 'a newer run of scenario ' || r.scenario_id || ' exists'
      FROM scenario_runs r LEFT JOIN run_triage t ON t.run_id = r.id
      WHERE t.run_id IS NULL
        AND EXISTS (SELECT 1 FROM scenario_runs n WHERE n.scenario_id = r.scenario_id AND n.started_at > r.started_at)
      ON CONFLICT (run_id) DO NOTHING`;
    return this.untriagedRuns(limit);
  }

  async plans(incidentId: string): Promise<RemediationPlan[]> {
    const rows = await this.sql`SELECT plan FROM remediation_plans WHERE incident_id = ${incidentId} ORDER BY created_at, id`;
    return rows.map((r: any) => r.plan as RemediationPlan);
  }

  async plan(planId: string): Promise<{ incidentId: string; plan: RemediationPlan } | null> {
    const [r] = await this.sql`SELECT incident_id, plan FROM remediation_plans WHERE id = ${planId}`;
    return r ? { incidentId: r.incident_id, plan: r.plan } : null;
  }

  /** Counts for /metrics. */
  async counters() {
    const byStatus = await this.sql`SELECT status, count(*)::int AS n FROM incidents GROUP BY status`;
    const byType = await this.sql`
      SELECT event_type, count(*)::int AS n FROM incident_events
      WHERE event_type IN ('action_executed', 'action_refused', 'action_replayed', 'agent_step', 'agent_run_finished', 'transition_refused')
      GROUP BY event_type`;
    return {
      incidentsByStatus: Object.fromEntries(byStatus.map((r: any) => [r.status, r.n])) as Record<string, number>,
      eventsByType: Object.fromEntries(byType.map((r: any) => [r.event_type, r.n])) as Record<string, number>,
    };
  }
}

function summarize(e: IncidentEvent): string {
  const p = e.payload as Record<string, any>;
  switch (e.type) {
    case "incident_detected":
      return String(p.summary ?? "");
    case "cause_attributed":
      return p.cause ? `${p.cause.objectKind}/${p.cause.objectName} ${p.cause.field}: ${p.cause.previousValue} → ${p.cause.currentValue} (${p.cause.changeEvent})` : "";
    case "approval_requested":
      return `Action ${p.actionId} needs a ${p.approverRole}: ${p.reason ?? ""}`;
    case "action_executed":
      return `Action ${p.actionId} applied: ${p.before ?? "?"} → ${p.after ?? "?"}`;
    case "action_refused":
      return `Action ${p.actionId ?? ""} refused: ${p.reason ?? p.detail ?? ""}`;
    default:
      return String(p.reason ?? p.summary ?? p.note ?? "");
  }
}

// ---------- idempotency ----------

function toExecution(r: any): ExecutionRecord {
  const inProgress = r.status !== "DONE";
  return {
    idempotencyKey: r.key,
    actionId: r.action_id,
    argsDigest: r.args_digest,
    state: inProgress ? "in_progress" : "done",
    outcome: r.outcome ?? undefined,
    firstAtMs: Number(r.first_at_ms),
    actor: r.actor,
    replays: r.replays ?? [],
    ...(r.lease_until ? { leaseExpiresAtMs: new Date(r.lease_until).getTime() } : {}),
    leaseExpired: inProgress && r.lease_expired === true,
    ...(r.lease_owner ? { leaseOwner: r.lease_owner as string } : {}),
  };
}

/** Lease length as a Postgres interval expression parameter (milliseconds, integral). */
const leaseMsOf = (ms: number | undefined, fallback: number) => Math.max(1, Math.round(ms ?? fallback));

/**
 * The core's IdempotencyStore port on Postgres: putIfAbsent is one atomic INSERT … ON CONFLICT DO NOTHING.
 * Reservations carry a lease (lease_until, on the database clock so every API instance agrees); an expired
 * lease is taken over by one atomic UPDATE … WHERE lease_until < now() RETURNING, so exactly one claimant wins.
 * Fencing (migration 007): lease_owner is the holder's token; renewLease and complete only touch the row while
 * that owner still holds the IN_PROGRESS reservation, so a slow executor that lost its lease cannot overwrite.
 */
export class PgIdempotencyStore implements IdempotencyStore {
  readonly leaseMs: number;
  constructor(
    private sql: Sql,
    private incidentId: string | null = null,
    opts: { leaseMs?: number } = {},
  ) {
    this.leaseMs = opts.leaseMs ?? DEFAULT_IDEMPOTENCY_LEASE_MS;
  }

  async get(key: string) {
    const [r] = await this.sql`SELECT *, (lease_until < now()) AS lease_expired FROM idempotency_keys WHERE key = ${key}`;
    return r ? toExecution(r) : undefined;
  }

  async putIfAbsent(rec: ExecutionRecord) {
    const ms = leaseMsOf(rec.leaseMs, this.leaseMs);
    const rows = await this.sql`
      INSERT INTO idempotency_keys (key, incident_id, action_id, args_digest, status, actor, first_at_ms, lease_until, lease_owner)
      VALUES (${rec.idempotencyKey}, ${this.incidentId}, ${rec.actionId}, ${rec.argsDigest}, 'IN_PROGRESS',
              ${this.sql.json(clean(rec.actor) as any)}, ${rec.firstAtMs}, now() + ${ms}::int * interval '1 millisecond',
              ${rec.leaseOwner ?? null})
      ON CONFLICT (key) DO NOTHING RETURNING key`;
    return rows.length === 1;
  }

  async takeOverExpired(key: string, claim: LeaseClaim) {
    const ms = leaseMsOf(claim.leaseMs, this.leaseMs);
    const entry = clean({ atMs: claim.atMs, actor: claim.actor, kind: "lease_recovered" });
    // One statement: the row lock serialises concurrent claimants, and the loser's WHERE is re-checked
    // against the winner's renewed lease_until, so it matches no row.
    const rows = await this.sql`
      UPDATE idempotency_keys
         SET lease_until = now() + ${ms}::int * interval '1 millisecond',
             lease_owner = ${claim.owner ?? null},
             replays = replays || ${this.sql.json([entry] as any)}::jsonb,
             updated_at = now()
       WHERE key = ${key} AND status = 'IN_PROGRESS' AND args_digest = ${claim.argsDigest}
         AND lease_until < now()
      RETURNING key`;
    return rows.length === 1;
  }

  async renewLease(key: string, owner: string, leaseMs?: number) {
    const ms = leaseMsOf(leaseMs, this.leaseMs);
    const rows = await this.sql`
      UPDATE idempotency_keys SET lease_until = now() + ${ms}::int * interval '1 millisecond', updated_at = now()
       WHERE key = ${key} AND status = 'IN_PROGRESS' AND lease_owner = ${owner}
      RETURNING key`;
    return rows.length === 1;
  }

  /** Fenced completion: only the current owner of an IN_PROGRESS reservation completes it (false = lease lost). */
  async complete(key: string, outcome: ExecutionOutcome, owner?: string) {
    const json = this.sql.json(clean(outcome) as any);
    const rows =
      owner === undefined
        ? await this.sql`
            UPDATE idempotency_keys SET status = 'DONE', outcome = ${json}, updated_at = now()
             WHERE key = ${key} AND status = 'IN_PROGRESS' RETURNING key`
        : await this.sql`
            UPDATE idempotency_keys SET status = 'DONE', outcome = ${json}, updated_at = now()
             WHERE key = ${key} AND status = 'IN_PROGRESS' AND lease_owner = ${owner} RETURNING key`;
    return rows.length === 1;
  }

  async recordReplay(key: string, replay: ReplayEntry) {
    await this.sql`
      UPDATE idempotency_keys SET replays = replays || ${this.sql.json([clean(replay)] as any)}::jsonb, updated_at = now()
      WHERE key = ${key}`;
  }

  async forIncident(incidentId: string): Promise<(ExecutionRecord & { incidentId: string })[]> {
    const rows = await this.sql`SELECT *, (lease_until < now()) AS lease_expired FROM idempotency_keys WHERE incident_id = ${incidentId} ORDER BY created_at`;
    return rows.map((r: any) => ({ ...toExecution(r), incidentId: r.incident_id }));
  }
}

// ---------- settings ----------

export interface PlatformSettings {
  autonomy: AutonomyLevel;
  killSwitch: boolean;
  /** The level that applies: the kill switch forces L0. */
  effectiveAutonomy: AutonomyLevel;
  /** Simulated Git forge: CI + merge + sync delay for revert PRs (0 = inline; > 0 = the worker continues the saga). */
  gitCiDelayMs: number;
  updatedBy: string;
  updatedAtMs: number;
}

const AUTONOMY_LEVELS: readonly AutonomyLevel[] = ["L0", "L1", "L2", "L3"];

export class PgSettingsStore {
  constructor(private sql: Sql) {}

  /** Reads the settings with the given connection (the pool, or a transaction holding the settings lock). */
  async get(db: any = this.sql): Promise<PlatformSettings> {
    const rows = await db`SELECT key, value, updated_by, updated_at FROM platform_settings WHERE key IN ('autonomy', 'kill_switch', 'git_ci_delay_ms')`;
    const by = new Map(rows.map((r: any) => [r.key as string, r]));
    const storedAutonomy = (by.get("autonomy") as any)?.value;
    // Missing → the L2 default; a stored value outside L0-L3 (corrupt or hand-edited) fails closed to L0.
    const autonomy: AutonomyLevel = storedAutonomy === undefined || storedAutonomy === null ? "L2" : AUTONOMY_LEVELS.includes(storedAutonomy) ? storedAutonomy : "L0";
    const killSwitch = Boolean((by.get("kill_switch") as any)?.value ?? false);
    const latest = rows.reduce((a: any, b: any) => (!a || b.updated_at > a.updated_at ? b : a), null as any);
    return {
      autonomy,
      killSwitch,
      effectiveAutonomy: killSwitch ? "L0" : autonomy,
      gitCiDelayMs: Number((by.get("git_ci_delay_ms") as any)?.value ?? 0) || 0,
      updatedBy: latest?.updated_by ?? "system",
      updatedAtMs: latest ? latest.updated_at.getTime() : 0,
    };
  }

  /**
   * Updates settings and writes the audit event + notification in the same transaction. Requests are serialised
   * by an advisory lock and `before` is read under it, so concurrent requests never see a stale `before`.
   * Every requested field is written and audited, even when it already holds that value (an idempotent set):
   * a kill-switch engage racing a release is never silently dropped, and each request leaves an audit row.
   */
  async update(
    change: { autonomy?: AutonomyLevel; killSwitch?: boolean; gitCiDelayMs?: number },
    actor: Actor,
    reason: string,
  ): Promise<{ before: PlatformSettings; after: PlatformSettings }> {
    let before!: PlatformSettings;
    let after!: PlatformSettings;
    await this.sql.begin(async (tx: any) => {
      await tx`SELECT pg_advisory_xact_lock(727274)`;
      before = await this.get(tx);
      const audit = async (eventType: string, payload: Record<string, unknown>) => {
        const id = newEventId();
        await tx`
          INSERT INTO history_events (id, entity_id, event_type, actor, payload)
          VALUES (${id}, 'platform-settings', ${eventType}, ${actor.id}, ${tx.json({ ...payload, actorRole: actor.role, actorKind: actor.kind, reason } as any)})`;
        await tx`
          INSERT INTO outbox (topic, aggregate_id, dedupe_key, payload)
          VALUES ('notification', 'platform-settings', ${"notify:" + id},
                  ${tx.json({ channel: "oncall", eventType, eventId: id, actor: actor.id, subject: `Platform: ${eventType.replace(/_/g, " ")}`, body: `${JSON.stringify(payload)} — ${reason}` } as any)})`;
      };
      const set = async (key: string, value: unknown) => {
        await tx`
          INSERT INTO platform_settings (key, value, updated_by) VALUES (${key}, ${tx.json(value as any)}, ${actor.id})
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
      };
      if (change.autonomy !== undefined) {
        await set("autonomy", change.autonomy);
        await audit("autonomy_changed", { from: before.autonomy, to: change.autonomy, unchanged: change.autonomy === before.autonomy });
      }
      if (change.killSwitch !== undefined) {
        await set("kill_switch", change.killSwitch);
        await audit("kill_switch", {
          on: change.killSwitch,
          wasOn: before.killSwitch,
          unchanged: change.killSwitch === before.killSwitch,
          effectiveAutonomy: change.killSwitch ? "L0" : (change.autonomy ?? before.autonomy),
        });
      }
      if (change.gitCiDelayMs !== undefined) {
        await set("git_ci_delay_ms", change.gitCiDelayMs);
        await audit("settings_changed", { field: "gitCiDelayMs", from: before.gitCiDelayMs, to: change.gitCiDelayMs, unchanged: change.gitCiDelayMs === before.gitCiDelayMs });
      }
      after = await this.get(tx);
    });
    return { before, after };
  }
}

// ---------- outbox (worker side) + heartbeat ----------

export interface ClaimedMessage {
  id: number;
  topic: string;
  aggregateId: string;
  payload: Record<string, any>;
  attempts: number;
  createdAtMs: number;
}

export class PgOutbox {
  constructor(private sql: Sql) {}

  /**
   * Claims up to `limit` due messages with FOR UPDATE SKIP LOCKED and hands them to `dispatch` inside the
   * same transaction. `dispatch` writes its effects with the transaction it is given, so the effect and the
   * dispatched mark commit together: a message is delivered exactly once, even across several workers.
   */
  async drain(workerId: string, limit: number, dispatch: (tx: any, m: ClaimedMessage) => Promise<void>): Promise<{ dispatched: number; failed: number }> {
    let dispatched = 0;
    let failed = 0;
    await this.sql.begin(async (tx: any) => {
      const rows = await tx`
        SELECT * FROM outbox WHERE dispatched_at IS NULL AND available_at <= now()
        ORDER BY id LIMIT ${limit} FOR UPDATE SKIP LOCKED`;
      for (const r of rows) {
        const m: ClaimedMessage = { id: Number(r.id), topic: r.topic, aggregateId: r.aggregate_id, payload: r.payload, attempts: r.attempts, createdAtMs: r.created_at.getTime() };
        try {
          await tx.savepoint(async (sp: any) => dispatch(sp, m));
          await tx`UPDATE outbox SET dispatched_at = now(), dispatched_by = ${workerId}, attempts = attempts + 1 WHERE id = ${m.id}`;
          dispatched++;
        } catch (e) {
          failed++;
          const msg = e instanceof Error ? e.message : String(e);
          // Back off and retry later; after 5 attempts park it (dispatched_at stays NULL, available far ahead).
          await tx`
            UPDATE outbox SET attempts = attempts + 1, last_error = ${msg},
                   available_at = now() + make_interval(secs => ${m.attempts >= 4 ? 86_400 : 5 * 2 ** m.attempts})
            WHERE id = ${m.id}`;
        }
      }
    });
    return { dispatched, failed };
  }

  async stats(): Promise<{ pending: number; due: number; oldestPendingAgeS: number; parked: number; dispatched: number }> {
    const [r] = await this.sql`
      SELECT count(*) FILTER (WHERE dispatched_at IS NULL)::int AS pending,
             count(*) FILTER (WHERE dispatched_at IS NULL AND available_at <= now())::int AS due,
             count(*) FILTER (WHERE dispatched_at IS NULL AND attempts >= 5)::int AS parked,
             count(*) FILTER (WHERE dispatched_at IS NOT NULL)::int AS dispatched,
             COALESCE(EXTRACT(EPOCH FROM now() - min(available_at) FILTER (WHERE dispatched_at IS NULL AND available_at <= now())), 0)::float AS lag
      FROM outbox`;
    return { pending: r.pending, due: r.due, oldestPendingAgeS: Number(r.lag), parked: r.parked, dispatched: r.dispatched };
  }

  async notifications(entityId?: string, limit = 50) {
    return this.sql`
      SELECT * FROM notifications ${entityId ? this.sql`WHERE entity_id = ${entityId}` : this.sql``}
      ORDER BY id DESC LIMIT ${limit}`;
  }
}

export class PgHeartbeat {
  constructor(private sql: Sql) {}

  async beat(workerId: string, info: Record<string, unknown>) {
    await this.sql`
      INSERT INTO worker_heartbeats (worker_id, beat_at, info) VALUES (${workerId}, now(), ${this.sql.json(clean(info) as any)})
      ON CONFLICT (worker_id) DO UPDATE SET beat_at = now(), info = EXCLUDED.info`;
  }

  /** Seconds since the freshest heartbeat (the dead-man's switch input), or null when no worker ever beat. */
  async latest(): Promise<{ workerId: string; ageS: number; info: Record<string, unknown> } | null> {
    const [r] = await this.sql`
      SELECT worker_id, EXTRACT(EPOCH FROM now() - beat_at)::float AS age, info FROM worker_heartbeats ORDER BY beat_at DESC LIMIT 1`;
    return r ? { workerId: r.worker_id, ageS: Number(r.age), info: r.info } : null;
  }
}
