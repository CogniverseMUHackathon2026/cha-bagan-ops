// Incident commands (the IncidentCommand driving port). Each one follows the Section 12 validation order:
// field presence/type → identifier resolution → idempotency → authorisation and approval → state preconditions.
// State changes only through the core's dispatch(); every refusal that matters is recorded as an event.

import {
  actionDigest,
  afterExecutionFailure,
  allowedCommands,
  classify,
  digestOf,
  executeOnce,
  fold,
  makeEvent,
  nextAttempt,
  resolveRules,
  revertResolutionAction,
  sloPolicyFor,
  verifyRecovery,
  type Actor,
  type ApprovalGrant,
  type AttributionRef,
  type ConfigRevision,
  type ExecutionOutcome,
  type IncidentEvent,
  type IncidentState,
  type LifecycleCommand,
  type LifecycleError,
  type OperatorCorrection,
  type ProposedAction,
  type RemediationAction,
  type RemediationAttempt,
  type RemediationCommand,
  type RemediationPlan,
  type RevertAnalysis,
  type IndicatorSnapshot,
} from "@ops/core";
import { ConcurrencyError, PgIdempotencyStore, type AppendOptions, type IncidentRow } from "@ops/adapters/src/db/incidentStore";
import { SimulatedCluster, SimulatedClusterRemediation } from "@ops/adapters/src/remediation/simulatedCluster";
import { GitPullRequestRemediation, GitPullRequestStore, gitRevertDryRun } from "@ops/adapters/src/remediation/gitPullRequest";
import type { LiveRemediation } from "@ops/adapters/src/db/liveRemediationStore";
import type { GitOpsRemediationRecord } from "@ops/core";
import { routeFor } from "../gitops/route";
import { activeFor, brief as gitopsBrief, createRemediation, driveInline, gitopsVerificationFacts, prepareGitOps, settleGitOpsVerification, type GitOpsPrep } from "../gitops/remediations";
import { recordSelfHealRevert } from "../telemetry";
import { isLiveFeed } from "../scenarios";
import { liveTargetProblem } from "../liveTargets";
import { assertKnownFields } from "../http";
import { HUMAN_ROLES, parseActor, requireHuman, requireKnownActor, holdersOf } from "./actors";
import { VERIFICATION_HOLD, parseHoldMs, requireSnapshotReporter } from "./verificationPolicy";
import type { IncidentCtx } from "./context";
import { HttpError, badRequest, conflict, forbidden, notFound, unprocessable } from "./errors";
import { appendCompletion, completionMissing, recoverableOutcome } from "./completion";
import {
  PLATFORM,
  approvalGrantFor,
  approverRoleFor,
  assertStatus,
  buildPlan,
  eventCtx,
  gateFor,
  isForwardFix,
  listItem,
  loadIncident,
  recommendedAction,
  revertAnalysisFor,
  run,
  targetRevisionFor,
  type Loaded,
} from "./service";

type Body = Record<string, unknown> | null;

// ---------- small helpers ----------

function str(body: Body, field: string, opts: { required?: boolean; max?: number } = {}): string | undefined {
  const v = body?.[field];
  if (v === undefined || v === null || v === "") {
    if (opts.required) throw unprocessable("FIELD_REQUIRED", `${field} is required`, `Send "${field}" as a non-empty string`);
    return undefined;
  }
  if (typeof v !== "string" || !v.trim()) throw unprocessable("INVALID_FIELD", `${field} must be a non-empty string`, `Got ${JSON.stringify(v)}`);
  if (opts.max && v.length > opts.max) throw unprocessable("INVALID_FIELD", `${field} is too long`, `At most ${opts.max} characters`);
  return v.trim();
}

function strList(body: Body, field: string): string[] | undefined {
  const v = body?.[field];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim())) {
    throw unprocessable("INVALID_FIELD", `${field} must be an array of non-empty strings`, `Got ${JSON.stringify(v)}`);
  }
  return v.map((x: string) => x.trim());
}

function oneOf<T extends string>(body: Body, field: string, values: readonly T[], fallback?: T): T {
  const v = body?.[field] ?? fallback;
  if (v === undefined) throw unprocessable("FIELD_REQUIRED", `${field} is required`, `Use one of: ${values.join(", ")}`);
  if (typeof v !== "string" || !(values as readonly string[]).includes(v)) {
    throw unprocessable("INVALID_FIELD", `${field} "${String(v)}" is not valid`, `Use one of: ${values.join(", ")}`);
  }
  return v as T;
}

/** A body value that is a scalar the caller may send as a string or a number/boolean (normalised to a string). */
function scalar(body: Body, field: string): string | undefined {
  const v = body?.[field];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "boolean") return String(v);
  if (typeof v !== "string" || !v.trim()) throw unprocessable("INVALID_FIELD", `${field} must be a string or a number`, `Got ${JSON.stringify(v)}`);
  if (v.length > 500) throw unprocessable("INVALID_FIELD", `${field} is too long`, "At most 500 characters");
  return v.trim();
}

/** "200" = "200.0" = 200; otherwise exact (trimmed) string equality. */
function sameValue(a: string, b: string): boolean {
  if (a.trim() === b.trim()) return true;
  const num = /^-?\d+(\.\d+)?$/;
  return num.test(a.trim()) && num.test(b.trim()) && Number(a) === Number(b);
}

const ACTOR_FIELDS = ["actor", "role", "actor_kind"] as const;
/** The body contract per command (Section 12: "explain which field needs correction" — an unknown field is never ignored). */
const FIELDS = {
  attribution: [...ACTOR_FIELDS, "decision", "object_kind", "object_name", "field", "previous_value", "current_value", "change_event", "ruled_out", "evidence", "reason", "note", "missing"],
  patch: [...ACTOR_FIELDS, "severity", "status", "reason", "missing", "evidence"],
  plans: [...ACTOR_FIELDS, "edits", "reason"],
  approvals: [...ACTOR_FIELDS, "decision", "action_id", "plan_id", "reason", "note", "evidence"],
  actions: [...ACTOR_FIELDS, "action_id", "idempotency_key", "plan_id", "action", "target", "dry_run"],
  verification: [...ACTOR_FIELDS, "snapshots", "hold_ms", "now_ms"],
  closure: [...ACTOR_FIELDS, "recovery", "budget_consumed"],
} as const;

/**
 * Records a refused transition (who, which command, the code and the status it was refused in) and rethrows the
 * HTTP error: every 409 a caller gets for a wrong-state or superseded-plan request leaves a trace in the history.
 */
async function refuseTransition(ctx: IncidentCtx, l: Loaded, actor: Actor, command: string, err: HttpError): Promise<never> {
  const ev = makeEvent(eventCtx(l.nowMs), l.row.id, "transition_refused", actor, {
    command,
    code: err.code,
    status: l.state.status,
    reason: err.message,
    ...(err.extra.currentPlanId ? { currentPlanId: err.extra.currentPlanId } : {}),
  });
  await ctx.incidents.append(l.row.id, [ev]);
  throw err;
}

/** assertStatus() + the refusal recorded. */
async function guardStatus(ctx: IncidentCtx, l: Loaded, actor: Actor, allowed: string[], what: string, command: string): Promise<void> {
  try {
    assertStatus(l.state, allowed, what);
  } catch (e) {
    if (e instanceof HttpError) return refuseTransition(ctx, l, actor, command, e);
    throw e;
  }
}

const LIFECYCLE_HTTP: Record<LifecycleError["code"], number> = {
  INVALID_TRANSITION: 409,
  VERIFICATION_REQUIRED: 409,
  ACTION_MISMATCH: 409,
  HUMAN_REQUIRED: 403,
  REASON_REQUIRED: 422,
  EVIDENCE_REQUIRED: 422,
};

/** Records the refusal events the core asked for (or a transition_refused for a wrong-state command), then throws the matching HTTP error. */
async function lifecycleFail(ctx: IncidentCtx, l: Loaded, err: LifecycleError, actor?: Actor): Promise<never> {
  const recorded =
    err.recorded.length || err.code !== "INVALID_TRANSITION" || !actor
      ? err.recorded
      : [makeEvent(eventCtx(l.nowMs), l.row.id, "transition_refused", actor, { command: err.command, code: err.code, status: err.currentStatus, reason: err.message })];
  if (recorded.length) await ctx.incidents.append(l.row.id, recorded);
  const detail =
    err.code === "INVALID_TRANSITION"
      ? `Current status is ${err.currentStatus}; allowed now: ${allowedCommands(err.currentStatus).join(", ") || "none"}. The incident was left unchanged.`
      : err.code === "VERIFICATION_REQUIRED"
        ? `Record a verification first (POST /api/incidents/${l.row.id}/verification). The incident stays ${err.currentStatus}; the refusal was recorded.`
        : `The incident stays ${err.currentStatus}`;
  throw new HttpError(LIFECYCLE_HTTP[err.code], err.code, err.message, detail, { currentStatus: err.currentStatus, command: err.command });
}

/** Dispatch a chain of commands; on a lifecycle error, record its refusal and throw the HTTP error. */
async function dispatchAll(ctx: IncidentCtx, l: Loaded, steps: [LifecycleCommand, Actor][]): Promise<{ events: IncidentEvent[]; state: IncidentState }> {
  const events: IncidentEvent[] = [];
  let s = l.state;
  for (const [cmd, actor] of steps) {
    const r = run(s, cmd, actor, l.nowMs);
    // Nothing of the chain is stored on a failure: the incident stays in its stored status, not the chain's
    // intermediate one (e.g. NEEDS_REVIEW → reviewer_input → ATTRIBUTING → attribute fails: it stays NEEDS_REVIEW).
    if (!r.ok) return lifecycleFail(ctx, l, { ...r.error, currentStatus: l.state.status }, actor);
    events.push(...r.value);
    s = fold(s.id, [...s.events, ...r.value]);
  }
  return { events, state: s };
}

async function commit(ctx: IncidentCtx, l: Loaded, events: IncidentEvent[], opts: Omit<AppendOptions, "expectedVersion"> = {}): Promise<IncidentRow> {
  return ctx.incidents.append(l.row.id, events, { ...opts, expectedVersion: l.row.version });
}

const summaryOf = (row: IncidentRow, events: IncidentEvent[]) => ({ incident: listItem(row), recorded: events.map((e) => ({ id: e.id, type: e.type })) });

/** Remediation attempts so far (for loop detection): which plan was in force when recovery failed. */
function attemptHistory(events: IncidentEvent[]): RemediationAttempt[] {
  const out: RemediationAttempt[] = [];
  let digest = "";
  for (const e of events) {
    const p = e.payload as Record<string, unknown>;
    if (e.type === "plan_proposed" && typeof p.digest === "string") digest = p.digest;
    if (e.type === "verification_failed" && p.causeRemoved === undefined) out.push({ planDigest: digest, outcome: "not_recovered" });
    if (e.type === "action_refused" && p.status === "failed") out.push({ planDigest: digest, outcome: "failed" });
  }
  return out;
}

function findAction(l: Loaded, actionId: string, planId?: string): { plan: RemediationPlan; action: ProposedAction } {
  const plans = planId ? l.plans.filter((p) => p.id === planId) : [...(l.plan ? [l.plan] : []), ...l.plans];
  if (planId && plans.length === 0) {
    throw notFound("PLAN_NOT_FOUND", `Plan "${planId}" was not found on ${l.row.id}`, `Plans on this incident: ${l.plans.map((p) => p.id).join(", ") || "none"}`);
  }
  for (const plan of plans) {
    const action = plan.actions.find((x) => x.id === actionId);
    if (action) return { plan, action };
  }
  const cur = l.plan ?? l.plans.at(-1);
  throw notFound("ACTION_NOT_FOUND", `Action "${actionId}" was not found${planId ? ` in ${planId}` : ` on ${l.row.id}`}`, cur ? `Actions in ${cur.id}: ${cur.actions.map((x) => `${x.id} (${x.level}, ${x.channel})`).join(", ")}` : "This incident has no plan yet; create one with POST /plans");
}

// ---------- attribution ----------

