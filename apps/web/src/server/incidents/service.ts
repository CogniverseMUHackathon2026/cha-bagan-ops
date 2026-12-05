// Incident read side + creation. Commands live in commands.ts; the agent in agent.ts.
// Incident time runs on the scenario's clock: evaluation time + wall time elapsed since the replay, so the
// safety gate sees "8 min ago" for a change committed 8 min before the fixture's evaluation time.

import {
  actionDigest,
  analyseRevert,
  applyCorrections,
  explainExclusionsWithCorrections,
  allowedCommands,
  detect,
  digestOf,
  dispatch,
  fold,
  guardsWithRegressionPrediction,
  makeEvent,
  proposePlan,
  revertResolutionAction,
  runSafetyChain,
  safetyPolicyFrom,
  LADDER_LABEL,
  type Actor,
  type ApprovalGrant,
  type AttributionRef,
  type ConfigRevision,
  type EventContext,
  type FailureMechanism,
  type GateDecision,
  type IncidentEvent,
  type IncidentState,
  type LifecycleCommand,
  type ProposedAction,
  type RemediationPlan,
  type RevertAnalysis,
  type SafetyContext,
} from "@ops/core";
import { isLifecycleEvent, newEventId, type IncidentRow, type StoredEvent } from "@ops/adapters/src/db/incidentStore";
import type { PlatformSettings } from "@ops/adapters/src/db/incidentStore";
import { SimulatedCluster } from "@ops/adapters/src/remediation/simulatedCluster";
import { GitPullRequestStore } from "@ops/adapters/src/remediation/gitPullRequest";
import { analyzeRun, type RunAnalysis } from "./analysis";
import type { IncidentCtx } from "./context";
import { conflict, notFound } from "./errors";
import { gateDecisionAttrs, setSpanAttrs, withStageSpanSync } from "../telemetry";
import { isLiveFeed } from "../scenarios";
import { remediationView } from "../liveRemediations";

export const PLATFORM: Actor = { id: "platform", role: "platform", kind: "system" };
export const ATTRIBUTION_ENGINE: Actor = { id: "attribution-engine", role: "platform", kind: "system" };
export const PLANNER: Actor = { id: "planner", role: "platform", kind: "system" };

export const incidentIdOf = (n: number) => `INC-${String(n).padStart(3, "0")}`;
const pct = (x: number, d = 2) => `${(x * 100).toFixed(d)}%`;

export function incidentNow(row: Pick<IncidentRow, "clockAnchorMs" | "wallAnchorMs">): number {
  return row.clockAnchorMs + Math.max(0, Date.now() - row.wallAnchorMs);
}

export function eventCtx(nowMs: number): EventContext {
  return { newId: newEventId, nowMs };
}

// ---------- loading ----------

export interface Loaded {
  row: IncidentRow;
  events: StoredEvent[];
  state: IncidentState;
  analysis: RunAnalysis;
  plans: RemediationPlan[];
  plan: RemediationPlan | null;
  settings: PlatformSettings;
  nowMs: number;
  /** What the simulated cluster holds now for the attributed field (null: not seeded yet / no cause). */
  liveCauseValue?: string | null;
}

/**
 * The live value of the attributed field, keyed by the loaded state, so buildPlan (synchronous, called with
 * `l.state`) plans against the world as it is rather than the revision history: after a revert landed the cluster
 * holds the previous value and the same revert must not be proposed again with a stale `from`.
 */
const liveCauseOf = new WeakMap<IncidentState, string | null>();

async function readLiveCause(ctx: IncidentCtx, runId: string, state: IncidentState): Promise<string | null> {
  const cause = state.processing.attribution?.cause;
  if (!cause) return null;
  // No seed here: an unseeded run has had nothing applied, so the revision's own current value is the live one.
  return new SimulatedCluster(ctx.sql, runId).get(`${cause.objectKind}/${cause.objectName}`, cause.field);
}

