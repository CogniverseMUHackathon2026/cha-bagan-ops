// Fixture adapter + anti-corruption layer: reads the compact scenario format (Appendix A.2) and
// translates it into core records. Malformed input is rejected with a clear error, never guessed.

import { readFileSync } from "node:fs";
import type { SloCounterData } from "@ops/core/src/slo/advanced/types";
import type {
  ChangeSource,
  ConfigRevision,
  LogLine,
  MetricSample,
  Outcome,
  PrincipalKind,
  RequestObservation,
  TraceSpan,
} from "@ops/core";
import { classifyPrincipal } from "@ops/core";

export interface ScenarioData {
  id: string;
  title: string;
  description: string;
  windowStartMs: number;
  windowEndMs: number;
  evaluationMs: number;
  requests: RequestObservation[];
  metrics: MetricSample[];
  logs: LogLine[];
  spans: TraceSpan[];
  revisions: ConfigRevision[];
  context: Record<string, unknown>;
}

export class FixtureFormatError extends Error {}

const REQUIRED_COLUMNS = ["timestamp", "route", "service", "outcome", "attempt_number", "is_canary", "mesh_rejected"];

function parseTime(value: unknown, field: string): number {
  if (typeof value !== "string" || !/[+-]\d{2}:\d{2}$|Z$/.test(value)) {
    throw new FixtureFormatError(`${field}: expected an offset-aware ISO 8601 timestamp, got ${JSON.stringify(value)}`);
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new FixtureFormatError(`${field}: unparseable timestamp ${value}`);
  return ms;
}
const optTime = (v: unknown, field: string) => (v == null ? undefined : parseTime(v, field));

export function loadScenarioFile(path: string): ScenarioData {
  return parseScenario(JSON.parse(readFileSync(path, "utf-8")));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseScenario(doc: any): ScenarioData {
  const windowStartMs = parseTime(doc?.window?.start, "window.start");
  const windowEndMs = parseTime(doc?.window?.end, "window.end");
  const evaluationMs = doc.evaluation_time ? parseTime(doc.evaluation_time, "evaluation_time") : windowEndMs;

  const columns: string[] = doc?.request_observations?.columns;
  if (!Array.isArray(columns)) throw new FixtureFormatError("request_observations.columns missing");
  for (const c of REQUIRED_COLUMNS) {
    if (!columns.includes(c)) throw new FixtureFormatError(`request_observations is missing required column "${c}"`);
  }
  const col = Object.fromEntries(columns.map((c, i) => [c, i])) as Record<string, number>;
  const get = (row: unknown[], c: string) => (col[c] === undefined ? undefined : row[col[c]]);

  const requests: RequestObservation[] = (doc.request_observations.rows as unknown[][]).map((row, n) => {
    const outcome = get(row, "outcome");
    if (outcome !== "success" && outcome !== "error") {
      throw new FixtureFormatError(`row ${n + 1}: outcome must be "success" or "error", got ${JSON.stringify(outcome)}`);
    }
    return {
      id: `REQ-${String(n + 1).padStart(5, "0")}`,
      tsMs: windowStartMs + Number(get(row, "timestamp")) * 1000,
      route: String(get(row, "route")),
      service: String(get(row, "service")),
      outcome: outcome as Outcome,
      attemptNumber: Number(get(row, "attempt_number")),
      isCanary: get(row, "is_canary") === true,
      meshRejected: get(row, "mesh_rejected") === true,
      latencyMs: Number(get(row, "latency_ms") ?? 0),
      statusCode: get(row, "status_code") as number | undefined,
      responseFlags: get(row, "response_flags") as string | undefined,
      requestId: get(row, "request_id") as string | undefined,
      merchantId: get(row, "merchant_id") as string | undefined,
      pod: get(row, "pod") as string | undefined,
    };
  });
  if (col.request_id === undefined) chainRetryAttempts(requests);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const metrics: MetricSample[] = (doc.metric_series ?? []).map((m: any) => ({
    id: m.id,
    name: m.name,
    labels: m.labels ?? {},
    windowStartMs: parseTime(m.window_start, `${m.id}.window_start`),
    windowEndMs: parseTime(m.window_end, `${m.id}.window_end`),
    value: Number(m.value),
  }));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const logs: LogLine[] = (doc.log_lines ?? []).map((l: any) => ({
    id: l.id,
    tsMs: parseTime(l.timestamp, `${l.id}.timestamp`),
    service: l.service,
    level: l.level,
    message: String(l.message),
    traceId: l.trace_id ?? undefined,
  }));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const spans: TraceSpan[] = (doc.trace_spans ?? []).map((s: any) => ({
    id: s.id,
    traceId: s.trace_id,
    spanId: s.span_id,
    parentSpanId: s.parent_span_id ?? null,
    service: s.service,
    spanKind: s.span_kind,
    statusCode: s.status_code,
    attributes: s.attributes ?? {},
  }));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const revisions: ConfigRevision[] = (doc.config_revisions ?? []).map((c: any) => ({
    id: c.id,
    source: (c.source ?? "git") as ChangeSource,
    repository: c.repository,
    path: c.path,
    objectKind: c.object_kind,
    objectName: c.object_name,
    field: c.field,
    previousValue: String(c.previous_value),
    currentValue: String(c.current_value),
    commitSha: c.commit_sha,
    author: c.author,
    // author_kind is not a Section 10 field: when absent, classify the author name (unknown stays "human", the old default).
    authorKind: (c.author_kind ?? declaredOrInferredKind(c.author)) as PrincipalKind,
    mergedBy: c.merged_by,
    committedAtMs: parseTime(c.committed_at, `${c.id}.committed_at`),
    mergedAtMs: optTime(c.merged_at, `${c.id}.merged_at`),
    syncedAtMs: optTime(c.synced_at, `${c.id}.synced_at`),
    message: String(c.message),
    isEmergency: c.is_emergency === true,
    changeRecordId: c.change_record_id,
  }));

  return {
    id: String(doc.scenario?.id ?? "?"),
    title: String(doc.scenario?.title ?? ""),
    description: String(doc.scenario?.description ?? ""),
    windowStartMs,
    windowEndMs,
    evaluationMs,
    requests,
    metrics,
    logs,
    spans,
    revisions,
    context: doc.context ?? {},
  };
}

/**
 * Tolerance for the eight-column Appendix A form, which has no request_id. Retries are linked the way the
 * shipped rows are written: attempt n (n > 1) continues the most recent open request on the same service and
 * route whose attempt n-1 failed. Each chain is keyed by its first attempt's derived id (REQ-…), the same key
 * the SLI uses for an unlinked first attempt. An attempt with no such predecessor is left unlinked.
 */
export function chainRetryAttempts(requests: RequestObservation[]): void {
  const open = new Map<string, { key: string; attempt: number }[]>();
  for (const r of requests) {
    const lane = `${r.service}\u0000${r.route}`;
    const chains = open.get(lane) ?? [];
    if (r.attemptNumber <= 1) {
      r.requestId = r.id;
      if (r.outcome === "error") chains.push({ key: r.id, attempt: r.attemptNumber });
    } else {
      let i = chains.length - 1;
      while (i >= 0 && chains[i].attempt !== r.attemptNumber - 1) i--;
      if (i >= 0) {
        const c = chains[i];
        r.requestId = c.key;
        if (r.outcome === "error") c.attempt = r.attemptNumber;
        else chains.splice(i, 1);
      }
    }
    open.set(lane, chains);
  }
}

// ---------- R8: 72 h of 1-minute counters (fixtures/advanced/slo-72h.json) ----------
// Additive: translates the counter fixture into core R8 records. Columns are located by name; a missing
// column or a non-numeric count is rejected, never guessed.


export function loadSloCountersFile(path: string): SloCounterData {
  return parseSloCounters(JSON.parse(readFileSync(path, "utf-8")));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseSloCounters(doc: any): SloCounterData {
  const startMs = parseTime(doc?.window?.start, "window.start");
  const endMs = parseTime(doc?.window?.end, "window.end");
  const stepMs = Number(doc?.window?.step_seconds ?? 60) * 1000;
  if (!(stepMs > 0)) throw new FixtureFormatError("window.step_seconds must be positive");
  const minutes = Number(doc?.window?.minutes ?? Math.round((endMs - startMs) / stepMs));
  const table = (name: string, required: string[]) => {
    const t = doc?.[name];
    const cols: string[] = t?.columns;
    if (!Array.isArray(cols) || !Array.isArray(t?.rows)) throw new FixtureFormatError(`${name}: columns/rows missing`);
    for (const c of required) if (!cols.includes(c)) throw new FixtureFormatError(`${name} is missing required column "${c}"`);
    const at = Object.fromEntries(cols.map((c, i) => [c, i])) as Record<string, number>;
    return { cols, rows: t.rows as unknown[][], at };
  };
  const num = (v: unknown, where: string) => {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new FixtureFormatError(`${where}: expected a number, got ${JSON.stringify(v)}`);
    return n;
  };

  const e = table("edge_counters", ["minute", "route", "requests_total", "errors_total"]);
  const edge = e.rows.map((r, i) => ({
    minute: num(r[e.at.minute], `edge_counters row ${i + 1}`),
    route: String(r[e.at.route]),
    requestsTotal: num(r[e.at.requests_total], `edge_counters row ${i + 1}`),
    errorsTotal: num(r[e.at.errors_total], `edge_counters row ${i + 1}`),
  }));

  const l = table("latency_histogram", ["minute"]);
  const bucketCols = l.cols.filter((c) => /^le_/.test(c));
  if (bucketCols.length === 0) throw new FixtureFormatError("latency_histogram has no le_* bucket columns");
  const le = bucketCols.map((c) => (/inf$/i.test(c) ? Infinity : num(c.slice(3), `latency_histogram column ${c}`)));
  const order = le.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
  const latency = l.rows.map((r, i) => ({
    minute: num(r[l.at.minute], `latency_histogram row ${i + 1}`),
    le: order.map(([v]) => v),
    counts: order.map(([, k]) => num(r[l.at[bucketCols[k]]], `latency_histogram row ${i + 1}`)),
  }));

  const m = table("merchant_counters", ["minute", "merchant_id", "requests", "errors"]);
  const merchants = m.rows.map((r, i) => ({
    minute: num(r[m.at.minute], `merchant_counters row ${i + 1}`),
    merchantId: String(r[m.at.merchant_id]),
    requests: num(r[m.at.requests], `merchant_counters row ${i + 1}`),
    errors: num(r[m.at.errors], `merchant_counters row ${i + 1}`),
  }));

  return { startMs, endMs, stepMs, minutes, edge, latency, merchants };
}

function declaredOrInferredKind(author: unknown): PrincipalKind {
  const k = classifyPrincipal(typeof author === "string" ? author : undefined);
  return k === "unknown" ? "human" : k;
}
