// Postgres implementations of the core's storage and telemetry-query ports.

import { randomUUID } from "node:crypto";
import type {
  AuditStore,
  ChangeEvent,
  ConfigRevision,
  ConfigStore,
  HistoryEvent,
  HistoryEventInput,
  LogLine,
  LogQuery,
  MetricSample,
  MetricsQuery,
  NewScenarioRun,
  ObservationKind,
  ObservationStore,
  Page,
  PlatformConfig,
  PrincipalKind,
  RequestObservation,
  ScenarioRun,
  ScenarioStore,
  TraceQuery,
  TraceSpan,
  ChangeSource,
} from "@ops/core";
import type { Sql } from "./client";

const CHUNK = 2000;
const ms = (d: Date | null | undefined) => (d ? d.getTime() : undefined);
const date = (x: number | undefined) => (x === undefined ? null : new Date(x));

/* eslint-disable @typescript-eslint/no-explicit-any */

// ---------- mappers ----------

function toRun(r: any): ScenarioRun {
  return {
    id: r.id,
    scenarioId: r.scenario_id,
    title: r.title,
    description: r.description,
    seed: r.seed,
    windowStartMs: r.window_start.getTime(),
    windowEndMs: r.window_end.getTime(),
    evaluationMs: r.evaluation_time.getTime(),
    context: r.context ?? {},
    startedAtMs: r.started_at.getTime(),
  };
}

function toRequest(r: any): RequestObservation {
  return {
    id: r.id,
    tsMs: r.ts.getTime(),
    route: r.route,
    service: r.service,
    outcome: r.outcome,
    attemptNumber: r.attempt_number,
    isCanary: r.is_canary,
    meshRejected: r.mesh_rejected,
    latencyMs: r.latency_ms,
    statusCode: r.status_code ?? undefined,
    responseFlags: r.response_flags ?? undefined,
    requestId: r.request_id ?? undefined,
    merchantId: r.merchant_id ?? undefined,
    pod: r.pod ?? undefined,
  };
}

function toMetric(r: any): MetricSample {
  return {
    id: r.id,
    name: r.name,
    labels: r.labels ?? {},
    windowStartMs: r.window_start.getTime(),
    windowEndMs: r.window_end.getTime(),
    value: Number(r.value),
  };
}

function toLog(r: any): LogLine {
  return { id: r.id, tsMs: r.ts.getTime(), service: r.service, level: r.level, message: r.message, traceId: r.trace_id ?? undefined };
}

function toSpan(r: any): TraceSpan {
  return {
    id: r.id,
    traceId: r.trace_id,
    spanId: r.span_id,
    parentSpanId: r.parent_span_id,
    service: r.service,
    spanKind: r.span_kind,
    statusCode: r.status_code ?? undefined,
    attributes: r.attributes ?? {},
  };
}

function toRevision(r: any): ConfigRevision {
  return {
    id: r.id,
    source: r.source as ChangeSource,
    repository: r.repository,
    path: r.path,
    objectKind: r.object_kind,
    objectName: r.object_name,
    field: r.field,
    previousValue: r.previous_value,
    currentValue: r.current_value,
    commitSha: r.commit_sha,
    author: r.author,
    authorKind: r.author_kind as PrincipalKind,
    mergedBy: r.merged_by ?? undefined,
    committedAtMs: r.committed_at.getTime(),
    mergedAtMs: ms(r.merged_at),
    syncedAtMs: ms(r.synced_at),
    message: r.message,
    isEmergency: r.is_emergency,
    changeRecordId: r.change_record_id ?? undefined,
  };
}

function toEvent(r: any): HistoryEvent {
  return {
    id: r.id,
    entityId: r.entity_id,
    eventType: r.event_type,
    actor: r.actor,
    tsMs: r.ts.getTime(),
    payload: r.payload ?? {},
  };
}

function newRunId(scenarioId: string): string {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  return `RUN-${scenarioId}-${stamp}-${randomUUID().slice(0, 4)}`;
}

async function insertChunked(tx: Sql, table: string, rows: Record<string, unknown>[]) {
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    await tx`INSERT INTO ${tx(table)} ${tx(chunk as any)}`;
  }
}

/** Rows per unnest() statement: one array parameter per column, so the parameter count stays at 15. */
const BULK_CHUNK = 50_000;

/** COPY text format: tab-separated, \N for NULL, backslash escapes. */
const copyField = (v: string | number | boolean | null | undefined): string =>
  v === null || v === undefined ? "\\N" : String(v).replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\n/g, "\\n").replace(/\r/g, "\\r");