export async function loadIncident(ctx: IncidentCtx, id: string): Promise<Loaded> {
  const loaded = await ctx.incidents.load(id);
  if (!loaded) {
    throw notFound("INCIDENT_NOT_FOUND", `Incident "${id}" was not found`, "List incidents with GET /api/incidents; ids are never guessed or substituted");
  }
  const run = await ctx.scenarios.getRun(loaded.row.runId);
  if (!run) throw notFound("RUN_NOT_FOUND", `Run "${loaded.row.runId}" of ${id} was not found`, "The incident's telemetry is missing");
  const [analysis, plans, settings, liveCauseValue] = await Promise.all([
    analyzeRun(ctx, run),
    ctx.incidents.plans(id),
    ctx.settings.get(),
    readLiveCause(ctx, loaded.row.runId, loaded.state),
  ]);
  liveCauseOf.set(loaded.state, liveCauseValue);
  const planId = loaded.state.processing.planId;
  const plan = planId ? (plans.find((p) => p.id === planId) ?? null) : null;
  return { ...loaded, analysis, plans, plan, settings, nowMs: incidentNow(loaded.row), liveCauseValue };
}

/** Dispatch a command on a state; returns the events or the lifecycle error. */
export function run(state: IncidentState, cmd: LifecycleCommand, actor: Actor, nowMs: number) {
  return dispatch(state, cmd, actor, eventCtx(nowMs));
}

/** Dispatch several commands in sequence, folding between them. Throws on the first failure. */
export function chain(
  state: IncidentState,
  steps: [LifecycleCommand, Actor][],
  nowMs: number,
): { events: IncidentEvent[]; state: IncidentState } {
  const events: IncidentEvent[] = [];
  let s = state;
  for (const [cmd, actor] of steps) {
    const r = dispatch(s, cmd, actor, eventCtx(nowMs));
    if (!r.ok) throw r.error;
    events.push(...r.value);
    s = fold(s.id, [...s.events, ...r.value]);
  }
  return { events, state: s };
}

// ---------- plan + gate ----------

export function revisionFor(a: RunAnalysis, cause: AttributionRef | undefined | null): ConfigRevision | null {
  if (!cause) return null;
  return (
    (cause.revisionId ? a.revisions.find((r) => r.id === cause.revisionId) : undefined) ??
    a.revisions.find((r) => r.commitSha === cause.changeEvent && r.objectKind === cause.objectKind && r.objectName === cause.objectName && r.field === cause.field) ??
    null
  );
}

export function buildPlan(
  a: RunAnalysis,
  state: IncidentState,
  incidentNumber: number,
  seq: number,
  mechanism: FailureMechanism = a.mechanism,
  /** The live value of the attributed field; defaults to what loadIncident read for this state. */
  liveValue: string | null | undefined = liveCauseOf.get(state),
): RemediationPlan {
  const cause = state.processing.attribution?.cause ?? null;
  let k = 0;
  const plan = proposePlan({
    incidentId: state.id,
    planId: `PLAN-${String(incidentNumber).padStart(3, "0")}-${seq}`,
    mechanism,
    failingService: a.failingService,
    constrainedService: a.constrainedService,
    attribution: cause,
    revision: revisionFor(a, cause),
    liveValue: liveValue ?? null,
    pod: a.attribution.mechanism?.pod ?? undefined,
    canaryRollout: cause?.objectKind === "Rollout" ? cause.objectName : undefined,
    newActionId: () => `ACT-${seq}-${++k}`,
  });
  return withForwardFix(plan, a, state);
}

// ---------- R11: revert conflicts ----------

/** Revision ids the attribution ties to the cause in the same commit: a fix restores them together. */
function relatedCauseIds(a: RunAnalysis, cause: ConfigRevision): string[] {
  return a.attribution.relatedChanges
    .map((c) => (c.changeEvent.kind === "revision" ? c.changeEvent.revisionId : ""))
    .filter((id) => !!id && id !== cause.id && a.revisions.some((r) => r.id === id && r.commitSha === cause.commitSha));
}

/** What reverting the action's commit does to the file's later history (null: not a Git revert / forward-fix). */
export function revertAnalysisFor(a: RunAnalysis, action: ProposedAction): RevertAnalysis | null {
  if (action.channel !== "git_pr" || !action.revertsRevisionId) return null;
  const cause = a.revisions.find((r) => r.id === action.revertsRevisionId);
  if (!cause || (cause.source !== "git" && cause.source !== "gitops")) return null;
  return analyseRevert({ cause, relatedCauseIds: relatedCauseIds(a, cause), revisions: a.revisions });
}

/** A field-level forward-fix action (revertResolutionAction), as opposed to a plain commit revert. */
export const isForwardFix = (action: ProposedAction) => action.args.forward_fix_of !== undefined;

