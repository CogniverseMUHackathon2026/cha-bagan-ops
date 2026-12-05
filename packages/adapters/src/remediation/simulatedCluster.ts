// Remediation adapter 1/2: a simulated cluster. Holds the live value of each mesh object field per scenario
// run in Postgres (seeded from the run's configuration revisions) and applies changes to it, reversibly.
// Changes are keyed by idempotency key, so a replayed key never changes the world twice.

import type { ConfigRevision, Remediation, RemediationAction, RemediationResult } from "@ops/core";
import type { Sql } from "../db/client";

/* eslint-disable @typescript-eslint/no-explicit-any */

export type ClusterChannel = "live_cluster" | "gitops_sync" | "mesh_runtime" | "undo";

export interface ClusterObjectState {
  objectRef: string;
  field: string;
  value: string;
  version: number;
  updatedBy: string;
  updatedAtMs: number;
}

export interface ClusterChange {
  id: number;
  idempotencyKey: string;
  objectRef: string;
  field: string;
  before: string | null;
  after: string;
  channel: ClusterChannel;
  atMs: number;
}

export const objectRefOf = (r: Pick<ConfigRevision, "objectKind" | "objectName">) => `${r.objectKind}/${r.objectName}`;

/**
 * Runs fn in one transaction: a new one on a pool (sql.begin), a savepoint inside a caller's transaction (the
 * worker passes its own), so the writes commit together or not at all. R17: an API instance killed between two
 * writes must not leave half an effect behind (a changed value without its change record, or one field of a
 * multi-field revert); Postgres aborts the open transaction when the dead client's connection goes away.
 */
export async function atomically<T>(sql: Sql | any, fn: (tx: any) => Promise<T>): Promise<T> {
  if (typeof sql.begin === "function") return sql.begin(fn);
  if (typeof sql.savepoint === "function") return sql.savepoint(fn);
  return fn(sql);
}

export class SimulatedCluster {
  constructor(
    /** A pool or a transaction: the worker passes its transaction so effects commit with the outbox mark. */
    private sql: Sql | any,
    readonly runId: string,
  ) {}

  /** Seeds each (object, field) with the value its latest revision left in effect. No-op when already seeded. */
  async seed(revisions: ConfigRevision[]): Promise<void> {
    const latest = new Map<string, ConfigRevision>();
    for (const r of [...revisions].sort((a, b) => a.committedAtMs - b.committedAtMs)) latest.set(`${objectRefOf(r)}|${r.field}`, r);
    for (const r of latest.values()) {
      await this.sql`
        INSERT INTO sim_cluster_objects (run_id, object_ref, field, value, updated_by)
        VALUES (${this.runId}, ${objectRefOf(r)}, ${r.field}, ${r.currentValue}, ${"seed:" + r.id})
        ON CONFLICT (run_id, object_ref, field) DO NOTHING`;
    }
  }

  /** The same cluster bound to a transaction (or pool), so several changes can commit together. */
  withSql(sql: Sql | any): SimulatedCluster {
    return new SimulatedCluster(sql, this.runId);
  }

  async get(objectRef: string, field: string): Promise<string | null> {
    const [r] = await this.sql`SELECT value FROM sim_cluster_objects WHERE run_id = ${this.runId} AND object_ref = ${objectRef} AND field = ${field}`;
    return r ? (r.value as string) : null;
  }

  async objects(): Promise<ClusterObjectState[]> {
    const rows = await this.sql`SELECT * FROM sim_cluster_objects WHERE run_id = ${this.runId} ORDER BY object_ref, field`;
    return rows.map((r: any) => ({ objectRef: r.object_ref, field: r.field, value: r.value, version: r.version, updatedBy: r.updated_by, updatedAtMs: r.updated_at.getTime() }));
  }

  async changes(): Promise<ClusterChange[]> {
    const rows = await this.sql`SELECT * FROM sim_cluster_changes WHERE run_id = ${this.runId} ORDER BY id`;
    return rows.map((r: any) => ({
      id: Number(r.id), idempotencyKey: r.idempotency_key, objectRef: r.object_ref, field: r.field, before: r.before, after: r.after, channel: r.channel, atMs: r.at.getTime(),
    }));
  }