export async function decideAttribution(ctx: IncidentCtx, id: string, body: Body) {
  assertKnownFields(body, FIELDS.attribution);
  const decision = oneOf(body, "decision", ["confirm", "decline", "request_review"] as const, "confirm");
  const actor = parseActor(body);
  const causeFields = ["object_kind", "object_name", "field", "previous_value", "current_value"] as const;
  const given = causeFields.filter((f) => body?.[f] !== undefined);
  if (given.length && given.length < causeFields.length) {
    const missing = causeFields.filter((f) => body?.[f] === undefined);
    throw unprocessable("FIELD_REQUIRED", `A cause needs all of ${causeFields.join(", ")}`, `Missing: ${missing.join(", ")}`);
  }
  // Values may be sent as numbers ("previous_value": 200); they are compared with the recorded revision as strings.
  const cause: Record<string, string> | null = given.length
    ? Object.fromEntries(
        causeFields.map((f) => {
          const v = f === "previous_value" || f === "current_value" ? scalar(body, f) : str(body, f, { max: 300 });
          if (v === undefined) throw unprocessable("FIELD_REQUIRED", `${f} is required`, `Send "${f}" as a non-empty value`);
          return [f, v];
        }),
      )
    : null;
  const changeEvent = str(body, "change_event");
  const ruledOut = strList(body, "ruled_out");
  const evidence = strList(body, "evidence");
  const reason = str(body, "reason") ?? str(body, "note");
  if (decision !== "confirm" && !reason) throw unprocessable("REASON_REQUIRED", "Declining or requesting review needs a reason", 'Send "reason": what is missing or doubtful');

  const l = await loadIncident(ctx, id);
  const a = l.analysis;
  // Identifier resolution: never substitute an unknown object, revision or evidence id.
  if (cause) {
    // The claim must match a recorded change exactly: object, then field, then the values (old → new). The
    // platform's own claimed cause is also a recorded fact and may be confirmed as is.
    const claim = l.state.processing.attribution?.cause;
    const isClaim =
      !!claim &&
      claim.objectKind === cause.object_kind &&
      claim.objectName === cause.object_name &&
      claim.field === cause.field &&
      sameValue(String(claim.previousValue), cause.previous_value) &&
      sameValue(String(claim.currentValue), cause.current_value);
    const onObject = a.revisions.filter((r) => r.objectKind === cause.object_kind && r.objectName === cause.object_name);
    if (!onObject.length && !isClaim) {
      throw notFound("MESH_OBJECT_NOT_FOUND", `${cause.object_kind}/${cause.object_name} is not a known mesh object for this incident`, `Known changed objects: ${[...new Set(a.revisions.map((r) => `${r.objectKind}/${r.objectName}`))].join(", ") || "none"}`);
    }
    const onField = onObject.filter((r) => r.field === cause.field);
    if (!onField.length && !isClaim) {
      throw notFound("FIELD_NOT_FOUND", `${cause.object_kind}/${cause.object_name} has no recorded change to ${cause.field}`, `Fields changed on that object: ${[...new Set(onObject.map((r) => r.field))].join(", ")}`, {
        knownFields: [...new Set(onObject.map((r) => r.field))],
      });
    }
    if (!isClaim) {
      // One revision, or the net change across several revisions of the same field (first old value → last new value).
      const from = onField.find((r) => sameValue(String(r.previousValue), cause.previous_value));
      const to = onField.find((r) => sameValue(String(r.currentValue), cause.current_value));
      if (!from || !to) {
        throw unprocessable(
          "VALUE_MISMATCH",
          `${cause.object_kind}/${cause.object_name} ${cause.field} did not change ${cause.previous_value} → ${cause.current_value}`,
          `Recorded change${onField.length > 1 ? "s" : ""}: ${onField.map((r) => `${r.previousValue} → ${r.currentValue} (${r.commitSha})`).join(", ")}`,
          { recorded: onField.map((r) => ({ previousValue: r.previousValue, currentValue: r.currentValue, changeEvent: r.commitSha })) },
        );
      }
      cause.previous_value = String(from.previousValue);
      cause.current_value = String(to.currentValue);
    } else {
      cause.previous_value = String(claim!.previousValue);
      cause.current_value = String(claim!.currentValue);
    }
  }
  if (changeEvent && !a.revisions.some((r) => r.commitSha === changeEvent || r.id === changeEvent)) {
    throw notFound("REVISION_NOT_FOUND", `Change event "${changeEvent}" was not found`, `Known revisions: ${a.revisions.map((r) => `${r.id} (${r.commitSha})`).join(", ") || "none"}`);
  }
  if (evidence) {
    const known = new Set([...a.metrics.map((m) => m.id), ...a.logs.map((x) => x.id), ...a.spans.map((x) => x.id)]);
    const unknown = evidence.filter((e) => !known.has(e));
    if (unknown.length) throw notFound("EVIDENCE_NOT_FOUND", `Evidence id(s) not found: ${unknown.join(", ")}`, "Cite metric series, log line or span ids from GET /api/incidents/{id}");
  }
  requireHuman(actor, decision === "confirm" ? "Confirming an attribution" : "Declining an attribution");

  const s = l.state;
  const steps: [LifecycleCommand, Actor][] = [];
  const pendingCorrections: OperatorCorrection[] = [];
  if (decision === "confirm") {
    const ref: AttributionRef | null = cause
      ? {
          objectKind: cause.object_kind!,
          objectName: cause.object_name!,
          field: cause.field!,
          previousValue: cause.previous_value!,
          currentValue: cause.current_value!,
          changeEvent: changeEvent ?? a.revisions.find((r) => r.objectKind === cause.object_kind && r.objectName === cause.object_name && r.field === cause.field)?.commitSha ?? "unknown",
          revisionId: a.revisions.find((r) => (r.commitSha === changeEvent || r.id === changeEvent) && r.field === cause.field)?.id,
        }
      : null;
    const cur = s.processing.attribution?.cause;
    const differs = !!ref && !!cur && (["objectKind", "objectName", "field", "previousValue", "currentValue"] as const).some((k) => ref[k] !== cur[k]);
    // R14: a human naming a cause other than the engine's (or one where the engine named none) is an operator
    // correction, stored and reused on later incidents with the same mechanism. It needs a rationale.
    if (ref && (differs || !cur) && ["ATTRIBUTED", "PLANNING", "AWAITING_APPROVAL", "NEEDS_REVIEW", "ATTRIBUTING"].includes(s.status)) {
      if (!reason) {
        throw unprocessable("FIELD_REQUIRED", "reason is required when the confirmed cause differs from the platform's", `Send "reason": why ${ref.objectKind}/${ref.objectName} ${ref.field} is the cause${cur ? ` rather than ${cur.objectKind}/${cur.objectName} ${cur.field}` : ""}; it is stored as an operator correction and reused on later incidents`);
      }
      const match = { mode: a.attribution.mechanism?.mode, upstream: a.attribution.mechanism?.upstream ?? null };
      const base = { incidentId: id, actor: { id: actor.id, role: actor.role }, atMs: l.nowMs, rationale: reason, service: a.failingService, match };
      pendingCorrections.push({ ...base, id: `COR-${id}-${ref.objectKind}-${ref.objectName}`, kind: "attribution_corrected", correctCause: { objectKind: ref.objectKind, objectName: ref.objectName, field: ref.field } });
      if (cur) {
        pendingCorrections.push({ ...base, id: `COR-${id}-rejected-${cur.objectKind}-${cur.objectName}`, kind: "candidate_rejected", rejected: { objectKind: cur.objectKind, objectName: cur.objectName, field: cur.field } });
      }
    }
    if (["ATTRIBUTED", "PLANNING", "AWAITING_APPROVAL"].includes(s.status)) {
      steps.push([{ kind: "confirm_attribution", correction: differs ? { field: "cause", before: cur, after: ref, note: reason } : undefined }, actor]);
    } else if (s.status === "NEEDS_REVIEW" || s.status === "ATTRIBUTING") {
      if (!ref) throw unprocessable("CAUSE_REQUIRED", `The incident is ${s.status}: confirming needs the cause`, `Send ${causeFields.join(", ")}, change_event and ruled_out`);
      if (s.status === "NEEDS_REVIEW") steps.push([{ kind: "reviewer_input", note: reason ?? `cause supplied by ${actor.id}` }, actor]);
      const ev = evidence ?? s.processing.attribution?.evidence ?? [...a.attribution.evidence.metrics, ...a.attribution.evidence.logs, ...a.attribution.evidence.spans].map((e) => e.id);
      steps.push([{ kind: "attribute", cause: ref, evidence: ev, ruledOut: ruledOut ?? [] }, actor]);
      steps.push([{ kind: "confirm_attribution" }, actor]);
    } else {
      await guardStatus(ctx, l, actor, ["ATTRIBUTED", "PLANNING", "AWAITING_APPROVAL", "NEEDS_REVIEW", "ATTRIBUTING"], "confirm the attribution", "confirm_attribution");
    }
  } else if (s.status === "ATTRIBUTING") {
    // No cause claimed yet: the human declines to attribute (same as the engine's decline).
    steps.push([{ kind: "decline", reason: reason!, missing: strList(body, "missing") ?? [] }, actor]);
  } else if (s.status === "NEEDS_REVIEW") {
    await refuseTransition(
      ctx,
      l,
      actor,
      decision,
      conflict(
        "INVALID_TRANSITION",
        `Cannot ${decision.replace("_", " ")} while the incident is ${s.status}`,
        "The incident is already waiting for review; supply a cause with decision=confirm",
        { currentStatus: s.status, allowedCommands: allowedCommands(s.status) },
      ),
    );
  } else {
    // A cause is claimed (ATTRIBUTED / PLANNING / AWAITING_APPROVAL): the human declines it or asks for review.
    // Any other status is refused by the core with INVALID_TRANSITION (state kept).
    steps.push([{ kind: "request_review", reason: reason!, decision: decision === "decline" ? "declined" : "review_requested" }, actor]);
  }
  const { events } = await dispatchAll(ctx, l, steps);
  const row = await commit(ctx, l, events);
  // Recorded only once the decision itself is stored (ids are per incident + object, so a retry is idempotent).
  const corrections: OperatorCorrection[] = [];
  for (const c of pendingCorrections) corrections.push(await ctx.corrections.record(c));
  return { ...summaryOf(row, events), corrections };
}

// ---------- PATCH: severity, back to review ----------

export const SEVERITIES = ["SEV-1", "SEV-2", "SEV-3"] as const;

