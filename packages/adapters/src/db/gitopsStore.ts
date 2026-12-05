// Postgres store for real GitOps remediation (reports/gitops-design.md §3, §10 WP2 contract): connections, the
// remediation PR sub-aggregate with its append-only transition log, controller status and sync reports.
//
// - Optimistic concurrency: every remediation/connection write names the version it read; a mismatch throws
//   GitOpsConcurrencyError (a ConcurrencyError) and nothing is written.
// - Leases: claimDue takes due records with FOR UPDATE SKIP LOCKED and stamps lease_owner/lease_until, so two workers
//   or two API instances never drive the same record at once (R17). A record whose lease lapsed is claimable again.
// - Append-only events: gitops_remediation_events rows are only ever inserted, in the same transaction as the
//   record change they describe, with a per-remediation sequence number.
// - No secrets: `auth` holds only a reference ({kind:"token_ref", ref:"env:NAME"} or an App credential id).

import type {
  ConnectionValidation,
  ControllerStatus,
  ControllerSyncReport,
  GitOpsDecision,
  GitOpsRemediationRecord,
  GitOpsState,
  GitOpsStepEvent,
  GitProviderKind,
} from "@ops/core";
import { GITOPS_TERMINAL } from "@ops/core";
import type { Sql } from "./client";
import { ConcurrencyError } from "./incidentStore";
import type { GitAuthRef } from "../git/githubAuth";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface GitOpsConnection {
  id: string;
  provider: GitProviderKind;
  repositoryId: string;
  locator: string;
  targetBranch: string;
  managedPaths: string[];
  controller: string;
  auth: GitAuthRef;
  mergeMode: "platform" | "forge_human";
  requiredChecks: string[];
  ciTimeoutS: number;
  syncTimeoutS: number;
  enabled: boolean;
  validation: ConnectionValidation;
  validatedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export type NewGitOpsConnection = Omit<GitOpsConnection, "id" | "createdAt" | "updatedAt" | "version" | "validatedAt">;

export class GitOpsConcurrencyError extends ConcurrencyError {
  constructor(
    readonly entity: "remediation" | "connection",
    id: string,
    expected: number,
    actual: number,
    readonly reason: "version" | "lease" | "not_found" = "version",
  ) {
    super(id, expected, actual);
    this.message =
      reason === "not_found"
        ? `GitOps ${entity} ${id} not found`
        : reason === "lease"
          ? `GitOps ${entity} ${id} is leased by another worker`
          : `GitOps ${entity} ${id} changed concurrently (expected version ${expected}, found ${actual})`;
    this.name = "GitOpsConcurrencyError";
  }
}

/** Raised when an enabled connection already exists for the repository (one enabled connection per repository). */
export class GitOpsConnectionConflictError extends Error {
  constructor(readonly repositoryId: string) {
    super(`an enabled GitOps connection already exists for ${repositoryId}`);
    this.name = "GitOpsConnectionConflictError";
  }
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const ms = (v: unknown) => (v ? new Date(v as string).getTime() : null);
const date = (v: number | null | undefined) => (v === null || v === undefined ? null : new Date(v));
const TERMINAL = [...GITOPS_TERMINAL] as string[];

function toConnection(r: any): GitOpsConnection {
  return {
    id: r.id,
    provider: r.provider,
    repositoryId: r.repository_id,
    locator: r.locator,
    targetBranch: r.target_branch,
    managedPaths: [...(r.managed_paths ?? [])],
    controller: r.controller,
    auth: r.auth,
    mergeMode: r.merge_mode,
    requiredChecks: [...(r.required_checks ?? [])],
    ciTimeoutS: Number(r.ci_timeout_s),
    syncTimeoutS: Number(r.sync_timeout_s),
    enabled: !!r.enabled,
    validation: r.validation,
    validatedAt: iso(r.validated_at),
    createdBy: r.created_by,
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
    version: Number(r.version),
  };
}

function toRecord(r: any): GitOpsRemediationRecord {
  return {
    id: r.id,
    incidentId: r.incident_id,
    runId: r.run_id,
    planId: r.plan_id,
    actionId: r.action_id,
    connectionId: r.connection_id,
    repositoryId: r.repository_id,
    targetBranch: r.target_branch,
    controller: r.controller,
    strategy: r.strategy,
    compensates: r.compensates ?? null,
    causeCommit: r.cause_commit ?? null,
    baseSha: r.base_sha,
    path: r.path,
    objectRef: r.object_ref,
    changes: r.changes ?? [],
    argsDigest: r.args_digest,
    diffDigest: r.diff_digest,
    branch: r.branch,
    title: r.title,
    body: r.body,
    pr: r.pr ?? null,
    state: r.state,
    stateSinceMs: ms(r.state_since)!,
    ci: r.ci ?? { status: "pending", checks: [] },
    approval: r.approval ?? null,
    merge: r.merge ?? null,
    sync: r.sync ?? null,
    attempts: r.attempts ?? {},
    deadlines: r.deadlines ?? {},
    lastError: r.last_error ?? null,
    createdAtMs: ms(r.created_at)!,
    version: Number(r.version),
  };
}

function toStatus(r: any): ControllerStatus {
  return {
    controller: r.controller,
    repositoryId: r.repository_id,
    branch: r.branch,
    revision: r.revision ?? null,
    syncedAtMs: ms(r.synced_at),
    reportedAtMs: ms(r.reported_at)!,
    kind: r.kind,
    selfHeal: !!r.self_heal,
    reconcileIntervalSeconds: Number(r.reconcile_interval_s),
    syncWindow: r.sync_window ?? null,
    health: r.health,
    drift: r.drift ?? [],
  };
}

function toReport(r: any): ControllerSyncReport {
  return {
    reportId: r.report_id,
    controller: r.controller,
    repositoryId: r.repository_id,
    branch: r.branch,
    revision: r.revision,
    syncedAtMs: ms(r.synced_at)!,
    trigger: r.trigger,
    changed: r.changed ?? [],
    objects: r.objects ?? [],
    selfHealReverts: r.self_heal_reverts ?? [],
  };
}

/** JSON column value; undefined/null become SQL NULL. */
function j(sql: any, v: unknown) {
  return v === null || v === undefined ? null : sql.json(v as any);
}

export class PgGitOpsStore {
  constructor(private readonly sql: Sql) {}

  // ---------------------------------------------------------------- connections

  async createConnection(c: NewGitOpsConnection): Promise<GitOpsConnection> {
    const sql = this.sql as any;
    try {
      const [r] = await sql`
        INSERT INTO gitops_connections (provider, repository_id, locator, target_branch, managed_paths, controller, auth, merge_mode,
                                        required_checks, ci_timeout_s, sync_timeout_s, enabled, validation, validated_at, created_by)
        VALUES (${c.provider}, ${c.repositoryId}, ${c.locator}, ${c.targetBranch}, ${c.managedPaths}, ${c.controller}, ${sql.json(c.auth)},
                ${c.mergeMode}, ${c.requiredChecks}, ${c.ciTimeoutS}, ${c.syncTimeoutS}, ${c.enabled}, ${sql.json(c.validation)},
                ${date(c.validation?.checkedAtMs)}, ${c.createdBy})
        RETURNING *`;
      return toConnection(r);
    } catch (e: any) {
      if (e?.code === "23505" && String(e?.constraint_name ?? e?.message).includes("one_enabled")) throw new GitOpsConnectionConflictError(c.repositoryId);
      throw e;
    }
  }

  async updateConnection(id: string, patch: Partial<NewGitOpsConnection>, expectedVersion: number): Promise<GitOpsConnection> {
    const sql = this.sql as any;
    const has = (k: keyof NewGitOpsConnection) => Object.prototype.hasOwnProperty.call(patch, k) && patch[k] !== undefined;
    const col = (k: keyof NewGitOpsConnection, column: string, value: () => unknown) => (has(k) ? value() : sql(column));
    try {
      const rows = await sql`
        UPDATE gitops_connections SET
          provider        = ${col("provider", "provider", () => patch.provider)},
          repository_id   = ${col("repositoryId", "repository_id", () => patch.repositoryId)},
          locator         = ${col("locator", "locator", () => patch.locator)},
          target_branch   = ${col("targetBranch", "target_branch", () => patch.targetBranch)},
          managed_paths   = ${col("managedPaths", "managed_paths", () => patch.managedPaths)},
          controller      = ${col("controller", "controller", () => patch.controller)},
          auth            = ${col("auth", "auth", () => sql.json(patch.auth))},
          merge_mode      = ${col("mergeMode", "merge_mode", () => patch.mergeMode)},
          required_checks = ${col("requiredChecks", "required_checks", () => patch.requiredChecks)},
          ci_timeout_s    = ${col("ciTimeoutS", "ci_timeout_s", () => patch.ciTimeoutS)},
          sync_timeout_s  = ${col("syncTimeoutS", "sync_timeout_s", () => patch.syncTimeoutS)},
          enabled         = ${col("enabled", "enabled", () => patch.enabled)},
          validation      = ${col("validation", "validation", () => sql.json(patch.validation))},
          validated_at    = ${col("validation", "validated_at", () => date(patch.validation?.checkedAtMs))},
          created_by      = ${col("createdBy", "created_by", () => patch.createdBy)},
          updated_at      = now(),
          version         = version + 1
        WHERE id = ${id} AND version = ${expectedVersion}
        RETURNING *`;
      if (rows.length === 1) return toConnection(rows[0]);
    } catch (e: any) {
      if (e?.code === "23505" && String(e?.constraint_name ?? e?.message).includes("one_enabled"))
        throw new GitOpsConnectionConflictError(patch.repositoryId ?? (await this.getConnection(id))?.repositoryId ?? id);
      throw e;
    }
    const cur = await this.getConnection(id);
    throw new GitOpsConcurrencyError("connection", id, expectedVersion, cur?.version ?? -1, cur ? "version" : "not_found");
  }

  async listConnections(): Promise<GitOpsConnection[]> {
    return (await this.sql`SELECT * FROM gitops_connections ORDER BY created_at, id`).map(toConnection);
  }

  async getConnection(id: string): Promise<GitOpsConnection | null> {
    const [r] = await this.sql`SELECT * FROM gitops_connections WHERE id = ${id}`;
    return r ? toConnection(r) : null;
  }

  async enabledConnectionFor(repositoryId: string): Promise<GitOpsConnection | null> {
    const [r] = await this.sql`SELECT * FROM gitops_connections WHERE repository_id = ${repositoryId} AND enabled`;
    return r ? toConnection(r) : null;
  }

  // ---------------------------------------------------------------- remediations

  /** A fresh remediation id from the sequence (GRM-000001), for newRemediationRecord({ id }). */
  async nextRemediationId(): Promise<string> {
    const [r] = await this.sql`SELECT 'GRM-' || lpad(nextval('gitops_remediation_seq')::text, 6, '0') AS id`;
    return r.id as string;
  }

  /**
   * Inserts a new remediation with its first events. Idempotent: the same idempotency key returns the stored record
   * (created=false). A different key while an active remediation holds the same dedupe key returns that record with
   * conflictId (the API answers 409 REMEDIATION_IN_FLIGHT).
   */
  async insertRemediation(d: GitOpsDecision, idempotencyKey: string, dedupeKey: string): Promise<{ record: GitOpsRemediationRecord; created: boolean; conflictId?: string }> {
    const rec = d.record;
    return (await this.sql.begin(async (tx: any) => {
      // Serialise inserts of the same change so the idempotency/dedupe answers are exact.
      await tx`SELECT pg_advisory_xact_lock(hashtext(${"gitops-dedupe:" + dedupeKey}))`;
      const [byKey] = await tx`SELECT * FROM gitops_remediations WHERE idempotency_key = ${idempotencyKey}`;
      if (byKey) return { record: toRecord(byKey), created: false };
      const [active] = await tx`
        SELECT * FROM gitops_remediations WHERE dedupe_key = ${dedupeKey} AND NOT (state = ANY(${TERMINAL})) LIMIT 1`;
      if (active) return { record: toRecord(active), created: false, conflictId: active.id };
      const [row] = await tx`
        INSERT INTO gitops_remediations (
          id, connection_id, incident_id, run_id, plan_id, action_id, repository_id, target_branch, controller,
          idempotency_key, dedupe_key, args_digest, diff_digest, strategy, compensates, cause_commit, base_sha, path, object_ref,
          changes, branch, title, body, pr, state, state_since, ci, approval, merge, sync, deadlines, attempts, next_check_at,
          last_error, version, created_at, updated_at)
        VALUES (
          ${rec.id}, ${rec.connectionId}, ${rec.incidentId}, ${rec.runId}, ${rec.planId}, ${rec.actionId}, ${rec.repositoryId},
          ${rec.targetBranch}, ${rec.controller}, ${idempotencyKey}, ${dedupeKey}, ${rec.argsDigest}, ${rec.diffDigest}, ${rec.strategy},
          ${rec.compensates}, ${rec.causeCommit}, ${rec.baseSha}, ${rec.path}, ${rec.objectRef}, ${tx.json(rec.changes)}, ${rec.branch},
          ${rec.title}, ${rec.body}, ${j(tx, rec.pr)}, ${rec.state}, ${new Date(rec.stateSinceMs)}, ${tx.json(rec.ci)},
          ${j(tx, rec.approval)}, ${j(tx, rec.merge)}, ${j(tx, rec.sync)}, ${tx.json(rec.deadlines ?? {})}, ${tx.json(rec.attempts ?? {})},
          ${date(d.nextCheckAtMs)}, ${rec.lastError}, 1, ${new Date(rec.createdAtMs)}, now())
        RETURNING *`;
      await this.insertEvents(tx, rec.id, rec.incidentId, d.events, rec.stateSinceMs);
      return { record: toRecord(row), created: true };
    })) as { record: GitOpsRemediationRecord; created: boolean; conflictId?: string };
  }

  private async insertEvents(tx: any, remediationId: string, incidentId: string, events: GitOpsStepEvent[], atMs: number) {
    if (!events.length) return;
    const [{ max }] = await tx`SELECT COALESCE(MAX(seq), 0) AS max FROM gitops_remediation_events WHERE remediation_id = ${remediationId}`;
    let seq = Number(max);
    for (const ev of events) {
      seq++;
      await tx`
        INSERT INTO gitops_remediation_events (remediation_id, incident_id, seq, from_state, to_state, trigger, actor, detail, data, at)
        VALUES (${remediationId}, ${incidentId}, ${seq}, ${ev.from}, ${ev.to}, ${ev.trigger}, ${ev.actor}, ${ev.detail},
                ${tx.json((ev.data ?? {}) as any)}, ${new Date(atMs)})`;
    }
  }

  async getRemediation(id: string): Promise<GitOpsRemediationRecord | null> {
    const [r] = await this.sql`SELECT * FROM gitops_remediations WHERE id = ${id}`;
    return r ? toRecord(r) : null;
  }

  async byIdempotencyKey(key: string): Promise<GitOpsRemediationRecord | null> {
    const [r] = await this.sql`SELECT * FROM gitops_remediations WHERE idempotency_key = ${key}`;
    return r ? toRecord(r) : null;
  }

  async forIncident(incidentId: string): Promise<GitOpsRemediationRecord[]> {
    return (await this.sql`SELECT * FROM gitops_remediations WHERE incident_id = ${incidentId} ORDER BY created_at, id`).map(toRecord);
  }

  async events(remediationId: string): Promise<(GitOpsStepEvent & { seq: number; at: string })[]> {
    const rows = await this.sql`SELECT * FROM gitops_remediation_events WHERE remediation_id = ${remediationId} ORDER BY seq`;
    return rows.map((r: any) => ({
      seq: Number(r.seq),
      at: iso(r.at)!,
      from: r.from_state ?? null,
      to: r.to_state,
      trigger: r.trigger,
      actor: r.actor,
      detail: r.detail,
      ...(r.data && Object.keys(r.data).length ? { data: r.data } : {}),
    }));
  }

  /**
   * Leases up to `limit` due records (next_check_at <= now, not terminal, no live lease) for `leaseMs`. Concurrent
   * callers never receive the same record (SKIP LOCKED). `nowMs` lets tests with a fake clock decide what is due.
   */
  async claimDue(workerId: string, limit: number, leaseMs: number, nowMs?: number): Promise<GitOpsRemediationRecord[]> {
    const now = nowMs === undefined ? this.sql`now()` : this.sql`${new Date(nowMs)}::timestamptz`;
    const rows = await this.sql`
      UPDATE gitops_remediations SET lease_owner = ${workerId}, lease_until = now() + ${`${Math.max(1, Math.floor(leaseMs))} milliseconds`}::interval
      WHERE id IN (
        SELECT id FROM gitops_remediations
        WHERE next_check_at IS NOT NULL AND next_check_at <= ${now}
          AND NOT (state = ANY(${TERMINAL}))
          AND (lease_until IS NULL OR lease_until < now() OR lease_owner = ${workerId})
        ORDER BY next_check_at, id
        LIMIT ${Math.min(Math.max(limit, 1), 100)}
        FOR UPDATE SKIP LOCKED)
      RETURNING *`;
    return rows.map(toRecord).sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Saves the decision (record, its events, next_check_at) in one transaction, guarded by the version read.
   * With `workerId`, the save is refused when another worker holds a live lease; the caller keeps its own lease
   * (release it with releaseLease when done).
   */
  async saveDecision(d: GitOpsDecision, expectedVersion: number, workerId?: string): Promise<GitOpsRemediationRecord> {
    const rec = d.record;
    return (await this.sql.begin(async (tx: any) => {
      const leaseOk = workerId ? tx`AND (lease_owner IS NULL OR lease_owner = ${workerId} OR lease_until < now())` : tx``;
      const rows = await tx`
        UPDATE gitops_remediations SET
          pr = ${j(tx, rec.pr)}, state = ${rec.state}, state_since = ${new Date(rec.stateSinceMs)}, ci = ${tx.json(rec.ci)},
          approval = ${j(tx, rec.approval)}, merge = ${j(tx, rec.merge)}, sync = ${j(tx, rec.sync)},
          deadlines = ${tx.json(rec.deadlines ?? {})}, attempts = ${tx.json(rec.attempts ?? {})},
          branch = ${rec.branch}, title = ${rec.title}, body = ${rec.body}, base_sha = ${rec.baseSha}, diff_digest = ${rec.diffDigest},
          next_check_at = ${date(d.nextCheckAtMs)}, last_error = ${rec.lastError},
          version = version + 1, updated_at = now()
        WHERE id = ${rec.id} AND version = ${expectedVersion} ${leaseOk}
        RETURNING *`;
      if (rows.length !== 1) {
        const [cur] = await tx`SELECT version, lease_owner, lease_until FROM gitops_remediations WHERE id = ${rec.id}`;
        const reason = !cur ? "not_found" : Number(cur.version) !== expectedVersion ? "version" : "lease";
        throw new GitOpsConcurrencyError("remediation", rec.id, expectedVersion, cur ? Number(cur.version) : -1, reason);
      }
      await this.insertEvents(tx, rec.id, rec.incidentId, d.events, rec.stateSinceMs);
      return toRecord(rows[0]);
    })) as GitOpsRemediationRecord;
  }

  /** Gives the lease back (only the holder can). */
  async releaseLease(remediationId: string, workerId: string): Promise<void> {
    await this.sql`UPDATE gitops_remediations SET lease_owner = NULL, lease_until = NULL WHERE id = ${remediationId} AND lease_owner = ${workerId}`;
  }

  /** Makes matching non-terminal records due now (e.g. a controller report arrived). Returns how many were woken. */
  async wake(filter: { remediationId?: string; repositoryId?: string; branch?: string; states?: GitOpsState[] }): Promise<number> {
    const sql = this.sql;
    const rows = await sql`
      UPDATE gitops_remediations SET next_check_at = now()
      WHERE NOT (state = ANY(${TERMINAL}))
        ${filter.remediationId ? sql`AND id = ${filter.remediationId}` : sql``}
        ${filter.repositoryId ? sql`AND repository_id = ${filter.repositoryId}` : sql``}
        ${filter.branch ? sql`AND target_branch = ${filter.branch}` : sql``}
        ${filter.states?.length ? sql`AND state = ANY(${filter.states as string[]})` : sql``}
        AND (next_check_at IS NULL OR next_check_at > now())
      RETURNING id`;
    return rows.length;
  }

  // ---------------------------------------------------------------- controller status and sync reports

  async upsertControllerStatus(s: ControllerStatus): Promise<void> {
    const sql = this.sql as any;
    await sql`
      INSERT INTO gitops_controller_status (controller, repository_id, branch, revision, synced_at, reported_at, kind, self_heal,
                                            reconcile_interval_s, sync_window, health, drift)
      VALUES (${s.controller}, ${s.repositoryId}, ${s.branch}, ${s.revision}, ${date(s.syncedAtMs)}, ${new Date(s.reportedAtMs)}, ${s.kind},
              ${s.selfHeal}, ${s.reconcileIntervalSeconds}, ${j(sql, s.syncWindow)}, ${s.health}, ${sql.json(s.drift ?? [])})
      ON CONFLICT (controller, repository_id, branch) DO UPDATE SET
        revision = EXCLUDED.revision, synced_at = EXCLUDED.synced_at, reported_at = EXCLUDED.reported_at, kind = EXCLUDED.kind,
        self_heal = EXCLUDED.self_heal, reconcile_interval_s = EXCLUDED.reconcile_interval_s, sync_window = EXCLUDED.sync_window,
        health = EXCLUDED.health, drift = EXCLUDED.drift
      WHERE gitops_controller_status.reported_at <= EXCLUDED.reported_at`;
  }

  /** Stores a sync report once per (controller, reportId); a replay is reported as duplicate and changes nothing. */
  async appendSyncReport(r: ControllerSyncReport): Promise<{ duplicate: boolean }> {
    const sql = this.sql as any;
    const rows = await sql`
      INSERT INTO gitops_sync_reports (report_id, controller, repository_id, branch, revision, synced_at, trigger, changed, objects, self_heal_reverts)
      VALUES (${r.reportId}, ${r.controller}, ${r.repositoryId}, ${r.branch}, ${r.revision}, ${new Date(r.syncedAtMs)}, ${r.trigger},
              ${sql.json(r.changed ?? [])}, ${sql.json(r.objects ?? [])}, ${sql.json(r.selfHealReverts ?? [])})
      ON CONFLICT (controller, report_id) DO NOTHING
      RETURNING id`;
    return { duplicate: rows.length === 0 };
  }

  async controllerStatus(controller: string, repositoryId: string, branch: string): Promise<ControllerStatus | null> {
    const [r] = await this.sql`
      SELECT * FROM gitops_controller_status WHERE controller = ${controller} AND repository_id = ${repositoryId} AND branch = ${branch}`;
    return r ? toStatus(r) : null;
  }

  async listControllerStatus(): Promise<ControllerStatus[]> {
    return (await this.sql`SELECT * FROM gitops_controller_status ORDER BY controller, repository_id, branch`).map(toStatus);
  }

  async syncReportsSince(controller: string, repositoryId: string, branch: string, sinceMs: number): Promise<ControllerSyncReport[]> {
    const rows = await this.sql`
      SELECT * FROM gitops_sync_reports
      WHERE controller = ${controller} AND repository_id = ${repositoryId} AND branch = ${branch} AND synced_at >= ${new Date(sinceMs)}
      ORDER BY synced_at, id
      LIMIT 500`;
    return rows.map(toReport);
  }
}