/**
 * Request observations are the bulk of a replay (30k rows). They stream in with COPY … FROM STDIN inside the
 * run's transaction (one round trip, no per-row parameters). If the driver cannot COPY, one INSERT … SELECT
 * FROM unnest(column arrays) per 50k rows is the fallback (~2.5× faster than the row helper on its own).
 */
async function insertRequestsBulk(tx: any, runId: string, all: RequestObservation[]) {
  if (all.length === 0) return;
  let copied = false;
  try {
    const stream = await tx`
      COPY request_observations (run_id, id, ts, route, service, outcome, attempt_number, is_canary, mesh_rejected,
                                 latency_ms, status_code, response_flags, request_id, merchant_id, pod) FROM STDIN`.writable();
    await new Promise<void>((resolveDone, reject) => {
      stream.on("error", reject);
      stream.on("finish", () => resolveDone());
      const LINES = 4000;
      let i = 0;
      const pump = () => {
        while (i < all.length) {
          const end = Math.min(all.length, i + LINES);
          let chunk = "";
          for (; i < end; i++) {
            const r = all[i];
            chunk +=
              [runId, r.id, new Date(r.tsMs).toISOString(), r.route, r.service, r.outcome, r.attemptNumber, r.isCanary, r.meshRejected,
                Math.round(r.latencyMs), r.statusCode ?? null, r.responseFlags ?? null, r.requestId ?? null, r.merchantId ?? null, r.pod ?? null]
                .map(copyField)
                .join("\t") + "\n";
          }
          if (!stream.write(chunk)) {
            stream.once("drain", pump);
            return;
          }
        }
        stream.end();
      };
      pump();
    });
    copied = true;
  } catch (e) {
    // A failed COPY aborts the transaction, so only fall back when COPY never started (driver without support).
    if (copied || !(e instanceof TypeError)) throw e;
  }
  if (copied) return;
  await insertRequestsUnnest(tx, runId, all);
}

async function insertRequestsUnnest(tx: any, runId: string, all: RequestObservation[]) {
  for (let i = 0; i < all.length; i += BULK_CHUNK) {
    const rs = all.slice(i, i + BULK_CHUNK);
    const col = <T>(f: (r: RequestObservation) => T) => rs.map(f);
    await tx`
      INSERT INTO request_observations (run_id, id, ts, route, service, outcome, attempt_number, is_canary, mesh_rejected,
                                        latency_ms, status_code, response_flags, request_id, merchant_id, pod)
      SELECT ${runId}, * FROM unnest(
        ${col((r) => r.id)}::text[],
        ${col((r) => new Date(r.tsMs).toISOString())}::timestamptz[],
        ${col((r) => r.route)}::text[],
        ${col((r) => r.service)}::text[],
        ${col((r) => r.outcome)}::text[],
        ${col((r) => r.attemptNumber)}::int[],
        ${col((r) => r.isCanary)}::bool[],
        ${col((r) => r.meshRejected)}::bool[],
        ${col((r) => Math.round(r.latencyMs))}::int[],
        ${col((r) => r.statusCode ?? null)}::int[],
        ${col((r) => r.responseFlags ?? null)}::text[],
        ${col((r) => r.requestId ?? null)}::text[],
        ${col((r) => r.merchantId ?? null)}::text[],
        ${col((r) => r.pod ?? null)}::text[]
      )`;
  }
}

// ---------- stores ----------

export class PgScenarioStore implements ScenarioStore {
  constructor(private sql: Sql) {}

