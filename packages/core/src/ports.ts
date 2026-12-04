// Ports (hexagonal architecture). The core owns these interfaces; adapters implement them.
// Driven ports: MetricsQuery, LogQuery, TraceQuery, ChangeEvent (+ ChangeEventSource per R10 source),
// Remediation, Reasoning, Notification (+ Notifier), AuditStore, Clock, plus the stores the platform needs for its
// own state. Driving port: IncidentCommand (+ IncidentCommandHandler, CommandBus), used by the API and the UI.

import type { PlatformConfig } from "./config";
import type { IncidentState, LifecycleCommand, LifecycleError } from "./lifecycle/machine";
import type { Actor, EventContext, IncidentEvent, IncidentStatus } from "./lifecycle/types";
import type { GateDecision, SafetyContext } from "./safety/types";
import type {
  ChangeSource,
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
  /** The newest run of every scenario ever played (one per scenario id, newest first), however many runs exist. */
  latestPerScenario(): Promise<ScenarioRun[]>;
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

// ---------- driven port: notifications (Section 19 "Notification", Observer subscribers) ----------
// `Notification` above is the minimal shape the spec names; `Notifier` is the full port the adapters implement
// (console/log, webhook behind breaker + retry budget, transactional-outbox backed). It returns a receipt instead
// of void; `asNotification(notifier)` in the adapters presents any Notifier through the minimal port.

export interface NotificationMessage {
  channel: string;
  subject: string;
  body: string;
  entityId: string;
  /** Domain event that caused it (e.g. "approval_requested"), when there is one. */
  eventType?: string;
  /** Delivery is at-most-once per key at the receiver (webhook `Idempotency-Key`, outbox `dedupe_key`). */
  dedupeKey?: string;
  severity?: string;
  atMs?: number;
}

export interface NotificationReceipt {
  notifier: string;
  /** true: handed to the receiver. false with queued: stored for a worker (outbox). */
  delivered: boolean;
  queued?: boolean;
  /** true: the dedupe key was seen before; nothing new was sent or stored. */
  duplicate?: boolean;
  dedupeKey?: string;
  attempts?: number;
  detail?: string;
}

export interface Notifier {
  readonly name: string;
  /** Throws when the message could not be delivered or stored (the outbox then retries with backoff). */
  notify(message: NotificationMessage): Promise<NotificationReceipt>;
}

// ---------- driven port: change sources (R10: Git, GitOps, Kubernetes audit, feature flags) ----------
// One adapter per source (ChangeSource in types.ts). Each translates its vendor format at the boundary into the
// core ConfigRevision; core/changes fans out over every source, records what each returned or that it was
// unreachable ("unknown, not absent"), and exposes the union through the ChangeEvent port above.

export interface ChangeQuery {
  objectKind?: string;
  objectName?: string;
  sinceMs?: number;
  untilMs?: number;
}

export interface ChangeEventSource extends ChangeEvent {
  /** Which of the four R10 sources this adapter reads. */
  readonly source: ChangeSource;
  /** The concrete instance searched: repository, GitOps controller, cluster or flag service. */
  readonly name: string;
  /** Normalised changes in the run's window. Throws when the source is unreachable (never returns [] for "down"). */
  listChanges(runId: string, filter?: ChangeQuery): Promise<ConfigRevision[]>;
}

// ---------- driving port: IncidentCommand (Command pattern; API and UI drive the core through it) ----------
// A command names the incident, the actor and the lifecycle payload. A handler decides it purely: identifier and
// idempotency checks, the safety chain for commands that move an action, then the State machine. It returns the
// events to append (or the refusal events to record); it never writes state itself.

type LifecycleCommandOf<K extends LifecycleCommand["kind"]> = Extract<LifecycleCommand, { kind: K }>;

export type IncidentCommandKind = LifecycleCommand["kind"];

export interface IncidentCommandEnvelope<K extends IncidentCommandKind = IncidentCommandKind> {
  kind: K;
  incidentId: string;
  actor: Actor;
  /** The lifecycle command's own fields (everything but `kind`). */
  payload: Omit<LifecycleCommandOf<K>, "kind">;
  /** Same key + same command → the original result, nothing appended twice. Same key + different command → refused. */
  idempotencyKey?: string;
}

/** Discriminated by `kind`, so `payload` is typed per command. */
export type IncidentCommand = { [K in IncidentCommandKind]: IncidentCommandEnvelope<K> }[IncidentCommandKind];

export type IncidentCommandRefusalCode =
  | LifecycleError["code"]
  | "INCIDENT_MISMATCH"
  | "INCIDENT_NOT_FOUND"
  | "IDEMPOTENCY_KEY_REUSED"
  | "ACTION_NOT_FOUND"
  | "GUARD_REFUSED"
  | "APPROVAL_REQUIRED"
  | "ROLE_REQUIRED";

export interface IncidentCommandRefusal {
  code: IncidentCommandRefusalCode;
  message: string;
  /** Which layer refused: input validation, idempotency, the safety chain (with the guard) or the State machine. */
  by: "validation" | "idempotency" | "safety" | "lifecycle";
  guard?: string;
}

export interface IncidentCommandResult {
  ok: boolean;
  incidentId: string;
  command: IncidentCommandKind;
  /** On success the events to append; on refusal the refusal events to record (may be empty). */
  events: IncidentEvent[];
  statusBefore: IncidentStatus;
  statusAfter: IncidentStatus;
  /** The safety chain's decision, for commands that move an action (request_approval, approve, execute_auto). */
  gate?: GateDecision;
  refusal?: IncidentCommandRefusal;
  /** true: answered from the idempotency record; nothing new was appended. */
  replayed?: boolean;
  idempotencyKey?: string;
}

export interface IncidentCommandContext {
  /** Ids and time are injected (Clock port), never read from globals. */
  events: EventContext;
  /** The safety context for an action id, or null when the action is unknown. Omit: no safety chain is run. */
  safetyFor?: (actionId: string) => SafetyContext | null;
}

/** Decides one command against the current state. Pure: no I/O. */
export interface IncidentCommandHandler {
  handle(state: IncidentState, command: IncidentCommand, ctx: IncidentCommandContext): IncidentCommandResult;
}

/** The driving port the API routes and the UI call. Implementations load state, run a handler and persist. */
export interface CommandBus {
  dispatch(command: IncidentCommand): Promise<IncidentCommandResult>;
}