/** The latest recorded conflict of `git revert <commit>` (an action_refused with code REVERT_CONFLICT). */
export function recordedRevertConflict(events: IncidentEvent[], commit: string): IncidentEvent | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const p = events[i].payload as Record<string, unknown>;
    if (events[i].type === "action_refused" && p.code === "REVERT_CONFLICT" && (p.revertConflict as { causeCommit?: string } | undefined)?.causeCommit === commit) return events[i];
  }
  return null;
}

/**
 * Plans against the world as it is: once `git revert <cause>` was found to conflict (recorded on the incident), the
 * plain revert is not proposed again; the field-level forward-fix (revertResolutionAction) takes its place, in the
 * same slot and under the same id, and needs its own approval like every R11 Git change.
 */
function withForwardFix(plan: RemediationPlan, a: RunAnalysis, state: IncidentState): RemediationPlan {
  let note: string | null = null;
  const actions = plan.actions.map((x) => {
    if (x.channel !== "git_pr" || isForwardFix(x) || typeof x.args.revert_of !== "string") return x;
    const recorded = recordedRevertConflict(state.events, x.args.revert_of);
    const an = recorded ? revertAnalysisFor(a, x) : null;
    if (!recorded || !an || an.strategy !== "field_forward_fix" || an.patch.changes.length === 0) return x;
    const ff = revertResolutionAction(an, () => x.id, a.constrainedService);
    note = `git revert ${an.causeCommit} conflicts (recorded ${recorded.id}: ${an.conflicts.map((c) => `${c.laterCommitSha} changed ${c.laterField}`).join("; ")}); ${x.id} is now a field-level forward-fix on ${an.patch.baseCommit} instead of the revert.`;
    return ff;
  });
  if (!note) return plan;
  const n = plan.actions.length;
  return {
    ...plan,
    actions,
    digest: digestOf(actions.map(actionDigest)),
    notes: [...plan.notes.slice(0, -n), note, ...actions.map((x, i) => `${i + 1}. ${LADDER_LABEL[x.level]}: ${x.title}`)],
  };
}

/** Apply human edits to a plan's action arguments (stored as corrections by the caller). */
export function editPlan(plan: RemediationPlan, edits: { actionId: string; args: Record<string, string | number | boolean> }[]): RemediationPlan {
  const actions = plan.actions.map((x) => {
    const e = edits.find((ed) => ed.actionId === x.id);
    return e ? { ...x, args: { ...x.args, ...e.args } } : x;
  });
  return { ...plan, actions, digest: digestOf(actions.map(actionDigest)) };
}

/** The revision an action would touch: the one it reverts, or the latest change to the same object. */
export function targetRevisionFor(a: RunAnalysis, action: ProposedAction): ConfigRevision | undefined {
  if (action.revertsRevisionId) return a.revisions.find((r) => r.id === action.revertsRevisionId);
  if (!action.target) return undefined;
  return a.revisions
    .filter((r) => r.objectKind === action.target!.kind && r.objectName === action.target!.name)
    .sort((x, y) => y.committedAtMs - x.committedAtMs)[0];
}

export function approverRoleFor(a: RunAnalysis, action: ProposedAction): string {
  const policy = safetyPolicyFrom(a.config);
  const kind = targetRevisionFor(a, action)?.objectKind ?? action.target?.kind ?? "";
  return policy.approverRoleByObjectKind[kind] ?? policy.defaultApproverRole;
}

/** The operator corrections reused when the platform made its latest claim (cause_attributed / cause_declined). */
export function correctionsAppliedOf(events: IncidentEvent[]): unknown[] {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type !== "cause_attributed" && e.type !== "cause_declined") continue;
    const applied = (e.payload as Record<string, unknown>).correctionsApplied;
    if (Array.isArray(applied)) return applied;
  }
  return [];
}

/** The latest human decision on an action, as the grant the approval guard checks (bound to the args digest). */
export function approvalGrantFor(events: IncidentEvent[], actionId: string): ApprovalGrant | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    const p = e.payload as Record<string, unknown>;
    if (e.type !== "approval_decided" || p.subject !== "action" || p.actionId !== actionId) continue;
    if (p.decision !== "approved") return null;
    return {
      actionId,
      argsDigest: String(p.argsDigest ?? ""),
      approvedBy: e.actor.id,
      role: e.actor.role,
      approverKind: e.actor.kind,
      atMs: e.ts,
    };
  }
  return null;
}