  /**
   * Sets one field. Returns the before/after values; if this key already changed this field, returns the
   * recorded change again without touching the object (idempotent at the adapter too).
   */
  async set(objectRef: string, field: string, value: string, key: string, channel: ClusterChannel, by: string): Promise<{ before: string | null; after: string; replayed: boolean }> {
    // The new value and its change record commit together: a value changed without a record could not be undone,
    // and a retry would read it as "the world changed since the plan" (R17 kill drill).
    return atomically(this.sql, async (tx) => {
      const [prior] = await tx`
        SELECT before, after FROM sim_cluster_changes WHERE run_id = ${this.runId} AND idempotency_key = ${key} AND object_ref = ${objectRef} AND field = ${field}`;
      if (prior) return { before: prior.before, after: prior.after, replayed: true };
      const [cur] = await tx`SELECT value FROM sim_cluster_objects WHERE run_id = ${this.runId} AND object_ref = ${objectRef} AND field = ${field}`;
      const before = cur ? (cur.value as string) : null;
      await tx`
        INSERT INTO sim_cluster_objects (run_id, object_ref, field, value, updated_by)
        VALUES (${this.runId}, ${objectRef}, ${field}, ${value}, ${by})
        ON CONFLICT (run_id, object_ref, field) DO UPDATE SET value = EXCLUDED.value, version = sim_cluster_objects.version + 1,
          updated_by = EXCLUDED.updated_by, updated_at = now()`;
      await tx`
        INSERT INTO sim_cluster_changes (run_id, idempotency_key, object_ref, field, before, after, channel)
        VALUES (${this.runId}, ${key}, ${objectRef}, ${field}, ${before}, ${value}, ${channel})`;
      return { before, after: value, replayed: false };
    });
  }

  /** Undo every field a key changed, restoring the recorded `before` values (Command.undo). */
  async undo(key: string, by: string): Promise<{ objectRef: string; field: string; restored: string | null }[]> {
    const rows = await this.sql`
      SELECT * FROM sim_cluster_changes WHERE run_id = ${this.runId} AND idempotency_key = ${key} AND channel <> 'undo' ORDER BY id DESC`;
    const out: { objectRef: string; field: string; restored: string | null }[] = [];
    for (const r of rows) {
      if (r.before === null) continue;
      await this.set(r.object_ref, r.field, r.before, `undo:${key}`, "undo", by);
      out.push({ objectRef: r.object_ref, field: r.field, restored: r.before });
    }
    return out;
  }
}

/** The Remediation port over the simulated cluster: out-of-band changes applied straight to live objects. */
export class SimulatedClusterRemediation implements Remediation {
  constructor(
    readonly cluster: SimulatedCluster,
    private channel: Exclude<ClusterChannel, "undo" | "gitops_sync"> = "live_cluster",
    private actor = "chabagan-remediator",
  ) {}

  async dryRun(action: RemediationAction): Promise<RemediationResult> {
    const field = action.field ?? "runtime";
    const before = await this.cluster.get(action.target, field);
    return {
      applied: false,
      dryRun: true,
      before: before ?? undefined,
      after: action.toValue,
      note: `Would set ${action.target} ${field}: ${before ?? "(unset)"} → ${action.toValue ?? "(unset)"} on the live cluster`,
    };
  }

  async apply(action: RemediationAction, idempotencyKey: string): Promise<RemediationResult> {
    const field = action.field ?? "runtime";
    if (action.toValue === undefined) throw new Error(`Action ${action.actionId} has no target value`);
    const r = await this.cluster.set(action.target, field, action.toValue, idempotencyKey, this.channel, this.actor);
    return {
      applied: true,
      dryRun: false,
      before: r.before ?? undefined,
      after: r.after,
      note: `${r.replayed ? "Already applied" : "Applied"} ${action.target} ${field}: ${r.before ?? "(unset)"} → ${r.after} (${this.channel})`,
    };
  }

  async undo(idempotencyKey: string) {
    return this.cluster.undo(idempotencyKey, this.actor);
  }
}