export async function patchIncident(ctx: IncidentCtx, id: string, body: Body) {
  if (!body || (body.severity === undefined && body.status === undefined)) {
    throw badRequest("EMPTY_BODY", "Nothing to change", 'Send "severity" (with "reason") and/or "status": NEEDS_REVIEW | ESCALATED | PLANNING (resume) | ATTRIBUTING (reopen)');
  }
  assertKnownFields(body, FIELDS.patch);
  const actor = parseActor(body);
  const severity = body.severity !== undefined ? oneOf(body, "severity", SEVERITIES) : undefined;
  const status = body.status !== undefined ? oneOf(body, "status", ["NEEDS_REVIEW", "ESCALATED", "PLANNING", "ATTRIBUTING"] as const) : undefined;
  const reason = str(body, "reason");
  if (!reason) throw unprocessable("REASON_REQUIRED", "A reason is required", 'Send "reason": why the severity or status should change');

  const l = await loadIncident(ctx, id);
  requireHuman(
    actor,
    severity
      ? "Changing severity"
      : status === "PLANNING"
        ? "Resuming an escalated incident"
        : status === "ATTRIBUTING"
          ? "Reopening an incident"
          : status === "ESCALATED"
            ? "Escalating an incident"
            : "Sending an incident back to review",
  );
  const events: IncidentEvent[] = [];
  if (severity) {
    await guardStatus(ctx, l, actor, ["DETECTED", "ATTRIBUTING", "ATTRIBUTED", "NEEDS_REVIEW", "PLANNING", "AWAITING_APPROVAL", "EXECUTING", "VERIFYING", "ESCALATED"], "change severity", "change_severity");
    const ectx = eventCtx(l.nowMs);
    events.push(makeEvent(ectx, id, "severity_changed", actor, { from: l.state.severity ?? null, to: severity, reason }));
    events.push(makeEvent(ectx, id, "correction_recorded", actor, { field: "severity", before: l.state.severity ?? null, after: severity, note: reason }));
  }
  if (status === "NEEDS_REVIEW") {
    const s = fold(id, [...l.state.events, ...events]);
    let cmd: LifecycleCommand;
    if (s.status === "ATTRIBUTING") cmd = { kind: "decline", reason, missing: strList(body, "missing") ?? [] };
    else if (s.status === "AWAITING_APPROVAL" && s.processing.pendingApproval) cmd = { kind: "reject", actionId: s.processing.pendingApproval.actionId, reason };
    else if (s.status === "ATTRIBUTED" || s.status === "PLANNING") cmd = { kind: "request_review", reason, decision: "review_requested" };
    else {
      return refuseTransition(
        ctx,
        l,
        actor,
        "request_review",
        conflict(
          "INVALID_TRANSITION",
          `Cannot move the incident back to review while it is ${s.status}`,
          `Back to review is possible from ATTRIBUTING (decline), ATTRIBUTED or PLANNING (request review) and AWAITING_APPROVAL (reject); allowed now: ${allowedCommands(s.status).join(", ")}. The incident was left unchanged.`,
          { currentStatus: s.status, allowedCommands: allowedCommands(s.status) },
        ),
      );
    }
    const r = run(s, cmd, actor, l.nowMs);
    if (!r.ok) return lifecycleFail(ctx, l, r.error, actor);
    events.push(...r.value);
  } else if (status === "ESCALATED") {
    // A human takes ownership (PLANNING, AWAITING_APPROVAL, EXECUTING or VERIFYING); anything else is refused by the core.
    const s = fold(id, [...l.state.events, ...events]);
    const r = run(s, { kind: "escalate", reason, evidence: strList(body, "evidence") }, actor, l.nowMs);
    if (!r.ok) return lifecycleFail(ctx, l, r.error, actor);
    events.push(...r.value);
  } else if (status) {
    // PLANNING = a human resumes an escalated incident; ATTRIBUTING = a human reopens a resolved one.
    const s = fold(id, [...l.state.events, ...events]);
    const cmd: LifecycleCommand = status === "PLANNING" ? { kind: "resume", note: reason } : { kind: "reopen", reason };
    const r = run(s, cmd, actor, l.nowMs);
    if (!r.ok) return lifecycleFail(ctx, l, r.error, actor);
    events.push(...r.value);
  }
  return summaryOf(await commit(ctx, l, events), events);
}

// ---------- plans ----------

/** How one editable argument is validated: an integer range, a boolean, or one of a fixed set of values. */
type ArgRule = { kind: "int"; min: number; max: number } | { kind: "bool" } | { kind: "enum"; values: readonly string[] } | { kind: "token" };

/** The rule for the new value of a configuration field, from its last path segment (e.g. ...tcp.maxConnections). */
function ruleForField(field: string | undefined): ArgRule {
  const leaf = (field ?? "").split(".").pop()!.replace(/\[\d+\]$/, "");
  if (/^(setWeight|weight)$/.test(leaf)) return { kind: "int", min: 0, max: 100 };
  if (/^(maxConnections|http1MaxPendingRequests|http2MaxRequests|maxRequestsPerConnection|maxPendingRequests|maxRetries|max_tokens|tokens_per_fill)$/.test(leaf)) {
    return { kind: "int", min: 1, max: 1_000_000 };
  }
  if (/^consecutive(5xx|Gateway)?Errors$/.test(leaf)) return { kind: "int", min: 1, max: 1000 };
  if (/^(attempts|retries)$/.test(leaf)) return { kind: "int", min: 0, max: 10 };
  return { kind: "token" };
}

/** Which arguments a human may edit, per ladder level. Everything else (target, field, revert_of, pod…) is fixed by the plan. */
function editableArgs(action: ProposedAction): Record<string, ArgRule> {
  switch (action.level) {
    case "roll_back":
      return { to: ruleForField(action.target?.field) };
    case "fallback":
      return { weight: { kind: "int", min: 0, max: 100 } };
    case "circuit_break":
      return { retries: { kind: "int", min: 0, max: 10 }, shed: { kind: "bool" } };
    case "escalate":
      return { to: { kind: "enum", values: HUMAN_ROLES } };
    default:
      return {};
  }
}

const describeRule = (r: ArgRule) =>
  r.kind === "int" ? `a whole number ${r.min}..${r.max}` : r.kind === "bool" ? "true or false" : r.kind === "enum" ? `one of ${r.values.join(", ")}` : "a plain value (letters, digits, . _ - / :), at most 128 characters";

/**
 * The value a restore-type action must set: a Git revert / forward-fix or a live patch "back to" the revision's previous
 * value. Editing its `to` to anything else would silently turn the revert into a different change. null: a plain
 * set-value action, whose `to` stays editable within the field's range.
 */
function restoreValueOf(action: ProposedAction, revision: ConfigRevision | undefined): string | null {
  if (action.level !== "roll_back") return null;
  if (action.args.forward_fix_of !== undefined) return String(action.args.to);
  if (action.args.revert_of === undefined && !action.revertsRevisionId) return null;
  return revision?.previousValue ?? (action.args.to !== undefined ? String(action.args.to) : null);
}

/** Validates one edit against the action's allow-list; returns the args with values in the plan's own types. */
function validateEdit(action: ProposedAction, args: Record<string, unknown>, i: number, revision?: ConfigRevision): Record<string, string | number | boolean> {
  const allowed = editableArgs(action);
  const out: Record<string, string | number | boolean> = {};
  const keys = Object.keys(args);
  if (!keys.length) throw unprocessable("INVALID_ARGUMENT", `edits[${i}].args is empty`, `Editable on ${action.id} (${action.level}): ${Object.keys(allowed).join(", ") || "nothing"}`);
  for (const k of keys) {
    const rule = allowed[k];
    const field = `edits[${i}].args.${k}`;
    if (!rule) {
      throw unprocessable("INVALID_ARGUMENT", `${field} cannot be edited on ${action.id} (${action.level})`, Object.keys(allowed).length ? `Editable: ${Object.keys(allowed).map((x) => `${x} (${describeRule(allowed[x])})`).join(", ")}` : `A ${action.level} action has no editable arguments`, { field, allowed: Object.keys(allowed) });
    }
    const v = args[k];
    const bad = () => unprocessable("INVALID_ARGUMENT", `${field} must be ${describeRule(rule)}`, `Got ${JSON.stringify(v)}`, { field, allowedRange: describeRule(rule) });
    const asString = typeof action.args[k] === "string";
    if (rule.kind === "int") {
      const n = typeof v === "number" ? v : typeof v === "string" && /^\s*-?\d+\s*$/.test(v) ? Number(v) : NaN;
      if (!Number.isInteger(n) || n < rule.min || n > rule.max) throw bad();
      out[k] = asString ? String(n) : n;
    } else if (rule.kind === "bool") {
      if (typeof v !== "boolean") throw bad();
      out[k] = v;
    } else if (rule.kind === "enum") {
      if (typeof v !== "string" || !rule.values.includes(v)) throw bad();
      out[k] = v;
    } else {
      const sv = typeof v === "number" && Number.isFinite(v) ? String(v) : v;
      if (typeof sv !== "string" || !/^[A-Za-z0-9._:/-]{1,128}$/.test(sv)) throw bad();
      out[k] = sv;
    }
    const restore = k === "to" ? restoreValueOf(action, revision) : null;
    if (restore !== null && !sameValue(String(out[k]), restore)) {
      const what = action.channel === "git_pr" ? (action.args.forward_fix_of !== undefined ? `a forward-fix of ${String(action.args.forward_fix_of)}` : `a revert of ${String(action.args.revert_of ?? revision?.commitSha ?? "the change")}`) : "a roll-back to the previous value";
      throw unprocessable(
        "INVALID_ARGUMENT",
        `${field} cannot be ${String(out[k])}: ${action.id} is ${what}, which restores ${action.target?.field ?? "the field"} to ${restore}`,
        `A revert only restores the previous value (${restore}). To set another value, use a forward-fix or a set-value change, not an edit of the revert.`,
        { field, expected: restore, got: String(out[k]) },
      );
    }
  }
  return out;
}

export async function createPlan(ctx: IncidentCtx, id: string, body: Body) {
  assertKnownFields(body, FIELDS.plans);
  const actor = parseActor(body, { required: false, fallback: "planner" });
  requireKnownActor(actor, "Creating a plan");
  const rawEdits = body?.edits;
  let edits: { actionId: string; args: Record<string, unknown> }[] = [];
  if (rawEdits !== undefined) {
    if (!Array.isArray(rawEdits)) throw unprocessable("INVALID_FIELD", "edits must be an array", '[{"action_id": "ACT-1-2", "args": {"to": "150"}}]');
    if (rawEdits.length > 20) throw unprocessable("INVALID_FIELD", "edits has too many entries", "At most 20 edits per plan version");
    edits = rawEdits.map((e, i) => {
      const o = e as Record<string, unknown>;
      if (!o || typeof o !== "object" || typeof o.action_id !== "string" || !o.action_id.trim() || !o.args || typeof o.args !== "object" || Array.isArray(o.args)) {
        throw unprocessable("INVALID_FIELD", `edits[${i}] needs action_id and an args object`, '{"action_id": "ACT-1-2", "args": {"to": "150"}}');
      }
      const extra = Object.keys(o).filter((k) => k !== "action_id" && k !== "args");
      if (extra.length) throw unprocessable("UNKNOWN_FIELD", `edits[${i}] has unknown field(s): ${extra.join(", ")}`, "Each edit is {action_id, args}");
      return { actionId: o.action_id, args: o.args as Record<string, unknown> };
    });
  }
  const reason = str(body, "reason");

  const l = await loadIncident(ctx, id);
  let validEdits: { actionId: string; args: Record<string, string | number | boolean> }[] = [];
  if (edits.length) {
    if (!l.plan) throw notFound("PLAN_NOT_FOUND", `${id} has no plan to edit`, "Create one first with POST /plans (no edits)");
    validEdits = edits.map((e, i) => {
      const target = findAction(l, e.actionId, l.plan!.id).action;
      return { actionId: e.actionId, args: validateEdit(target, e.args, i, targetRevisionFor(l.analysis, target)) };
    });
    requireHuman(actor, "Editing a plan", undefined, { verified: true });
  }
  await guardStatus(ctx, l, actor, ["ATTRIBUTED", "PLANNING"], "create a plan", "plan");

  const seq = l.plans.length + 1;
  const lastV = l.state.processing.verification;
  const mechanism = lastV && lastV.causeRemoved && !lastV.symptomResolved ? "retry_storm" : l.analysis.mechanism;
  let plan: RemediationPlan;
  const corrections: IncidentEvent[] = [];
  const ectx = eventCtx(l.nowMs);
  if (edits.length && l.plan) {
    // A new plan version: the current plan with renumbered actions and the human's edits applied.
    const renamed = l.plan.actions.map((x, i) => ({ ...x, id: `ACT-${seq}-${i + 1}` }));
    const idMap = new Map(l.plan.actions.map((x, i) => [x.id, renamed[i].id]));
    const actions = renamed.map((x) => {
      const e = validEdits.find((ed) => idMap.get(ed.actionId) === x.id);
      if (!e) return x;
      corrections.push(makeEvent(ectx, id, "correction_recorded", actor, { field: `plan.${x.id}.args`, before: x.args, after: { ...x.args, ...e.args }, note: reason ?? "plan edited before execution" }));
      return { ...x, args: { ...x.args, ...e.args } };
    });
    plan = { ...l.plan, id: `PLAN-${String(l.row.number).padStart(3, "0")}-${seq}`, actions, digest: digestOf(actions.map(actionDigest)), notes: [...l.plan.notes, `Edited by ${actor.id}: ${validEdits.map((e) => e.actionId).join(", ")}`] };
  } else {
    plan = buildPlan(l.analysis, l.state, l.row.number, seq, mechanism);
  }

  // ATTRIBUTED: the first plan (→ PLANNING). PLANNING (after a failed verification, an escalation resumed, or a
  // human edit): a re-plan through the same lifecycle command — a new version that replaces the current one.
  let attempt: string | undefined;
  if (l.state.status === "PLANNING") {
    const verdict = nextAttempt(attemptHistory(l.state.events), plan.digest);
    if (verdict.decision === "escalate") {
      const r = run(l.state, { kind: "escalate", reason: verdict.reason }, actor, l.nowMs);
      if (!r.ok) return lifecycleFail(ctx, l, r.error, actor);
      const row = await commit(ctx, l, r.value);
      throw conflict("PLAN_LOOP", `Not re-planning: ${verdict.reason}`, `The incident was escalated (${row.status}); a human owns it now`, { currentStatus: row.status, escalated: true });
    }
    attempt = verdict.reason;
  }
  const r = run(l.state, { kind: "plan", planId: plan.id, summary: plan.notes.slice(-plan.actions.length).join(" · "), note: reason ?? attempt }, actor, l.nowMs);
  if (!r.ok) return lifecycleFail(ctx, l, r.error, actor);
  const events: IncidentEvent[] = [...r.value];
  const ev = events.find((e) => e.type === "plan_proposed");
  if (ev) {
    Object.assign(ev.payload, {
      digest: plan.digest,
      mechanism,
      actions: plan.actions.map((x) => ({ id: x.id, level: x.level, title: x.title, channel: x.channel })),
      ...(attempt ? { attempt } : {}),
    });
  }
  events.push(...corrections);
  const row = await commit(ctx, l, events, { plan: { plan, actor: actor.id } });
  return { ...summaryOf(row, events), plan };
}