export function gateFor(
  l: Pick<Loaded, "analysis" | "settings" | "nowMs" | "events" | "state">,
  action: ProposedAction,
  /** withApproval=false: ignore any grant on record; approval: evaluate this candidate grant instead of the recorded one. */
  opts: { withApproval?: boolean; approval?: ApprovalGrant | null } = {},
): GateDecision {
  const a = l.analysis;
  const pending = l.state.processing.pendingApproval;
  const attrs = { "ops.incident.id": l.state.id, "ops.action.id": action.id, "ops.action.level": action.level, "ops.action.channel": action.channel, "ops.autonomy": l.settings.autonomy, "ops.kill_switch": l.settings.killSwitch };
  return withStageSpanSync("gate", attrs, (span) => {
    const d = runSafetyChain(
      {
        action,
        argsDigest: actionDigest(action),
        targetRevision: targetRevisionFor(a, action),
        changeRecords: a.facts.changeRecords.map((c) => ({ id: c.id, type: c.type, status: c.status, openedBy: c.openedBy })),
        gitops: gitopsForGate(a),
        autonomy: l.settings.autonomy,
        killSwitch: l.settings.killSwitch,
        approval: opts.approval !== undefined ? opts.approval : opts.withApproval === false ? null : approvalGrantFor(l.events, action.id),
        approvalRequestedAtMs: pending && pending.actionId === action.id ? pending.requestedAtMs : undefined,
        nowMs: l.nowMs,
        policy: safetyPolicyFrom(a.config),
      },
      INCIDENT_GUARDS,
    );
    setSpanAttrs(span, gateDecisionAttrs(d));
    return d;
  });
}

/**
 * The incident gate: the default chain plus the R11 silent-regression guard (right after sync_window). A live patch
 * to a GitOps-managed object while Git still declares the bad value is held, with the predicted regression (controller,
 * risk, when) in the guard's reason and facts. No existing guard changes.
 */
export const INCIDENT_GUARDS = guardsWithRegressionPrediction();

/**
 * GitOps ownership for the gate, with the controller facts the silent-regression guard reads (controller family, last
 * reconcile, when a closed sync window opens). RunAnalysis.gitops carries only the base ownership.
 */
function gitopsForGate(a: RunAnalysis): SafetyContext["gitops"] {
  if (!a.gitops) return null;
  const f = a.facts.gitops;
  const syncWindow = a.gitops.syncWindow ? { ...a.gitops.syncWindow, opensAtMs: f?.syncWindowOpensAtMs } : a.gitops.syncWindow;
  const withExtras = { ...a.gitops, syncWindow, kind: f?.kind, lastReconcileAtMs: f?.lastReconcileAtMs };
  return withExtras;
}

/** The action a human would most likely approve next: first non-escalation step the gate does not refuse. */
export function recommendedAction(l: Pick<Loaded, "plan" | "analysis" | "settings" | "nowMs" | "events" | "state">): ProposedAction | null {
  if (!l.plan) return null;
  return (
    l.plan.actions.find((x) => x.level !== "escalate" && gateFor(l, x).outcome !== "refused") ??
    l.plan.actions.find((x) => x.level === "escalate") ??
    null
  );
}

// ---------- Part II findings (core pipeline/advanced.ts) ----------

/** M / R12: a fix already applied in the window, judged as "cause removed" and "symptom resolved" separately. */
function postRemediationNote(a: RunAnalysis): string {
  const p = a.postRemediation;
  if (!p) return "";
  const r = p.remediation;
  return `${p.verdict.reason} — after ${r.revisionId} (${r.object} ${r.field} ${r.from} → ${r.to}, reverting ${r.revertsRevisionId}). ${p.verdict.explanation.slice(2).join(" ")}`.trim();
}

/** N: the latency SLI fires while availability does not. */
function grayFailureNote(a: RunAnalysis): string {
  const l = a.latency;
  if (!l?.latencyFires) return "";
  return `${l.classification === "gray_failure" ? "Gray failure: " : ""}${l.explanation.join(" ")}`;
}