  async createRun(run: NewScenarioRun): Promise<ScenarioRun> {
    const id = newRunId(run.scenarioId);
    let created: ScenarioRun | null = null;
    await this.sql.begin(async (tx: any) => {
      const [row] = await tx`
        INSERT INTO scenario_runs (id, scenario_id, title, description, seed, window_start, window_end, evaluation_time, context)
        VALUES (${id}, ${run.scenarioId}, ${run.title}, ${run.description}, ${run.seed},
                ${new Date(run.windowStartMs)}, ${new Date(run.windowEndMs)}, ${new Date(run.evaluationMs)},
                ${tx.json(run.context as any)})
        RETURNING *`;
      created = toRun(row);
      await insertRequestsBulk(tx, id, run.requests);
      await insertChunked(
        tx,
        "metric_series",
        run.metrics.map((m) => ({
          run_id: id,
          id: m.id,
          name: m.name,
          labels: tx.json(m.labels),
          window_start: new Date(m.windowStartMs),
          window_end: new Date(m.windowEndMs),
          value: m.value,
        })),
      );
      await insertChunked(
        tx,
        "log_lines",
        run.logs.map((l) => ({
          run_id: id,
          id: l.id,
          ts: new Date(l.tsMs),
          service: l.service,
          level: l.level,
          message: l.message,
          trace_id: l.traceId ?? null,
        })),
      );
      await insertChunked(
        tx,
        "trace_spans",
        run.spans.map((s) => ({
          run_id: id,
          id: s.id,
          trace_id: s.traceId,
          span_id: s.spanId,
          parent_span_id: s.parentSpanId ?? null,
          service: s.service,
          span_kind: s.spanKind,
          status_code: s.statusCode ?? null,
          attributes: tx.json(s.attributes),
        })),
      );
      await insertChunked(
        tx,
        "config_revisions",
        run.revisions.map((c) => ({
          run_id: id,
          id: c.id,
          source: c.source,
          repository: c.repository,
          path: c.path,
          object_kind: c.objectKind,
          object_name: c.objectName,
          field: c.field,
          previous_value: c.previousValue,
          current_value: c.currentValue,
          commit_sha: c.commitSha,
          author: c.author,
          author_kind: c.authorKind,
          merged_by: c.mergedBy ?? null,
          committed_at: new Date(c.committedAtMs),
          merged_at: date(c.mergedAtMs),
          synced_at: date(c.syncedAtMs),
          message: c.message,
          is_emergency: c.isEmergency,
          change_record_id: c.changeRecordId ?? null,
        })),
      );
    });
    return created!;
  }

  async getRun(id: string) {
    const [row] = await this.sql`SELECT * FROM scenario_runs WHERE id = ${id}`;
    return row ? toRun(row) : null;
  }

  async latestRun() {
    const [row] = await this.sql`SELECT * FROM scenario_runs ORDER BY started_at DESC LIMIT 1`;
    return row ? toRun(row) : null;
  }

  async listRuns(limit = 50) {
    const rows = await this.sql`SELECT * FROM scenario_runs ORDER BY started_at DESC LIMIT ${limit}`;
    return rows.map(toRun);
  }

  async latestPerScenario() {
    const rows = await this.sql`
      SELECT * FROM (SELECT DISTINCT ON (scenario_id) * FROM scenario_runs ORDER BY scenario_id, started_at DESC) latest
      ORDER BY started_at DESC`;
    return rows.map(toRun);
  }
}

const KIND_TABLE: Record<ObservationKind, { table: string; order: string; map: (r: any) => unknown }> = {
  requests: { table: "request_observations", order: "id", map: toRequest },
  metrics: { table: "metric_series", order: "id", map: toMetric },
  logs: { table: "log_lines", order: "ts, id", map: toLog },
  spans: { table: "trace_spans", order: "trace_id, id", map: toSpan },
  revisions: { table: "config_revisions", order: "committed_at, id", map: toRevision },
};

export class PgObservationStore implements ObservationStore, MetricsQuery, LogQuery, TraceQuery, ChangeEvent {
  constructor(private sql: Sql) {}

  async requests(runId: string) {
    const rows = await this.sql`SELECT * FROM request_observations WHERE run_id = ${runId} ORDER BY id`;
    return rows.map(toRequest);
  }

  async metrics(runId: string) {
    const rows = await this.sql`SELECT * FROM metric_series WHERE run_id = ${runId} ORDER BY id`;
    return rows.map(toMetric);
  }

  async page(runId: string, kind: ObservationKind, limit: number, offset: number): Promise<Page<unknown>> {
    const spec = KIND_TABLE[kind];
    const [{ count }] = await this.sql`SELECT count(*)::int AS count FROM ${this.sql(spec.table)} WHERE run_id = ${runId}`;
    const rows = await this.sql.unsafe(
      `SELECT * FROM ${spec.table} WHERE run_id = $1 ORDER BY ${spec.order} LIMIT $2 OFFSET $3`,
      [runId, limit, offset],
    );
    return { total: count, limit, offset, items: rows.map(spec.map) };
  }

  // MetricsQuery
  async querySeries(runId: string, filter: { name?: string; labels?: Record<string, string> } = {}) {
    const rows = await this.sql`
      SELECT * FROM metric_series WHERE run_id = ${runId}
      ${filter.name ? this.sql`AND name = ${filter.name}` : this.sql``}
      ${filter.labels ? this.sql`AND labels @> ${this.sql.json(filter.labels)}` : this.sql``}
      ORDER BY id`;
    return rows.map(toMetric);
  }