// ---------- approvals ----------

/** Section 20: every human checkpoint is recorded with its rationale. */
const reasonRequired = (what: string) =>
  unprocessable("FIELD_REQUIRED", `reason is required: ${what} is recorded with its rationale`, 'Send "reason": why (e.g. "revert the hotfix through Git; pool exhaustion matches the overflow metric")', { field: "reason" });

export async function decideApproval(ctx: IncidentCtx, id: string, body: Body) {
  assertKnownFields(body, FIELDS.approvals);
  const decision = oneOf(body, "decision", ["approve", "reject", "escalate", "request"] as const);
  const actor = parseActor(body);
  const actionId = str(body, "action_id");
  const planId = str(body, "plan_id");
  const reason = str(body, "reason", { max: 2000 }) ?? str(body, "note", { max: 2000 });
  if ((decision === "reject" || decision === "escalate") && !reason) throw reasonRequired(decision === "reject" ? "a rejection" : "an escalation");

  const l = await loadIncident(ctx, id);
  if (planId && !l.plans.some((p) => p.id === planId)) {
    throw notFound("PLAN_NOT_FOUND", `Plan "${planId}" was not found on ${id}`, `Plans: ${l.plans.map((p) => p.id).join(", ") || "none"}`);
  }
  if (planId && l.plan && planId !== l.plan.id) {
    await refuseTransition(ctx, l, actor, decision, conflict("PLAN_SUPERSEDED", `Plan ${planId} was replaced by ${l.plan.id}`, "Review and approve the current plan", { currentPlanId: l.plan.id, currentStatus: l.state.status }));
  }

  if (decision === "escalate") {
    // Identifier resolution first: a named action must exist (it is recorded, never substituted).
    if (actionId) findAction(l, actionId, planId);
    // From PLANNING / AWAITING_APPROVAL / EXECUTING / VERIFYING; escalating a pending approval is human-only (core rule).
    const r = run(l.state, { kind: "escalate", reason: reason!, evidence: strList(body, "evidence") }, actor, l.nowMs);
    if (!r.ok) return lifecycleFail(ctx, l, r.error, actor);
    const escalated = r.value.find((e) => e.type === "incident_escalated");
    if (escalated && actionId) Object.assign(escalated.payload, { actionId, planId: l.plan?.id ?? null });
    return { ...summaryOf(await commit(ctx, l, r.value), r.value), decision, actionId: actionId ?? null };
  }

  // Which action: the named one, else the pending one, else the plan's recommended action.
  const pending = l.state.processing.pendingApproval;
  const target = actionId ? findAction(l, actionId, planId).action : pending ? findAction(l, pending.actionId).action : recommendedAction(l);
  if (!target) throw notFound("ACTION_NOT_FOUND", `${id} has no action to ${decision}`, "Create a plan first with POST /plans");
  if (l.plan && !l.plan.actions.some((x) => x.id === target.id)) {
    await refuseTransition(ctx, l, actor, decision, conflict("PLAN_SUPERSEDED", `Action ${target.id} belongs to a replaced plan`, `Current plan: ${l.plan.id}`, { currentPlanId: l.plan.id, currentStatus: l.state.status }));
  }

  const role = approverRoleFor(l.analysis, target);

  if (decision === "request") {
    // Raise the approval request only (PLANNING → AWAITING_APPROVAL); a human then approves, rejects or escalates.
    const gate = gateFor(l, target, { withApproval: false });
    if (gate.outcome === "refused") {
      await refuseTransition(ctx, l, actor, decision, conflict("GUARD_REFUSED", `${target.id} cannot run even with approval: ${gate.summary}`, gate.escalate ? "Escalate instead (decision=escalate)" : "Change the plan or the autonomy settings", {
        blockedBy: gate.blockedBy,
        currentStatus: l.state.status,
        trace: gate.trace,
      }));
    }
    const r = run(l.state, { kind: "request_approval", actionId: target.id, approverRole: role, reason: reason ?? gate.summary }, actor, l.nowMs);
    if (!r.ok) return lifecycleFail(ctx, l, r.error, actor);
    const requested = r.value.find((e) => e.type === "approval_requested");
    if (requested) Object.assign(requested.payload, { argsDigest: actionDigest(target), planId: l.plan?.id ?? null, holders: holdersOf(role) });
    return { ...summaryOf(await commit(ctx, l, r.value), r.value), actionId: target.id, decision, approverRole: role, holders: holdersOf(role), gate };
  }

  if (decision === "approve") {
    // The core approval guard decides whether this person's grant would count (human, required role, exact
    // action and arguments). A role mismatch is refused here with the guard's own verdict; the route's
    // requireHuman role check below stays as defence in depth.
    const candidate: ApprovalGrant = { actionId: target.id, argsDigest: actionDigest(target), approvedBy: actor.id, role: actor.role, approverKind: actor.kind, atMs: l.nowMs };
    const verdict = gateFor(l, target, { approval: candidate }).trace.find((t) => t.guardId === "approval");
    if (verdict?.facts?.refusal === "role_mismatch") {
      throw forbidden("ROLE_REQUIRED", `Approving ${target.id} requires the ${role} role; ${actor.id} is ${actor.role}. ${verdict.reason}`, `Ask a ${role} (${holdersOf(role).join(", ") || "none in the directory"}) to approve it`, {
        requiredRole: role,
        actorRole: actor.role,
        holders: holdersOf(role),
        refusedBy: "approval_guard",
        guard: verdict,
        currentStatus: l.state.status,
      });
    }
  }
  requireHuman(actor, `${decision === "approve" ? "Approving" : "Rejecting"} ${target.id}`, [role]);
  // Checked once the caller is known to hold the role: a caller who may not approve is told the permission first.
  if (decision === "approve" && !reason) throw reasonRequired("an approval");

  // An approval never overrides a refusal: say so instead of recording a pointless approval.
  const gate = gateFor(l, target, { withApproval: false });
  if (decision === "approve" && gate.outcome === "refused") {
    await refuseTransition(ctx, l, actor, decision, conflict("GUARD_REFUSED", `${target.id} cannot run even with approval: ${gate.summary}`, gate.escalate ? "Escalate instead (decision=escalate)" : "Change the plan or the autonomy settings", {
      blockedBy: gate.blockedBy,
      currentStatus: l.state.status,
      trace: gate.trace,
    }));
  }

  const steps: [LifecycleCommand, Actor][] = [];
  if (l.state.status === "PLANNING") {
    steps.push([{ kind: "request_approval", actionId: target.id, approverRole: role, reason: gate.summary }, PLATFORM]);
  } else if (l.state.status === "AWAITING_APPROVAL" && pending && pending.actionId !== target.id) {
    await refuseTransition(ctx, l, actor, decision, conflict("ACTION_MISMATCH", `The pending approval is for ${pending.actionId}, not ${target.id}`, `Decide ${pending.actionId} first, or reject it`, { pendingActionId: pending.actionId, currentStatus: l.state.status }));
  } else if (l.state.status !== "AWAITING_APPROVAL") {
    await guardStatus(ctx, l, actor, ["PLANNING", "AWAITING_APPROVAL"], `${decision} an action`, decision);
  }
  steps.push([
    decision === "approve" ? { kind: "approve", actionId: target.id, note: reason } : { kind: "reject", actionId: target.id, reason: reason! },
    actor,
  ]);
  const { events } = await dispatchAll(ctx, l, steps);
  const argsDigest = actionDigest(target);
  const decided = events.find((e) => e.type === "approval_decided");
  if (decided) Object.assign(decided.payload, { argsDigest, args: target.args, planId: l.plan?.id, approverRole: role });
  const row = await commit(ctx, l, events);
  const after = await loadIncident(ctx, id);
  return {
    ...summaryOf(row, events),
    actionId: target.id,
    decision,
    approval: decision === "approve" ? approvalGrantFor(after.events, target.id) : null,
    gate: gateFor(after, target),
  };
}

// ---------- actions ----------

export interface SelfHealRevert {
  controller: string;
  target: string;
  reconcileIntervalSeconds: number | null;
  /** The controller's own log lines showing it re-applied Git over a live change to this object. */
  revertEvidence: string[];
  note: string;
}

/**
 * 14B-3 / scenario G: a platform action on an object a self-healing GitOps controller owns is reverted by that
 * controller (it re-applies Git within one reconcile). The self_heal guard refuses before the platform's change can
 * flap; this names the controller and cites its revert log lines (e.g. "Self-heal: live state … re-applied desired state").
 */
function selfHealRevertOf(l: Loaded, action: ProposedAction): SelfHealRevert {
  const g = l.analysis.gitops;
  const t = action.target;
  const target = t ? `${t.kind}/${t.name}` : "unknown";
  const controller = g?.controller ?? "gitops-controller";
  const evidence = t
    ? l.analysis.logs.filter((x) => /self-?heal/i.test(x.message) && x.message.includes(t.kind) && x.message.includes(t.name)).map((x) => x.id)
    : [];
  return {
    controller,
    target,
    reconcileIntervalSeconds: g?.reconcileIntervalSeconds ?? null,
    revertEvidence: evidence,
    note: `${controller} self-heals ${target}: a live change by the platform is reverted to the Git value within ~${g?.reconcileIntervalSeconds ?? "?"} s${evidence.length ? ` (seen in ${evidence.join(", ")})` : ""}`,
  };
}

/** R11 evidence for a revert that conflicts: the conflicting commit(s), field(s) and values, and Git's own answer. */
function revertConflictEvidence(an: RevertAnalysis) {
  return {
    causeCommit: an.causeCommit,
    repository: an.repository,
    path: an.path,
    object: an.objectRef,
    strategy: an.strategy,
    revertApplies: an.revertApplies,
    gitDryRun: gitRevertDryRun(an).detail,
    conflicts: an.conflicts,
    laterCommits: an.laterCommits.map((c) => ({ commitSha: c.commitSha, author: c.author, committedAt: new Date(c.committedAtMs).toISOString(), message: c.message, revisionIds: c.revisionIds, fields: c.fields })),
    causingFields: an.causingFields,
    headValues: an.headValues,
    decisions: an.decisions,
    explanation: an.explanation,
  };
}

function remediationActionOf(action: ProposedAction): RemediationAction {
  const t = action.target;
  const objectRef = t ? `${t.kind}/${t.name}` : "none";
  const to = action.args.to;
  return {
    actionId: action.id,
    kind: action.level,
    target: objectRef,
    field: t?.field ?? (t?.kind === "Pod" ? "endpoints" : "runtime"),
    toValue: to !== undefined ? String(to) : t?.kind === "Pod" ? "removed" : JSON.stringify(action.args),
  };
}