/** The compact Part II record stored on the claim event (sizes stay small: no per-request rows). */
function partTwoPayload(a: RunAnalysis) {
  const p = a.postRemediation;
  return {
    sourcesSearched: a.attribution.sourcesSearched,
    changeSearch: a.changeSearch,
    correlation: a.correlation ?? null,
    postRemediation: p
      ? {
          remediation: p.remediation,
          causeRemoved: p.verdict.causeRemoved,
          symptomResolved: p.verdict.symptomResolved,
          recovered: p.verdict.recovered,
          metastable: p.verdict.metastable,
          reason: p.verdict.reason,
          next: p.verdict.next ?? null,
          explanation: p.verdict.explanation,
          heldStep: p.verdict.heldStep,
          rerunExecutedPlan: p.verdict.rerunExecutedPlan,
          causeRemoval: p.causeRemoval,
        }
      : null,
  };
}

// ---------- creation ----------

export interface EnsureResult {
  incident: IncidentRow | null;
  created: boolean;
  decision: string;
  reason: string;
}

const g = globalThis as unknown as { __opsEnsuring?: Map<string, Promise<EnsureResult>> };

/** Idempotent: one incident per run, created only when the run burns budget or attribution finds a failure. */
export function ensureIncidentForRun(ctx: IncidentCtx, runId: string): Promise<EnsureResult> {
  g.__opsEnsuring ??= new Map();
  let p = g.__opsEnsuring.get(runId);
  if (!p) {
    p = createFor(ctx, runId).finally(() => g.__opsEnsuring?.delete(runId));
    g.__opsEnsuring.set(runId, p);
  }
  return p;
}