  // LogQuery
  async queryLogs(runId: string, filter: { service?: string; traceId?: string; contains?: string } = {}) {
    const rows = await this.sql`
      SELECT * FROM log_lines WHERE run_id = ${runId}
      ${filter.service ? this.sql`AND service = ${filter.service}` : this.sql``}
      ${filter.traceId ? this.sql`AND trace_id = ${filter.traceId}` : this.sql``}
      ${filter.contains ? this.sql`AND message ILIKE ${"%" + filter.contains + "%"}` : this.sql``}
      ORDER BY ts, id`;
    return rows.map(toLog);
  }

  // TraceQuery
  async getTrace(runId: string, traceId: string) {
    const rows = await this.sql`SELECT * FROM trace_spans WHERE run_id = ${runId} AND trace_id = ${traceId} ORDER BY id`;
    return rows.map(toSpan);
  }

  async querySpans(runId: string, filter: { service?: string; statusCode?: number } = {}) {
    const rows = await this.sql`
      SELECT * FROM trace_spans WHERE run_id = ${runId}
      ${filter.service ? this.sql`AND service = ${filter.service}` : this.sql``}
      ${filter.statusCode !== undefined ? this.sql`AND status_code = ${filter.statusCode}` : this.sql``}
      ORDER BY trace_id, id`;
    return rows.map(toSpan);
  }

  // ChangeEvent
  async listChanges(
    runId: string,
    filter: { objectKind?: string; objectName?: string; sinceMs?: number; untilMs?: number } = {},
  ) {
    const rows = await this.sql`
      SELECT * FROM config_revisions WHERE run_id = ${runId}
      ${filter.objectKind ? this.sql`AND object_kind = ${filter.objectKind}` : this.sql``}
      ${filter.objectName ? this.sql`AND object_name = ${filter.objectName}` : this.sql``}
      ${filter.sinceMs !== undefined ? this.sql`AND committed_at >= ${new Date(filter.sinceMs)}` : this.sql``}
      ${filter.untilMs !== undefined ? this.sql`AND committed_at <= ${new Date(filter.untilMs)}` : this.sql``}
      ORDER BY committed_at, id`;
    return rows.map(toRevision);
  }
}

export class PgAuditStore implements AuditStore {
  constructor(private sql: Sql) {}

  async append(e: HistoryEventInput): Promise<HistoryEvent> {
    const id = `EVT-${randomUUID()}`;
    const [row] = await this.sql`
      INSERT INTO history_events (id, entity_id, event_type, actor, ts, payload)
      VALUES (${id}, ${e.entityId}, ${e.eventType}, ${e.actor}, ${new Date(e.tsMs ?? Date.now())},
              ${this.sql.json(e.payload as any)})
      RETURNING *`;
    return toEvent(row);
  }

  async list(filter: { entityId?: string; limit?: number } = {}) {
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 1000);
    const rows = await this.sql`
      SELECT * FROM history_events
      ${filter.entityId ? this.sql`WHERE entity_id = ${filter.entityId}` : this.sql``}
      ORDER BY seq DESC LIMIT ${limit}`;
    return rows.map(toEvent);
  }
}

export class PgConfigStore implements ConfigStore {
  constructor(private sql: Sql) {}

  async current() {
    const [row] = await this.sql`SELECT version, config FROM platform_config ORDER BY version DESC LIMIT 1`;
    if (!row) throw new Error("No platform configuration stored yet");
    return { version: row.version as number, config: row.config as PlatformConfig };
  }

  /** Stores `config` as version 1 only when nothing is stored yet; safe when several instances start at once. */
  async seedIfEmpty(config: PlatformConfig, actor: string): Promise<number | null> {
    return this.sql.begin(async (tx: any) => {
      await tx`SELECT pg_advisory_xact_lock(727273)`;
      const [{ count }] = await tx`SELECT count(*)::int AS count FROM platform_config`;
      if (count > 0) return null;
      const [row] = await tx`
        INSERT INTO platform_config (config, actor) VALUES (${tx.json(config as any)}, ${actor}) RETURNING version`;
      return row.version as number;
    }) as Promise<number | null>;
  }

  async save(config: PlatformConfig, actor: string) {
    const [row] = await this.sql`
      INSERT INTO platform_config (config, actor) VALUES (${this.sql.json(config as any)}, ${actor}) RETURNING version`;
    return { version: row.version as number };
  }
}
