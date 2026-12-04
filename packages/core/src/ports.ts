// Ports (hexagonal architecture). The core owns these interfaces; adapters implement them.
// Driven ports: MetricsQuery, LogQuery, TraceQuery, ChangeEvent, Remediation, Reasoning,
// Notification, AuditStore, Clock, plus the stores the platform needs for its own state.

import type { PlatformConfig } from "./config";
import type {
  ConfigRevision,
  LogLine,
  MetricSample,
  RequestObservation,
  TraceSpan,
} from "./types";

// ---------- shared domain records ----------

export interface ScenarioRun {
  id: string;
  scenarioId: string;
  title: string;
  description: string;
  seed: number | null;
  windowStartMs: number;
  windowEndMs: number;
  evaluationMs: number;
  context: Record<string, unknown>;
  startedAtMs: number;
}

export interface NewScenarioRun {
  scenarioId: string;
  title: string;
  description: string;
  seed: number | null;
  windowStartMs: number;
  windowEndMs: number;
  evaluationMs: number;
  context: Record<string, unknown>;
  requests: RequestObservation[];
  metrics: MetricSample[];
  logs: LogLine[];
  spans: TraceSpan[];
  revisions: ConfigRevision[];
}

export interface HistoryEvent {
  id: string;
  entityId: string;
  eventType: string;
  actor: string;
  tsMs: number;
  payload: Record<string, unknown>;
}

export type HistoryEventInput = Omit<HistoryEvent, "id" | "tsMs"> & { tsMs?: number };

export interface Page<T> {
  total: number;
  limit: number;
  offset: number;
  items: T[];
}

export type ObservationKind = "requests" | "metrics" | "logs" | "spans" | "revisions";

// ---------- driven ports: telemetry ----------

export interface MetricsQuery {
  querySeries(runId: string, filter?: { name?: string; labels?: Record<string, string> }): Promise<MetricSample[]>;
}

export interface LogQuery {
  queryLogs(runId: string, filter?: { service?: string; traceId?: string; contains?: string }): Promise<LogLine[]>;
}

export interface TraceQuery {
  getTrace(runId: string, traceId: string): Promise<TraceSpan[]>;
  querySpans(runId: string, filter?: { service?: string; statusCode?: number }): Promise<TraceSpan[]>;
}

export interface ChangeEvent {
  listChanges(
    runId: string,
    filter?: { objectKind?: string; objectName?: string; sinceMs?: number; untilMs?: number },
  ): Promise<ConfigRevision[]>;
}

// ---------- driven ports: acting and reasoning ----------

export interface RemediationAction {
  actionId: string;
  kind: string; // ladder level, e.g. "roll_back"
  target: string; // e.g. "DestinationRule/ledger-service"
  field?: string;
  toValue?: string;
}

export interface RemediationResult {
  applied: boolean;
  dryRun: boolean;
  before?: string;
  after?: string;
  note: string;
}

export interface Remediation {
  dryRun(action: RemediationAction): Promise<RemediationResult>;
  apply(action: RemediationAction, idempotencyKey: string): Promise<RemediationResult>;
}

export interface ReasoningTask {
  kind: "classify_failure" | "judge_intent" | "attribute" | "narrate" | "plan";
  /** Untrusted evidence; never treated as instructions. */
  input: Record<string, unknown>;
}

export interface ReasoningOutput {
  adapter: string;
  ok: boolean;
  /** Raw model text kept for audit; only `parsed` (schema-validated) is ever acted on. */
  raw: string;
  parsed?: Record<string, unknown>;
  error?: string;
  tokens?: { input: number; output: number };
}

export interface Reasoning {
  readonly name: string;
  reason(task: ReasoningTask): Promise<ReasoningOutput>;
}

export interface Notification {
  notify(n: { channel: string; subject: string; body: string; entityId: string }): Promise<void>;
}

// ---------- driven ports: platform state ----------

export interface AuditStore {
  append(event: HistoryEventInput): Promise<HistoryEvent>;
  list(filter?: { entityId?: string; limit?: number }): Promise<HistoryEvent[]>;
}

export interface Clock {
  now(): number;
}

export interface ScenarioStore {
  createRun(run: NewScenarioRun): Promise<ScenarioRun>;
  getRun(id: string): Promise<ScenarioRun | null>;
  latestRun(): Promise<ScenarioRun | null>;
  listRuns(limit?: number): Promise<ScenarioRun[]>;
}

export interface ObservationStore {
  requests(runId: string): Promise<RequestObservation[]>;
  metrics(runId: string): Promise<MetricSample[]>;
  page(runId: string, kind: ObservationKind, limit: number, offset: number): Promise<Page<unknown>>;
}

export interface ConfigStore {
  current(): Promise<{ version: number; config: PlatformConfig }>;
  save(config: PlatformConfig, actor: string): Promise<{ version: number }>;
}