async function createFor(ctx: IncidentCtx, runId: string): Promise<EnsureResult> {
  const existing = await ctx.incidents.getByRun(runId);
  if (existing) return { incident: existing, created: false, decision: "incident", reason: "already open for this run" };
  const run = await ctx.scenarios.getRun(runId);
  if (!run) throw notFound("RUN_NOT_FOUND", `Run "${runId}" was not found`, "List runs with GET /api/scenarios");
  const a = await analyzeRun(ctx, run);
  // R14: reuse operator corrections recorded on earlier incidents with the same mechanism. `a` is cached by
  // analyzeRun and never mutated: the corrected attribution is a new value used only for this incident's claim.
  const { attribution: corrected, applied: correctionsApplied } = applyCorrections(a.attribution, await ctx.corrections.list({ mode: a.attribution.mechanism?.mode }));

  const decision = a.health.edge.decision;
  // A gray failure (latency SLI fires, nothing fails) is a measured user-visible degradation too (Part II N).
  const failure = a.attribution.kind !== "none" || !!a.latency?.latencyFires;
  if (decision === "none" && !failure) {
    const reason = `No incident: SLO decision "none" and no failure found (${a.attribution.summary})`;
    await ctx.incidents.recordTriage(runId, "no_incident", reason);
    return { incident: null, created: false, decision: "no_incident", reason };
  }

  // A live feed (demo-mesh) posts a fresh snapshot run every 30 s. While its incident is still open, a failing
  // snapshot with the same cause belongs to that incident (alert grouping) instead of opening a new one per
  // snapshot. A different cause (another object broke) opens its own incident. Once a human closes it (RESOLVED),
  // the next failing snapshot opens a new incident.
  if (isLiveFeed(run.scenarioId)) {
    // One change, one incident: the same object broken by a new change (a new revision) opens its own incident.
    // The stored claim (AttributionRef) carries revisionId; a fresh AttributedCause carries it in changeEvent.
    const causeKey = (c: { objectKind?: string; objectName?: string; revisionId?: string; changeEvent?: unknown } | null | undefined) => {
      if (!c?.objectKind) return "unattributed";
      const ev = c.changeEvent as { revisionId?: string } | string | undefined;
      const rev = c.revisionId ?? (ev && typeof ev === "object" ? ev.revisionId : undefined);
      return `${c.objectKind}/${c.objectName}@${rev ?? "?"}`;
    };
    const key = causeKey(corrected.cause);
    // Grouping window: an open incident last touched over an hour ago no longer absorbs new failures.
    const since = run.evaluationMs - 60 * 60_000;
    const open = (await ctx.incidents.list({ scenarioId: run.scenarioId, limit: 20 })).find(
      (i) => i.status !== "RESOLVED" && i.updatedAtMs >= since && causeKey(i.state.processing?.attribution?.cause) === key,
    );
    if (open) {
      const reason = `live feed ${run.scenarioId}: incident ${open.id} (cause ${key}) is still open; this snapshot is grouped into it`;
      await ctx.incidents.recordTriage(runId, "grouped", reason, open.id);
      return { incident: open, created: false, decision: "incident", reason };
    }
  }

  const number = await ctx.incidents.nextNumber();
  const id = incidentIdOf(number);
  const nowMs = run.evaluationMs;
  const ectx = eventCtx(nowMs);
  const summary =
    `${a.failingService}: ${pct(a.blast.userVisible.errorRate, 2)} user-visible errors ` +
    `(${a.blast.userVisible.bad.toLocaleString("en-US")} of ${a.blast.userVisible.total.toLocaleString("en-US")}), SLO decision ${decision}` +
    (a.blast.subset ? `; subset: ${a.blast.subset.kind} ${a.blast.subset.name}` : "");

  const events: IncidentEvent[] = [
    ...detect(id, PLATFORM, ectx, {
      summary,
      severity: a.severity.severity,
      severityReason: a.severity.reason,
    }),
    makeEvent(ectx, id, "indicator_computed", PLATFORM, { runId, scenarioId: run.scenarioId, ...a.indicator, latency: a.latency ?? null }),
  ];
  let state = fold(id, events);
  const step = (cmd: LifecycleCommand, actor: Actor) => {
    const r = dispatch(state, cmd, actor, ectx);
    if (!r.ok) return r.error;
    events.push(...r.value);
    state = fold(id, events);
    return r.value;
  };

  step({ kind: "start_attribution" }, ATTRIBUTION_ENGINE);
  const att = corrected;
  const cause = att.cause;
  if ((att.kind === "attributed" || att.kind === "external") && cause) {
    const ref: AttributionRef = {
      objectKind: cause.objectKind,
      objectName: cause.objectName,
      field: cause.field,
      previousValue: cause.previousValue,
      currentValue: cause.currentValue,
      changeEvent: cause.changeEvent.kind === "revision" ? cause.changeEvent.commitSha : cause.changeEvent.description,
      revisionId: cause.changeEvent.kind === "revision" ? cause.changeEvent.revisionId : undefined,
    };
    const evidence = [...att.evidence.metrics, ...att.evidence.logs, ...att.evidence.spans].map((e) => e.id);
    const ruledOut = att.ruledOut.map((r) => `${r.alternative}: ${r.reason}`);
    const out = step({ kind: "attribute", cause: ref, evidence, ruledOut }, ATTRIBUTION_ENGINE);
    if (Array.isArray(out)) {
      const ev = out.find((e) => e.type === "cause_attributed");
      if (ev) {
        Object.assign(ev.payload, {
          summary: att.summary,
          mechanism: att.mechanism,
          intent: att.intent,
          relatedChanges: att.relatedChanges,
          unknowns: att.unknowns,
          kind: att.kind,
          correctionsApplied,
        });
      }
    } else {
      step({ kind: "decline", reason: out.message, missing: att.missingEvidence }, ATTRIBUTION_ENGINE);
    }
  } else {
    const base =
      att.kind === "external" && att.externalUpstream
        ? `Cause outside the mesh: ${att.externalUpstream} fails at both reporters; its owner must act (${att.summary})`
        : att.summary || "The evidence does not support a specific cause";
    const reason = [postRemediationNote(a), grayFailureNote(a), base].filter(Boolean).join(" ");
    step({ kind: "decline", reason, missing: att.missingEvidence.length ? att.missingEvidence : ["a change that explains the mechanism"] }, ATTRIBUTION_ENGINE);
  }
  // A correction may also have led the engine to decline (a rejected cause with no other fit): say so there too.
  const declinedEv = events.find((e) => e.type === "cause_declined");
  if (declinedEv && correctionsApplied.length) Object.assign(declinedEv.payload, { correctionsApplied });
  // Part II findings travel with the platform's claim (cause_attributed / cause_declined), so the stored history
  // carries what the core computed: every change source searched (K), the verification of a fix already applied (M)
  // and the alert-storm correlation (O). The latency SLI (N) is on indicator_computed.
  const claimEv = [...events].reverse().find((e) => e.type === "cause_attributed" || e.type === "cause_declined");
  if (claimEv) Object.assign(claimEv.payload, partTwoPayload(a));

  let plan: RemediationPlan | undefined;
  if (state.status === "ATTRIBUTED") {
    plan = buildPlan(a, state, number, 1);
    const out = step({ kind: "plan", planId: plan.id, summary: plan.notes.slice(-plan.actions.length).join(" · ") }, PLANNER);
    if (Array.isArray(out)) {
      const ev = out.find((e) => e.type === "plan_proposed");
      if (ev) Object.assign(ev.payload, { digest: plan.digest, actions: plan.actions.map((x) => ({ id: x.id, level: x.level, title: x.title, channel: x.channel })) });
    }
  }

  const { row, created } = await ctx.incidents.create(
    { id, number, runId, scenarioId: run.scenarioId, service: a.failingService, summary, clockAnchorMs: run.evaluationMs, wallAnchorMs: run.startedAtMs },
    events,
    plan ? { plan: { plan, actor: PLANNER.id } } : {},
  );
  return { incident: row, created, decision: "incident", reason: summary };
}