export async function executeAction(ctx: IncidentCtx, id: string, body: Body) {
  // 1. fields
  assertKnownFields(body, FIELDS.actions);
  const actionId = str(body, "action_id", { required: true, max: 200 })!;
  const key = str(body, "idempotency_key", { required: true, max: 200 })!;
  const actor = parseActor(body);
  requireKnownActor(actor, "Executing an action");
  const planId = str(body, "plan_id");
  const level = str(body, "action");
  const targetRef = str(body, "target");
  if (body?.dry_run !== undefined && typeof body.dry_run !== "boolean") throw unprocessable("INVALID_FIELD", "dry_run must be a boolean", "true or false");
  const dryRun = body?.dry_run === true;

  // 2. identifiers
  const l = await loadIncident(ctx, id);
  const { plan, action } = findAction(l, actionId, planId);
  if (level && level !== action.level) {
    throw unprocessable("ACTION_FIELD_MISMATCH", `"action": "${level}" does not match ${action.id}, which is ${action.level}`, `Send "action": "${action.level}" or omit it`, { field: "action", expected: action.level });
  }
  const ra = remediationActionOf(action);
  if (targetRef && targetRef !== ra.target) {
    throw unprocessable("TARGET_MISMATCH", `"target": "${targetRef}" does not match ${action.id}, which targets ${ra.target}`, `Send "target": "${ra.target}" or omit it`, { field: "target", expected: ra.target });
  }

  const a = l.analysis;
  const cluster = new SimulatedCluster(ctx.sql, l.row.runId);
  await cluster.seed(a.revisions);
  const gate0 = gateFor(l, action);
  const ciDelayMs = l.settings.gitCiDelayMs || Number(process.env.GIT_SIM_CI_DELAY_MS ?? 0) || 0;
  // R11: a Git revert is conflict-checked against the file's later history before any PR is opened.
  const revertAnalysis = revertAnalysisFor(a, action);
  const git = () =>
    new GitPullRequestRemediation({
      sql: ctx.sql,
      cluster,
      incidentId: id,
      revisions: a.revisions,
      controller: a.gitops?.controller,
      ciDelayMs,
      ciFail: process.env.GIT_SIM_CI_FAIL === "1",
      approvedBy: approvalGrantFor(l.events, action.id)?.approvedBy,
      safetyCheck: async () => ({ ok: gate0.outcome === "execute", detail: gate0.summary }),
      analysis: revertAnalysis ?? undefined,
      approvedStrategy: isForwardFix(action) ? "field_forward_fix" : "commit_revert",
    });
  const live = () => new SimulatedClusterRemediation(cluster, action.channel === "mesh_runtime" ? "mesh_runtime" : "live_cluster", actor.id);
  // ADR 0006: a git_pr action on an enabled, connected repository becomes a real remediation PR; a live write on an
  // object such a connection owns is refused. Everything else (every replay) keeps the simulated adapter.
  const route = action.level === "escalate" ? ({ kind: "simulated", reason: "escalation" } as const) : await routeFor(ctx, l, action);

  if (dryRun && route.kind === "gitops") {
    const p = await prepareGitOps(ctx, route.connection, action, l.analysis.revisions);
    const preview = p.ok
      ? { route: "gitops", connection: route.connection.id, repository: route.connection.repositoryId, branch: route.connection.targetBranch, baseSha: p.prep.baseSha, path: p.prep.path, changes: p.prep.changes, note: `Would open a PR on ${route.connection.repositoryId} (${route.connection.targetBranch} @ ${p.prep.baseSha.slice(0, 10)}) changing only ${p.prep.changes.map((c) => c.field).join(", ")}; nothing reaches the live system until ${route.connection.controller} syncs the merge` }
      : { route: "gitops", connection: route.connection.id, error: p.error };
    return { status: 200, body: { dryRun: true, actionId: action.id, preview, gate: gate0, incident: listItem(l.row) } };
  }
  if (dryRun && route.kind === "refused") {
    // What a real execute would answer (409 route.code), without touching the incident.
    const preview = { route: "refused", code: route.code, message: route.message, detail: route.detail, connectionId: route.connectionId, controller: route.controller };
    return { status: 200, body: { dryRun: true, actionId: action.id, preview, gate: gate0, incident: listItem(l.row) } };
  }
  if (dryRun) {
    const preview = action.channel === "git_pr" ? await git().dryRun(ra) : action.channel === "none" ? null : await live().dryRun(ra);
    const revertConflict = revertAnalysis && !revertAnalysis.revertApplies ? revertConflictEvidence(revertAnalysis) : null;
    return { status: 200, body: { dryRun: true, actionId: action.id, preview, gate: gate0, ...(revertConflict ? { revertConflict } : {}), incident: listItem(l.row) } };
  }

  // 3. idempotency (before approval and state: a replay answers with the original outcome even if the incident moved on)
  const scopedKey = `${id}:${key}`;
  const argsDigest = digestOf({ incidentId: id, actionId: action.id, args: actionDigest(action) });
  const idem = new PgIdempotencyStore(ctx.sql, id);
  const existing = await idem.get(scopedKey);
  const noopCmd: RemediationCommand<null> = {
    actionId: action.id,
    idempotencyKey: scopedKey,
    argsDigest,
    precondition: async () => ({ ok: false, error: "not executed" }),
    execute: async () => ({ status: "failed", detail: "not executed" }),
    undo: async () => ({ status: "failed", detail: "not executed" }),
  };
  // An in_progress reservation whose lease expired (its executor presumed dead) is not answered as a replay: it goes
  // through the gate and state checks below, and executeOnce takes the key over atomically (lease recovery).
  // A replay of a live-feed execution answers with the order the first execution recorded.
  const replayedOrder = async () => {
    const o = isLiveFeed(l.row.scenarioId) ? await ctx.liveRemediations.byIdempotencyKey(scopedKey) : null;
    const g = route.kind === "gitops" ? await ctx.gitops.byIdempotencyKey(scopedKey) : null;
    return { ...(o ? { liveRemediation: { id: o.id, status: o.status } } : {}), ...(g ? { gitopsRemediation: gitopsBrief(g) } : {}) };
  };
  // A delayed Git-PR saga continues on the worker (CI → merge → sync), queued with the completion.
  const sagaContinuation = (prNumber: number): NonNullable<AppendOptions["outbox"]> => [
    { topic: "saga_step", aggregateId: id, dedupeKey: `saga:${scopedKey}`, payload: { kind: "git_pr.continue", incidentId: id, runId: l.row.runId, prNumber, actionId: action.id, idempotencyKey: scopedKey, controller: a.gitops?.controller ?? null }, delayMs: ciDelayMs },
  ];
  // R17 ("killed after the effect, before the incident is updated"): the executor died after the idempotency record was
  // DONE with an applied outcome, before step 7 appended the completion. A replay of the key then records step 7 from the
  // RECORDED outcome (the side effect is never re-run), in the same append as its action_replayed, exactly once.
  // GitOps ("accepted") completions come from the sync driver and are never recovered here; nor are escalations.
  const recoverCompletion = async (replayEvents: IncidentEvent[], record: { outcome?: ExecutionOutcome; firstAtMs: number; actor: Actor }) => {
    const outcome = record.outcome;
    if (!recoverableOutcome(outcome, { level: action.level, route: route.kind, planCurrent: l.plan?.id === plan.id })) return null;
    // An autonomous action records execute_auto in the same append: lost with it, the incident is still PLANNING.
    const planning = l.state.status === "PLANNING" && gate0.outcome === "execute" && gate0.mode === "autonomous";
    if (!completionMissing(l, action.id, planning)) return null;
    const pr = action.channel === "git_pr" ? await new GitPullRequestStore(ctx.sql).byKey(scopedKey) : null;
    const order = isLiveFeed(l.row.scenarioId) ? await ctx.liveRemediations.byIdempotencyKey(scopedKey) : null;
    const original = record.actor;
    return appendCompletion(
      ctx.incidents,
      l,
      () => loadIncident(ctx, id),
      {
        incidentId: id,
        key,
        action,
        actor: original,
        platform: PLATFORM,
        outcome,
        pre: planning ? [[{ kind: "execute_auto", actionId: action.id }, original]] : [],
        failureEvents: [],
        executed: {
          idempotencyKey: key,
          detail: outcome.detail,
          channel: action.channel,
          planId: plan.id,
          level: action.level,
          prNumber: pr?.number ?? null,
          saga: null,
          leaseRecovered: null,
          ...(order ? { liveRemediationId: order.id } : {}),
          recovered: "idempotency_record",
          recoveredFrom: {
            source: "idempotency_record",
            originalAtMs: record.firstAtMs,
            originalActor: original.id,
            recoveredBy: actor.id,
            note: `Completion recovered from the idempotency record of key ${key}: the executor recorded the applied outcome but died before the incident was updated; the side effect was not re-run`,
          },
        },
        // A delayed saga whose continuation was lost with the completion: queue it again (deduped by key).
        outbox: pr && pr.status === "open" ? sagaContinuation(pr.number) : [],
      },
      { lead: replayEvents, stillNeeded: (cur) => completionMissing(cur, action.id, planning) },
    );
  };
  if (existing && !(existing.state === "in_progress" && existing.leaseExpired)) {
    const r = await executeOnce(idem, noopCmd, null, actor, { ...eventCtx(l.nowMs), incidentId: id });
    const events = r.ok ? r.value.events : r.error.events;
    for (const e of events) Object.assign(e.payload, { idempotencyKey: key });
    const recovered = r.ok ? await recoverCompletion(events, existing) : null;
    const row = recovered ? recovered.row : await ctx.incidents.append(id, events);
    if (r.ok) {
      return {
        status: 200,
        body: { replayed: true, outcome: r.value.outcome, originalAt: new Date(existing.firstAtMs).toISOString(), originalActor: existing.actor, actionId: action.id, idempotencyKey: key, ...(recovered?.recorded ? { completionRecovered: true } : {}), ...(await replayedOrder()), incident: listItem(row) },
      };
    }
    throw conflict(r.error.code, r.error.message, r.error.code === "IN_PROGRESS" ? "Retry shortly with the same key; the side effect is applied once" : "Use a new idempotency key for different arguments", {
      currentStatus: row.status,
      idempotencyKey: key,
    });
  }

  // 4. authorisation and approval (the safety chain; the model never runs this)
  const refuse = async (code: string, status: number, message: string, detail: string, extra: Record<string, unknown>, escalate = false): Promise<never> => {
    const ectx = eventCtx(l.nowMs);
    const events: IncidentEvent[] = [
      makeEvent(ectx, id, "action_refused", actor, {
        actionId: action.id,
        idempotencyKey: key,
        code,
        reason: message,
        blockedBy: extra.blockedBy ?? null,
        heldBy: extra.heldBy ?? [],
        ...(extra.selfHealRevert ? { selfHealRevert: extra.selfHealRevert } : {}),
      }),
    ];
    if (escalate && ["PLANNING", "EXECUTING", "VERIFYING"].includes(l.state.status)) {
      const r = run(fold(id, [...l.state.events, ...events]), { kind: "escalate", reason: message }, PLATFORM, l.nowMs);
      if (r.ok) events.push(...r.value);
    }
    const row = await ctx.incidents.append(id, events);
    // 14B-3: recorded once the contention is stored (also counted from the event store on /api/metrics).
    const sh = extra.selfHealRevert as SelfHealRevert | undefined;
    if (sh) recordSelfHealRevert(sh.target, sh.controller);
    throw new HttpError(status, code, message, detail, { ...extra, currentStatus: row.status, previousStatus: l.state.status, escalated: row.status === "ESCALATED" && l.state.status !== "ESCALATED" });
  };

  if (action.level !== "escalate") {
    const gate = gate0;
    if (gate.outcome === "refused") {
      const blocked = gate.trace.find((t) => t.guardId === gate.blockedBy);
      await refuse(
        gate.blockedBy === "autonomy" && l.settings.killSwitch ? "KILL_SWITCH" : "GUARD_REFUSED",
        409,
        gate.summary,
        gate.escalate ? "Automatic handling stopped and the incident was escalated; a human owns it now" : `Blocked by the ${blocked?.guardName ?? gate.blockedBy} guard; nothing was changed`,
        { blockedBy: gate.blockedBy, trace: gate.trace, ...(gate.blockedBy === "self_heal" ? { selfHealRevert: selfHealRevertOf(l, action) } : {}) },
        gate.escalate,
      );
    }
    if (gate.outcome === "requires_approval") {
      const role = gate.approverRole ?? approverRoleFor(a, action);
      const recency = gate.trace.find((t) => t.guardId === "human_recency" && t.outcome === "hold");
      const rev = targetRevisionFor(a, action);
      const approvalMsg = `Action ${action.id} requires approval from a ${role}, which has not been granted`;
      await refuse(
        recency ? "RECENT_HUMAN_CHANGE" : "APPROVAL_REQUIRED",
        409,
        recency ? `${approvalMsg}: ${recency.reason}` : `${approvalMsg}. ${gate.summary}`,
        `The incident stays ${l.state.status}. Ask a ${role} (${holdersOf(role).join(", ")}) to approve via POST /api/incidents/${id}/approvals, or send it back to review.`,
        {
          approverRole: role,
          heldBy: gate.heldBy,
          approvalMissing: true,
          recentHumanChange: recency && rev ? { author: rev.author, mergedBy: rev.mergedBy ?? null, committedAt: new Date(rev.committedAtMs).toISOString(), ageMinutes: recency.facts?.ageMinutes ?? null, commit: rev.commitSha } : null,
          trace: gate.trace,
        },
      );
    }
  }
  // ADR 0006: the platform never writes GitOps-owned live state, and a Git change goes only to a usable connection.
  if (route.kind === "refused") {
    await refuse(route.code, 409, route.message, route.detail, { blockedBy: "gitops_route", connectionId: route.connectionId, controller: route.controller });
  }

  // 5. state preconditions (each refusal recorded as action_refused, the incident left as it was)
  const pre: [LifecycleCommand, Actor][] = [];
  const statusOr = async (allowed: string[], what: string) => {
    try {
      assertStatus(l.state, allowed, what);
    } catch (e) {
      if (e instanceof HttpError) await refuse(e.code, e.status, e.message, e.detail, e.extra);
      throw e;
    }
  };
  if (action.level === "escalate") {
    // A human may also hand over while an approval is pending (the core refuses that for agents).
    await statusOr(["PLANNING", "EXECUTING", "VERIFYING", ...(actor.kind === "human" ? ["AWAITING_APPROVAL"] : [])], `run ${action.id} (escalate)`);
  } else if (gate0.mode === "autonomous") {
    await statusOr(["PLANNING", "EXECUTING"], `execute ${action.id}`);
    if (l.state.status === "PLANNING") pre.push([{ kind: "execute_auto", actionId: action.id }, actor]);
  } else {
    await statusOr(["EXECUTING"], `execute ${action.id}`);
  }
  if (l.plan && plan.id !== l.plan.id) {
    await refuse("PLAN_SUPERSEDED", 409, `${action.id} belongs to ${plan.id}, which was replaced by ${l.plan.id}`, "Execute an action of the current plan", { currentPlanId: l.plan.id });
  }
  // One active remediation PR per exact change: a different key for the same change is not a second PR.
  if (route.kind === "gitops") {
    const inFlight = await activeFor(ctx, id, argsDigest);
    if (inFlight) {
      await refuse("REMEDIATION_IN_FLIGHT", 409, `${inFlight.id} already carries this change (PR ${inFlight.pr ? `#${inFlight.pr.number}` : "opening"}, ${inFlight.state})`, "Follow it on the incident's GitOps card, or replay with its original idempotency key", { remediationId: inFlight.id, gitopsRemediation: gitopsBrief(inFlight) });
    }
  }

  // 5b. R11 revert conflict: the core's conflict-aware saga runs its first steps (safety_check → revert_conflict_check,
  // with the forge's `git revert` dry-run). A revert that conflicts with a later commit is never forced and nothing is
  // opened: the field-level forward-fix (revertResolutionAction) is proposed as a NEW action with its own approval.
  // EXECUTING cannot go back to PLANNING (Section 9), so the incident is escalated with the evidence; a human resumes
  // (PATCH status=PLANNING) and re-plans, and the new plan carries the forward-fix in the revert's place.
  if (action.channel === "git_pr" && revertAnalysis) {
    const check = await git().checkRevert(ra, scopedKey);
    if (check.blocked) {
      const an = check.analysis;
      const evidence = revertConflictEvidence(an);
      const proposal = check.chosen === "field_forward_fix" ? revertResolutionAction(an, () => `${action.id}-forward-fix`, a.constrainedService) : null;
      const role = proposal ? approverRoleFor(a, proposal) : approverRoleFor(a, action);
      const forwardFix = proposal
        ? {
            title: proposal.title,
            description: proposal.description,
            channel: proposal.channel,
            target: proposal.target,
            args: proposal.args,
            argsDigest: actionDigest(proposal),
            allowlisted: proposal.allowlisted,
            requiresApproval: true,
            approverRole: role,
            approvers: holdersOf(role),
            reversibility: proposal.reversibility,
            patch: { baseCommit: an.patch.baseCommit, changes: an.patch.changes, preserved: an.patch.preserved, untouched: an.patch.untouched, body: an.patch.body },
            decisions: an.decisions,
            rationale: proposal.rationale,
          }
        : null;
      const shas = [...new Set(an.conflicts.map((c) => c.laterCommitSha))].join(", ");
      const code = check.chosen === "commit_revert" ? "FORWARD_FIX_STALE" : "REVERT_CONFLICT";
      const message =
        check.chosen === "field_forward_fix"
          ? `git revert ${an.causeCommit} conflicts with later commit ${shas} in ${an.path}: the revert was not forced and nothing was opened. Proposed instead: ${an.patch.title}, a new action that needs a ${role}'s approval`
          : check.chosen === "commit_revert"
            ? `${action.id} is a forward-fix of ${an.causeCommit}, but the revert now applies cleanly: nothing was opened; re-plan`
            : `git revert ${an.causeCommit} conflicts and no field-level change remains to make: ${check.saga.log.at(-1)?.detail ?? ""}`;
      const ectx = eventCtx(l.nowMs);
      const events: IncidentEvent[] = [
        makeEvent(ectx, id, "action_refused", actor, {
          actionId: action.id,
          planId: plan.id,
          idempotencyKey: key,
          code,
          reason: message,
          blockedBy: "revert_conflict_check",
          heldBy: [],
          revertConflict: evidence,
          forwardFix,
          saga: check.saga.log,
        }),
      ];
      if (l.state.status === "EXECUTING") {
        const r = run(fold(id, [...l.state.events, ...events]), { kind: "escalate", reason: message, evidence: an.conflicts.map((c) => c.laterRevisionId) }, PLATFORM, l.nowMs);
        if (r.ok) {
          const escalated = r.value.find((e) => e.type === "incident_escalated");
          if (escalated) Object.assign(escalated.payload, { actionId: action.id, planId: plan.id, code });
          events.push(...r.value);
        }
      }
      const row = await ctx.incidents.append(id, events);
      const escalated = row.status === "ESCALATED" && l.state.status !== "ESCALATED";
      throw new HttpError(
        409,
        code,
        message,
        escalated
          ? `The incident left EXECUTING for ESCALATED (the approved revert cannot run as approved). A human resumes it and re-plans; the new plan proposes the forward-fix in place of the revert.`
          : `The incident stays ${row.status}. Re-plan (POST /api/incidents/${id}/plans): the new plan proposes the forward-fix in place of the revert.`,
        {
          actionId: action.id,
          planId: plan.id,
          revertConflict: evidence,
          forwardFix,
          saga: check.saga,
          previousStatus: l.state.status,
          currentStatus: row.status,
          escalated,
          nextSteps: [
            ...(escalated ? [`PATCH /api/incidents/${id} {"status": "PLANNING", "reason": ...} to resume`] : []),
            `POST /api/incidents/${id}/plans: the plan proposes the forward-fix (${an.patch.title})`,
            `POST /api/incidents/${id}/approvals {"decision": "approve", "action_id": <the forward-fix>} by a ${role} (${holdersOf(role).join(", ")})`,
            `POST /api/incidents/${id}/actions {"action_id": <the forward-fix>}: opens the forward-fix PR on ${an.patch.baseCommit} → CI → sync`,
          ],
        },
      );
    }
  }

  // 6. execute once (Command: idempotency key, precondition, execute, undo)
  let gitAdapter: GitPullRequestRemediation | null = null;
  // A live feed (demo-mesh) is a real system: the applied fix becomes an order its remediator pulls, applies to the
  // real files and reports back (demo-mesh/runtime/PROTOCOL.md, "Real remediation"). Recorded inside execute, keyed by
  // the idempotency key, so a replay or a lease recovery never creates a second order.
  let liveOrder: LiveRemediation | null = null;
  let gitopsPrep: GitOpsPrep | null = null;
  let gitopsRecord: GitOpsRemediationRecord | null = null;
  let gitopsPendingEffects: Parameters<typeof driveInline>[2] = {};
  const recordLiveOrder = async (outcome: ExecutionOutcome): Promise<ExecutionOutcome> => {
    if (outcome.status !== "applied" || !isLiveFeed(l.row.scenarioId) || !action.target) return outcome;
    const forward = isForwardFix(action) && typeof action.args.field === "string";
    const field = forward ? String(action.args.field) : ra.field!;
    const fromValue = action.args.from !== undefined ? String(action.args.from) : outcome.before !== undefined ? String(outcome.before) : "";
    const toValue = action.args.to !== undefined ? String(action.args.to) : ra.toValue!;
    // Never an order a live system could turn into a path outside its own config (also checked in the precondition).
    const refused = liveTargetProblem(action.target.kind, action.target.name, field);
    if (refused) return { ...outcome, status: "failed", detail: `${outcome.detail}; no order sent to ${l.row.scenarioId}: ${refused}` };
    liveOrder = await ctx.liveRemediations.create({
      feed: l.row.scenarioId,
      incidentId: id,
      runId: l.row.runId,
      actionId: action.id,
      idempotencyKey: scopedKey,
      channel: action.channel,
      level: action.level,
      revisionId: targetRevisionFor(a, action)?.id ?? null,
      objectKind: action.target.kind,
      objectName: action.target.name,
      field,
      fromValue,
      toValue,
      approvedBy: approvalGrantFor(l.events, action.id)?.approvedBy ?? null,
      actor: actor.id,
    });
    return { ...outcome, detail: `${outcome.detail}; order ${liveOrder.id} sent to ${l.row.scenarioId} to apply on the real system` };
  };
  const cmd: RemediationCommand<null> = {
    actionId: action.id,
    idempotencyKey: scopedKey,
    argsDigest,
    precondition: async () => {
      if (action.level !== "escalate" && action.target && isLiveFeed(l.row.scenarioId)) {
        const refused = liveTargetProblem(action.target.kind, action.target.name, typeof action.args.field === "string" ? action.args.field : ra.field);
        if (refused) return { ok: false, error: `${action.target.kind}/${action.target.name} cannot be changed on ${l.row.scenarioId}: ${refused}` };
      }
      // GitOps route: Git (the target branch's head) is the source of truth; the file must still declare each `from`.
      if (route.kind === "gitops") {
        const p = await prepareGitOps(ctx, route.connection, action, l.analysis.revisions);
        if (!p.ok) return { ok: false, error: p.error };
        gitopsPrep = p.prep;
        return { ok: true, value: undefined };
      }
      if (action.level === "escalate" || action.args.from === undefined) return { ok: true, value: undefined };
      // A forward-fix may restore several fields of one commit: args.field / args.from are comma-joined, in order.
      const fields = typeof action.args.field === "string" && isForwardFix(action) ? action.args.field.split(",") : [ra.field!];
      const froms = fields.length > 1 ? String(action.args.from).split(",") : [String(action.args.from)];
      for (let i = 0; i < fields.length; i++) {
        const cur = await cluster.get(ra.target, fields[i]);
        if (cur !== null && cur !== froms[i]) {
          return { ok: false, error: `${ra.target} ${fields[i]} is ${cur} on the cluster, expected ${froms[i]}; the world changed since the plan` };
        }
      }
      return { ok: true, value: undefined };
    },
    execute: async (): Promise<ExecutionOutcome> => {
      if (action.level === "escalate") return { status: "applied", detail: `Escalated to ${String(action.args.to ?? "sre-on-call")} with the evidence bundle` };
      // GitOps route (ADR 0006): nothing is written live and no order is sent; the remediation PR is created and the
      // incident stays EXECUTING until the controller confirms the sync (the driver dispatches complete_execution).
      if (route.kind === "gitops") {
        const prep = gitopsPrep ?? (await prepareGitOps(ctx, route.connection, action, l.analysis.revisions).then((p) => (p.ok ? p.prep : null)));
        if (!prep) return { status: "failed", detail: "Git changed since the plan; no PR was opened" };
        const r = await createRemediation(ctx, { l, plan, action, conn: route.connection, prep, scopedKey, argsDigest, approvedBy: approvalGrantFor(l.events, action.id)?.approvedBy ?? null });
        gitopsRecord = r.record;
        gitopsPendingEffects = { pendingEffects: r.pendingEffects };
        const what = prep.changes.map((c) => `${c.field} ${c.from} → ${c.to}`).join(", ");
        return {
          status: "accepted",
          detail: r.conflictId
            ? `${r.conflictId} already carries this change on ${route.connection.repositoryId}; no second PR`
            : `Remediation ${r.record.id}: PR on ${r.record.branch} → ${route.connection.repositoryId}:${route.connection.targetBranch} (${what}); awaiting CI and a merge approval, then ${route.connection.controller}'s sync. Nothing was written to the live system.`,
          before: prep.changes.map((c) => c.from).join(","),
          after: prep.changes.map((c) => c.to).join(","),
        };
      }
      if (action.channel === "git_pr") {
        gitAdapter = git();
        const res = await gitAdapter.apply(ra, scopedKey);
        return recordLiveOrder({ status: res.applied ? "applied" : "failed", detail: res.note, before: res.before, after: res.after });
      }
      const res = await live().apply(ra, scopedKey);
      return recordLiveOrder({ status: res.applied ? "applied" : "failed", detail: res.note, before: res.before, after: res.after });
    },
    undo: async () => {
      const restored = await cluster.undo(scopedKey, actor.id);
      return { status: "applied", detail: `restored ${restored.map((x) => `${x.field}=${x.restored}`).join(", ")}` };
    },
  };
  // The Git-PR saga (PR → CI → sync) can take minutes: hold its reservation longer before presuming it dead.
  const store = new PgIdempotencyStore(ctx.sql, id, action.channel === "git_pr" ? { leaseMs: 180_000 } : {});
  const result = await executeOnce(store, cmd, null, actor, { ...eventCtx(l.nowMs), incidentId: id });
  if (!result.ok) {
    for (const e of result.error.events) Object.assign(e.payload, { idempotencyKey: key, code: result.error.code });
    if (result.error.code !== "PRECONDITION_FAILED") {
      const row = await ctx.incidents.append(id, result.error.events);
      throw conflict(result.error.code, result.error.message, "Retry with the same key", { currentStatus: row.status });
    }
    // The world changed since the plan. An approved action already moved the incident to EXECUTING: it must not be
    // stranded there (Section 9: EXECUTING → ESCALATED when the platform cannot proceed); a human resumes and re-plans.
    const after = afterExecutionFailure({ status: l.state.status, actionId: action.id, kind: "precondition_failed", detail: result.error.message });
    const events: IncidentEvent[] = [...result.error.events];
    if (after.command) {
      const r = run(fold(id, [...l.state.events, ...events]), after.command, PLATFORM, l.nowMs);
      if (r.ok) {
        const escalated = r.value.find((e) => e.type === "incident_escalated");
        if (escalated) Object.assign(escalated.payload, { actionId: action.id, planId: plan.id, code: "PRECONDITION_FAILED" });
        events.push(...r.value);
      }
    }
    const row = await ctx.incidents.append(id, events);
    throw conflict("PRECONDITION_FAILED", result.error.message, after.explanation, {
      actionId: action.id,
      planId: plan.id,
      previousStatus: l.state.status,
      currentStatus: row.status,
      escalated: row.status === "ESCALATED" && l.state.status !== "ESCALATED",
      nextSteps:
        row.status === "ESCALATED"
          ? [`PATCH /api/incidents/${id} {"status": "PLANNING", "reason": ...} to resume`, `POST /api/incidents/${id}/plans to re-plan against the cluster as it is now`]
          : [`POST /api/incidents/${id}/plans to re-plan against the cluster as it is now`],
    });
  }
  if (result.value.replayed) {
    // Lost a race to a concurrent submission whose record is done: the same completion recovery as the replay above.
    const record = await idem.get(scopedKey);
    const recovered = record ? await recoverCompletion(result.value.events, record) : null;
    const row = recovered ? recovered.row : await ctx.incidents.append(id, result.value.events);
    return { status: 200, body: { replayed: true, outcome: result.value.outcome, actionId: action.id, idempotencyKey: key, ...(recovered?.recorded ? { completionRecovered: true } : {}), ...(await replayedOrder()), incident: listItem(row) } };
  }

  // 7. record: lifecycle events + outbox, in one transaction; retried on a concurrent append (the effect is already keyed).
  const outcome = result.value.outcome;
  const ga = gitAdapter as GitPullRequestRemediation | null;
  const pr = ga?.lastPr;
  const saga = ga?.lastSaga;
  // R11: which strategy Git allowed (commit revert or field-level forward-fix) and its dry-run answer.
  const order = liveOrder as LiveRemediation | null;
  const revertCheckView = ga?.lastCheck
    ? { strategy: ga.lastCheck.chosen, approved: isForwardFix(action) ? "field_forward_fix" : "commit_revert", gitDryRun: ga.lastCheck.dryRun.detail, conflicts: ga.lastCheck.analysis.conflicts.length, preserved: ga.lastCheck.analysis.patch.preserved }
    : null;
  // GitOps route: the PR was started, nothing is complete. Only remediation_started + gitops_remediation are recorded
  // (no complete_execution): the incident stays EXECUTING until the controller confirms the sync. 202 Accepted.
  if (outcome.status === "accepted") {
    const rec0 = gitopsRecord as GitOpsRemediationRecord | null;
    let row: IncidentRow | undefined;
    for (let attempt = 0; ; attempt++) {
      const cur = attempt === 0 ? l : await loadIncident(ctx, id);
      const events: IncidentEvent[] = [];
      let s = cur.state;
      for (const [c, who] of attempt === 0 || cur.state.status === "PLANNING" ? pre : []) {
        const r = run(s, c, who, cur.nowMs);
        if (!r.ok) break;
        events.push(...r.value);
        s = fold(id, [...s.events, ...r.value]);
      }
      const ref = { idempotencyKey: key, planId: plan.id, channel: action.channel, level: action.level, route: "gitops", gitopsRemediationId: rec0?.id ?? null, connectionId: route.kind === "gitops" ? route.connection.id : null };
      events.push(...result.value.events.map((e) => ({ ...e, payload: { ...e.payload, ...ref } })));
      if (rec0) events.push(makeEvent(eventCtx(cur.nowMs), id, "gitops_remediation", actor, { ...ref, to: rec0.state, trigger: "execute", detail: outcome.detail, branch: rec0.branch, changes: rec0.changes, baseSha: rec0.baseSha, diffDigest: rec0.diffDigest }));
      try {
        row = await ctx.incidents.append(id, events, { expectedVersion: cur.row.version });
        break;
      } catch (e) {
        if (e instanceof ConcurrencyError && attempt < 3) continue;
        throw e;
      }
    }
    // One driver step now opens the PR and requests CI; the worker drives it on every 5 s from here.
    const driven = rec0 ? await driveInline(ctx, rec0, gitopsPendingEffects) : null;
    const latest = (await ctx.incidents.get(id)) ?? row!;
    return {
      status: 202,
      body: {
        replayed: false,
        leaseRecovered: result.value.leaseRecovered === true,
        outcome: driven?.pr ? { ...outcome, detail: `PR #${driven.pr.number} opened: ${outcome.detail}` } : outcome,
        actionId: action.id,
        planId: plan.id,
        idempotencyKey: key,
        mode: gate0.mode,
        route: "gitops",
        gitopsRemediation: driven ? gitopsBrief(driven) : null,
        incident: listItem(latest),
      },
    };
  }
  const outbox = ciDelayMs > 0 && pr && outcome.status === "applied" ? sagaContinuation(pr.number) : [];
  const { row } = await appendCompletion(ctx.incidents, l, () => loadIncident(ctx, id), {
    incidentId: id,
    key,
    action,
    actor,
    platform: PLATFORM,
    outcome,
    pre,
    failureEvents: result.value.events.map((e) => ({ ...e, payload: { ...e.payload, idempotencyKey: key, saga: saga?.log } })),
    executed: { idempotencyKey: key, detail: outcome.detail, channel: action.channel, planId: plan.id, level: action.level, prNumber: pr?.number ?? null, ...(revertCheckView ? { revertCheck: revertCheckView } : {}), saga: saga?.log ?? null, leaseRecovered: (result.value.events[0]?.payload as Record<string, unknown> | undefined)?.leaseRecovered ?? null, ...(order ? { liveRemediationId: order.id } : {}) },
    outbox,
  });
  return {
    status: 201,
    body: {
      replayed: false,
      leaseRecovered: result.value.leaseRecovered === true,
      outcome,
      actionId: action.id,
      planId: plan.id,
      idempotencyKey: key,
      mode: action.level === "escalate" ? "escalation" : gate0.mode,
      pullRequest: pr ?? null,
      revertCheck: revertCheckView,
      saga: saga ?? null,
      queued: outbox.length > 0,
      ...(order ? { liveRemediation: { id: order.id, status: order.status } } : {}),
      incident: listItem(row),
    },
  };
}

// ---------- verification ----------

export async function recordVerification(ctx: IncidentCtx, id: string, body: Body) {
  assertKnownFields(body, FIELDS.verification);
  const actor = parseActor(body, { required: false, fallback: "verifier" });
  const rawSnaps = body?.snapshots;
  let snapshots: IndicatorSnapshot[] | null = null;
  const num = (v: unknown) => (typeof v === "number" ? v : NaN);
  if (rawSnaps !== undefined) {
    if (!Array.isArray(rawSnaps) || rawSnaps.length === 0 || rawSnaps.length > 10_000) {
      throw unprocessable("INVALID_FIELD", "snapshots must be a non-empty array (at most 10000)", '[{"at_ms": 1796...,"error_rate": 0.0004, "total": 3000}]', { field: "snapshots" });
    }
    snapshots = rawSnaps.map((x, i) => {
      const o = (x ?? {}) as Record<string, unknown>;
      const at = num(o.at_ms), er = num(o.error_rate), total = num(o.total);
      if (!Number.isFinite(at) || !Number.isFinite(er) || er < 0 || er > 1 || !Number.isInteger(total) || total < 0) {
        throw unprocessable("INVALID_FIELD", `snapshots[${i}] is invalid`, "Each needs at_ms (epoch ms), error_rate (0..1) and total (whole number), as JSON numbers", { field: `snapshots[${i}]` });
      }
      return { atMs: at, errorRate: er, total };
    });
  }
  // R6: a recovery holds over time; a caller may lengthen the hold, never shorten it below the policy floor.
  const holdIn = parseHoldMs(body);
  let nowIn: number | undefined;
  if (body?.now_ms !== undefined) {
    if (!snapshots) throw unprocessable("INVALID_FIELD", "now_ms is only meaningful with snapshots", "Send snapshots with it, or omit both for a platform-measured verification", { field: "now_ms" });
    nowIn = num(body.now_ms);
    if (!Number.isFinite(nowIn)) throw unprocessable("INVALID_FIELD", "now_ms must be a finite number (epoch ms)", `Got ${JSON.stringify(body.now_ms)}`, { field: "now_ms" });
  }
  // Reported measurements are a directory person's statement: no HTTP caller is a system actor, and the agent (or the
  // platform's default "verifier") may only ask the platform to measure.
  if (snapshots) requireSnapshotReporter(actor);
  else requireKnownActor(actor, "Requesting a verification");

  const l = await loadIncident(ctx, id);
  await guardStatus(ctx, l, actor, ["VERIFYING"], "record a verification", "record_verification");
  if (snapshots) {
    // A recovery is observed after the change and before now: anything else is not evidence of this recovery.
    const since = l.state.processing.lastExecution?.atMs;
    const bad = snapshots.findIndex((x) => (since !== undefined && x.atMs < since) || x.atMs > l.nowMs);
    if (bad >= 0) {
      const at = snapshots[bad].atMs;
      throw unprocessable(
        "INVALID_FIELD",
        `snapshots[${bad}].at_ms is ${since !== undefined && at < since ? "before the last execution" : "in the future"}`,
        `Snapshots must fall between the last execution (${since !== undefined ? new Date(since).toISOString() : "n/a"}) and the incident's now (${new Date(l.nowMs).toISOString()})`,
        { field: `snapshots[${bad}].at_ms`, lastExecutionAtMs: since ?? null, nowMs: l.nowMs },
      );
    }
    if (nowIn !== undefined && (nowIn > l.nowMs || nowIn < Math.max(...snapshots.map((x) => x.atMs)))) {
      throw unprocessable("INVALID_FIELD", "now_ms is outside the snapshots' window", `now_ms must be ≥ the last snapshot and ≤ the incident's now (${l.nowMs})`, { field: "now_ms", nowMs: l.nowMs });
    }
  }
  const a = l.analysis;
  const cluster = new SimulatedCluster(ctx.sql, l.row.runId);
  await cluster.seed(a.revisions);
  // A live feed (demo-mesh) is a real system: without reported snapshots the platform measures its own published
  // telemetry after the change, and the cause counts as removed once the live system reported the order applied.
  const liveFeed = !snapshots && isLiveFeed(l.row.scenarioId);
  const holdMs = holdIn ?? (liveFeed ? VERIFICATION_HOLD.liveMs : VERIFICATION_HOLD.simulatedMs);
  const orders = liveFeed ? await ctx.liveRemediations.list({ incidentId: id, limit: 500 }) : [];
  const appliedOrder = orders.filter((o) => o.status === "applied").at(-1) ?? null;
  const latestOrder = orders.at(-1) ?? null;

  // Cause removed: the attributed field no longer holds the bad value on the (simulated) cluster, or, on a live
  // feed, the live system reported an order of this incident applied to the real system.
  const cause = l.state.processing.attribution?.cause;
  const live = cause ? await cluster.get(`${cause.objectKind}/${cause.objectName}`, cause.field) : null;
  // GitOps route (ADR 0006): the cause is removed only when the controller confirmed the merged fix synced (the reported
  // fields equal the fix) and nothing re-applied the bad value since; a PR, CI or merge alone is never recovery.
  const gitopsV = liveFeed || process.env.GITOPS_REPLAY === "1" ? await gitopsVerificationFacts(ctx, id, l.state.processing.lastExecution?.actionId) : null;
  const causeRemoved = gitopsV ? gitopsV.causeRemoved : orders.length ? appliedOrder !== null : cause ? live === cause.previousValue : !!l.state.processing.lastExecution;
  const prs = await new GitPullRequestStore(ctx.sql).forIncident(id);
  const pendingSync = prs.filter((p) => ["open", "ci_passed", "merged"].includes(p.status));

  // Symptom: reported snapshots, or the simulation (fixtures hold no post-remediation telemetry).
  const execAt = l.state.processing.lastExecution?.atMs ?? l.nowMs;
  let observation: "reported" | "simulated" | "measured" = "reported";
  let nowMs = l.nowMs;
  let measuredRunId: string | null = null;
  if (liveFeed) {
    observation = "measured";
    const m = await measuredSnapshots(ctx, l, execAt);
    snapshots = m?.snapshots ?? [];
    nowMs = m?.nowMs ?? l.nowMs;
    measuredRunId = m?.runId ?? null;
  } else if (!snapshots) {
    observation = "simulated";
    const sim = (l.analysis.run.context ?? {}) as { simulation?: { rollback_restores_service?: boolean }; remediation?: { cause_removed?: boolean } };
    const persists = sim.simulation?.rollback_restores_service === false || sim.remediation?.cause_removed === true;
    const rate = causeRemoved && !persists ? a.baselineErrorRate : a.health.edge.measured.errorRate;
    snapshots = [];
    for (let t = execAt; t <= execAt + holdMs + 1; t += 30_000) snapshots.push({ atMs: t, errorRate: rate, total: a.requestsPer30s });
    if (!snapshots.length) snapshots.push({ atMs: execAt, errorRate: rate, total: a.requestsPer30s });
    nowMs = execAt + holdMs;
  } else {
    nowMs = nowIn ?? Math.max(...snapshots.map((s) => s.atMs));
  }
  const v = snapshots.length
    ? verifyRecovery({ snapshots, objective: a.health.edge.policy.objective, holdMs, nowMs, causeRemoved, minRequests: 10 })
    : {
        causeRemoved,
        symptomResolved: false,
        recovered: false,
        heldForMs: 0,
        reason: `No snapshot from ${l.row.scenarioId} covers the time after the action yet (it publishes every 30 s); verify again shortly`,
        next: "keep_watching" as const,
      };
  // The live system has not applied the order yet: the symptom cannot have gone, and that is not a failed fix.
  const awaitingLive = liveFeed && latestOrder?.status === "pending" && !v.recovered;
  if (awaitingLive) v.reason = `Waiting for ${latestOrder!.feed} to apply ${latestOrder!.id} to the real system; ${v.reason}`;
  const awaitingSync = !!gitopsV?.pending && !v.recovered;
  if (awaitingSync) v.reason = `Waiting for ${gitopsV!.rec.controller} to sync ${gitopsV!.rec.id} (${gitopsV!.rec.state}); ${v.reason}`;
  if (gitopsV?.regressed) v.reason = `${gitopsV.rec.objectRef} regressed after the sync of ${gitopsV.rec.id} (a later apply set the bad value again); ${v.reason}`;

  const steps: [LifecycleCommand, Actor][] = [
    [{ kind: "record_verification", verification: { causeRemoved: v.causeRemoved, symptomResolved: v.symptomResolved, recovered: v.recovered, heldForMs: v.heldForMs, reason: v.reason } }, actor],
  ];
  let next = v.next ?? (v.recovered ? "close" : undefined);
  if (!v.recovered && (pendingSync.length || awaitingLive || awaitingSync)) {
    next = "keep_watching";
  } else if (!v.recovered && v.next !== "keep_watching") {
    steps.push([{ kind: "not_recovered", reason: v.reason }, actor]);
  }
  const { events, state } = await dispatchAll(ctx, l, steps);
  const recorded = events.find((e) => e.type === "recovery_verified" || (e.type === "verification_failed" && (e.payload as Record<string, unknown>).causeRemoved !== undefined));
  if (recorded) Object.assign(recorded.payload, { observation, next, liveValue: live, expectedValue: cause?.previousValue ?? null, snapshots: snapshots.length, holdMs, pendingSync: pendingSync.map((p) => p.number), ...(liveFeed ? { measuredRunId, liveRemediationId: latestOrder?.id ?? null } : {}), ...(gitopsV ? { gitopsRemediationId: gitopsV.rec.id, gitopsState: gitopsV.rec.state, syncRevision: gitopsV.rec.sync?.revision ?? null } : {}) });

  // Loop guard: the same failed plan is not tried again; too many failures escalate.
  if (state.status === "PLANNING" && l.plan) {
    const verdict = nextAttempt(attemptHistory(state.events), l.plan.digest);
    if (verdict.decision === "escalate") {
      const r = run(state, { kind: "escalate", reason: verdict.reason }, PLATFORM, l.nowMs);
      if (r.ok) events.push(...r.value);
    }
  }
  const row = await commit(ctx, l, events);
  // The remediation's own verdict follows the incident's measured one (final verdicts only; keep_watching stays synced).
  let gitopsAfter = gitopsV?.rec ?? null;
  if (gitopsV && (gitopsV.rec.state === "synced" || gitopsV.rec.state === "regressed") && (v.recovered || next !== "keep_watching")) {
    const last = snapshots.at(-1);
    const worseThanBefore = !!last && last.errorRate > a.health.edge.measured.errorRate;
    gitopsAfter = await settleGitOpsVerification(ctx, gitopsV.rec, { recovered: v.recovered, symptomResolved: v.symptomResolved, causeRemoved: v.causeRemoved, worseThanBefore }).catch(() => gitopsV.rec);
  }
  return {
    ...summaryOf(row, events),
    ...(gitopsAfter ? { gitopsRemediation: gitopsBrief(gitopsAfter) } : {}),
    verification: { ...v, next, observation, holdMs, liveValue: live, expectedValue: cause?.previousValue ?? null, pendingSync: pendingSync.map((p) => ({ number: p.number, status: p.status })),
      ...(liveFeed ? { measuredRunId, liveRemediation: latestOrder ? { id: latestOrder.id, status: latestOrder.status, revertRevisionId: latestOrder.revertRevisionId } : null } : {}),
    },
  };
}

/**
 * The live feed measured after the change: every snapshot run published after the execution, stitched together
 * without overlap (each run adds only requests newer than the run before it, so a short --window still covers the
 * whole hold), from the execution on, through the SLO exclusions the console applies (classify + resolveRules + sloPolicyFor), in 30 s
 * buckets. null when no snapshot covers the time after the execution yet.
 */
async function measuredSnapshots(ctx: IncidentCtx, l: Loaded, execAt: number): Promise<{ snapshots: IndicatorSnapshot[]; nowMs: number; runId: string } | null> {
  const feed = l.row.scenarioId;
  const after = (await ctx.scenarios.listRuns(200)).filter((r) => r.scenarioId === feed && r.evaluationMs > execAt).sort((x, y) => x.evaluationMs - y.evaluationMs);
  const newest = after.at(-1);
  if (!newest) return null;
  const config = l.analysis.config;
  const policy = sloPolicyFor(config);
  const rows: Awaited<ReturnType<typeof ctx.observations.requests>> = [];
  let covered = execAt - 1;
  for (const run of after) {
    for (const r of await ctx.observations.requests(run.id)) if (r.tsMs > covered && r.tsMs <= run.evaluationMs) rows.push(r);
    covered = Math.max(covered, run.evaluationMs);
  }
  const kept = classify(rows, resolveRules(policy.exclusions), { services: new Map(config.services.map((s) => [s.id, s])) }).kept;
  const BUCKET = 30_000;
  const n = Math.ceil((newest.evaluationMs - execAt) / BUCKET);
  const buckets = Array.from({ length: n }, () => ({ total: 0, bad: 0 }));
  for (const k of kept) {
    const b = buckets[Math.min(n - 1, Math.floor((k.tsMs - execAt) / BUCKET))];
    b.total++;
    if (k.outcome === "error") b.bad++;
  }
  const snapshots: IndicatorSnapshot[] = [];
  buckets.forEach((b, i) => {
    const start = execAt + i * BUCKET;
    const end = Math.min(start + BUCKET, newest.evaluationMs);
    // A trailing sliver of a bucket holds too few requests to say anything; it is left out rather than read as a gap.
    if (i > 0 && end - start < 10_000) return;
    snapshots.push({ atMs: end, errorRate: b.total ? b.bad / b.total : 0, total: b.total });
  });
  return { snapshots, nowMs: newest.evaluationMs, runId: newest.id };
}

// ---------- closure ----------

export async function closeIncident(ctx: IncidentCtx, id: string, body: Body) {
  assertKnownFields(body, FIELDS.closure);
  const actor = parseActor(body);
  const recoveryIn = str(body, "recovery", { max: 2000 });
  let budget: number | undefined;
  if (body?.budget_consumed !== undefined) {
    budget = typeof body.budget_consumed === "number" ? body.budget_consumed : NaN;
    if (!Number.isFinite(budget) || budget < 0) throw unprocessable("INVALID_FIELD", "budget_consumed must be a number ≥ 0", "A fraction of the error budget, e.g. 0.0164", { field: "budget_consumed" });
  }
  const l = await loadIncident(ctx, id);
  requireHuman(actor, "Closing an incident", undefined, { verified: true });
  const b = l.analysis.health.edge.budget;
  const v = l.state.processing.verification;
  const exec = l.state.processing.lastExecution;
  const recovery = recoveryIn ?? (v ? `${exec ? `${exec.actionId} applied (${String(exec.before ?? "?")} → ${String(exec.after ?? "?")}); ` : ""}${v.reason}` : "");
  const r = run(l.state, { kind: "close", recovery, budgetConsumedFraction: budget ?? b.consumedFraction }, actor, l.nowMs);
  if (!r.ok) return lifecycleFail(ctx, l, r.error, actor);
  const resolved = r.value.find((e) => e.type === "incident_resolved");
  if (resolved) Object.assign(resolved.payload, { budget: { ...b, objective: l.analysis.health.edge.policy.objective }, verification: v ?? null });
  return summaryOf(await commit(ctx, l, r.value), r.value);
}