/** Triage the newest untriaged run of each scenario (lazy hook for the list route; older replays are superseded). */
export async function triageRecentRuns(ctx: IncidentCtx, limit = 6): Promise<string[]> {
  const ids = await ctx.incidents.latestUntriagedPerScenario(limit);
  const created: string[] = [];
  for (const runId of ids) {
    const r = await ensureIncidentForRun(ctx, runId);
    if (r.created && r.incident) created.push(r.incident.id);
  }
  return created;
}

// ---------- views ----------

export function listItem(r: IncidentRow) {
  return {
    id: r.id,
    number: r.number,
    runId: r.runId,
    scenarioId: r.scenarioId,
    service: r.service,
    summary: r.summary,
    status: r.status,
    severity: r.severity,
    severityReason: r.severityReason,
    version: r.version,
    attributedCause: r.state.processing?.attribution?.cause ?? null,
    attributionConfirmedBy: r.state.decisions?.attributionConfirmedBy ?? null,
    pendingApproval: r.state.processing?.pendingApproval ?? null,
    createdAt: new Date(r.createdAtMs).toISOString(),
    updatedAt: new Date(r.updatedAtMs).toISOString(),
  };
}

export function gateView(l: Loaded, action: ProposedAction) {
  const decision = gateFor(l, action);
  return {
    actionId: action.id,
    argsDigest: actionDigest(action),
    approverRole: decision.approverRole ?? approverRoleFor(l.analysis, action),
    approval: approvalGrantFor(l.events, action.id),
    decision,
    /** Handing to a human changes no system: POST /actions runs it without the gate (Section 9 ESCALATED). */
    exemptFromGate: action.level === "escalate",
  };
}

export async function incidentDetail(ctx: IncidentCtx, l: Loaded) {
  const { row, state, analysis: a, plan } = l;
  const cluster = new SimulatedCluster(ctx.sql, row.runId);
  await cluster.seed(a.revisions);
  const [executions, objects, changes, prs, notifications, liveRemediations] = await Promise.all([
    ctx.idempotency.forIncident(row.id),
    cluster.objects(),
    cluster.changes(),
    new GitPullRequestStore(ctx.sql).forIncident(row.id),
    ctx.outbox.notifications(row.id, 30),
    isLiveFeed(row.scenarioId) ? ctx.liveRemediations.list({ incidentId: row.id, limit: 500 }) : Promise.resolve([]),
  ]);
  const evidenceIds = new Set(state.processing.attribution?.evidence ?? [...a.attribution.evidence.metrics, ...a.attribution.evidence.logs, ...a.attribution.evidence.spans].map((e) => e.id));
  const rec = recommendedAction(l);
  const explained = explainExclusionsWithCorrections(a.health.edge.exclusions, await ctx.corrections.list({ kind: "exclusion_explained" }));
  const { events: _e, ...stateNoEvents } = state;
  return {
    incident: {
      ...listItem(row),
      allowedCommands: allowedCommands(state.status),
      clock: { nowMs: l.nowMs, now: new Date(l.nowMs).toISOString(), note: "incident time = scenario evaluation time + wall time since the replay" },
    },
    indicator: {
      ...a.indicator,
      measured: a.health.edge.measured,
      raw: a.health.edge.raw,
      exclusions: explained.exclusions,
      exclusionNotesApplied: explained.applied,
      tiers: a.health.edge.tiers,
      budget: a.health.edge.budget,
      /** Part II N: the latency SLI beside availability, affected routes and slow pods; null when no latency SLO. */
      latency: a.latency ?? null,
    },
    attribution: {
      processing: state.processing.attribution ?? null,
      declined: state.processing.declined ?? null,
      confirmedBy: state.decisions.attributionConfirmedBy ?? null,
      /** R14: operator corrections from earlier incidents that shaped this claim (from the cause_attributed / cause_declined event). */
      correctionsApplied: correctionsAppliedOf(l.events),
      reviewRequests: state.decisions.reviewRequests,
      corrections: state.decisions.corrections,
      analysis: {
        kind: a.attribution.kind,
        summary: a.attribution.summary,
        mechanism: a.attribution.mechanism,
        candidates: a.attribution.candidates,
        relatedChanges: a.attribution.relatedChanges,
        intent: a.attribution.intent,
        ruledOut: a.attribution.ruledOut,
        unknowns: a.attribution.unknowns,
        missingEvidence: a.attribution.missingEvidence,
        /** Part II K / R10: every change source searched and what it returned (empty Git repositories included). */
        sourcesSearched: a.attribution.sourcesSearched,
        /** The change-source adapters' own report: reachability and duplicates across sources. */
        changeSearch: a.changeSearch,
        discriminators: a.attribution.discriminators,
        mechanismNotes: a.attribution.mechanismNotes,
        externalUpstream: a.attribution.externalUpstream,
        externalDependency: a.attribution.externalDependency,
        meshExonerated: a.attribution.meshExonerated,
        leads: a.attribution.leads,
      },
    },
    evidence: {
      refs: a.attribution.evidence,
      metrics: a.metrics.filter((m) => evidenceIds.has(m.id)),
      logs: a.logs.filter((x) => evidenceIds.has(x.id)),
      spans: a.spans.filter((x) => evidenceIds.has(x.id)),
      revisions: a.revisions,
    },
    blastRadius: a.blast,
    severity: { current: row.severity, reason: row.severityReason, assessed: a.severity },
    plan: plan
      ? {
          ...plan,
          recommendedActionId: rec?.id ?? null,
          gates: plan.actions.map((x) => gateView(l, x)),
          autonomy: l.settings.autonomy,
          effectiveAutonomy: l.settings.effectiveAutonomy,
        }
      : null,
    planHistory: l.plans.map((p) => ({ id: p.id, digest: p.digest, actions: p.actions.length })),
    pendingApproval: state.processing.pendingApproval ?? null,
    decisions: state.decisions,
    verification: state.processing.verification ?? null,
    /** Part II M / R12: a fix applied inside the window, cause removed vs symptom resolved, and the held next step with its gate. */
    postRemediation: a.postRemediation
      ? {
          ...partTwoPayload(a).postRemediation,
          beforeFix: a.postRemediation.beforeFix,
          afterFix: a.postRemediation.afterFix,
          heldStepGate: a.postRemediation.verdict.heldStep ? gateView(l, a.postRemediation.verdict.heldStep) : null,
        }
      : null,
    /** Part II O: the run's alerts grouped into incidents through the dependency graph, with the upstream cause attached. */
    correlation: a.correlation ?? null,
    processing: stateNoEvents.processing,
    closures: state.closures,
    reopenings: state.reopenings,
    escalations: state.escalations,
    remediation: { executions, cluster: objects, clusterChanges: changes, pullRequests: prs },
    /** Orders a live feed applies to its real system (demo-mesh), with what it reported back. Empty for replays. */
    liveRemediations: liveRemediations.map(remediationView),
    settings: l.settings,
    notifications,
    history: l.events.map((e) => ({
      version: e.version,
      id: e.id,
      type: e.type,
      actor: e.actor,
      ts: new Date(e.ts).toISOString(),
      tsMs: e.ts,
      recordedAt: new Date(e.recordedAtMs).toISOString(),
      lifecycle: isLifecycleEvent(e.type),
      payload: e.payload,
    })),
  };
}

export function assertStatus(state: IncidentState, allowed: string[], what: string) {
  if (!allowed.includes(state.status)) {
    throw conflict(
      "INVALID_TRANSITION",
      `Cannot ${what} while the incident is ${state.status}`,
      `Current status is ${state.status}; allowed now: ${allowedCommands(state.status).join(", ") || "none"}. The incident was left unchanged.`,
      { currentStatus: state.status, allowedCommands: allowedCommands(state.status) },
    );
  }
}
