// GitOps remediation PRs on the platform side (design §6, §7): creating one from an approved git_pr action, the human
// merge decision (bound to head SHA + diff digest), cancel, the read views, and the hand-off to measured verification.
// The PR state machine is the core's (decideGitOpsStep); the driver (adapters/gitops/driver.ts) executes its effects.

import { hostname } from "node:os";
import {
  applyMergeDecision,
  cancelRemediation,
  diffDigestOf,
  isTerminal,
  newRemediationRecord,
  patchMeshObject,
  remediationBranchName,
  type ConfigRevision,
  type FieldChange,
  type GitOpsApproval,
  type GitOpsDecision,
  type GitOpsEffect,
  type GitOpsRemediationRecord,
  type GitProvider,
  type ProposedAction,
  type RemediationPlan,
} from "@ops/core";
import type { GitOpsConnection } from "@ops/adapters/src/db/gitopsStore";
import { driveRemediation, type GitOpsDriverDeps } from "@ops/adapters/src/gitops/driver";
import { recordSelfHealRevert } from "../telemetry";
import { assertKnownFields, intParam } from "../http";
import type { IncidentCtx } from "../incidents/context";
import { parseActor, requireHuman } from "../incidents/actors";
import { HttpError, conflict, notFound, unprocessable } from "../incidents/errors";
import { approverRoleFor, gateFor, isForwardFix, loadIncident, targetRevisionFor, type Loaded } from "../incidents/service";
import { gitopsEnv } from "./connections";
import { controllerStale } from "./controllers";
import { createDriverDeps } from "./hooks";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** The web instance's driver identity (inline steps after execute / approval); the worker uses its own id. */
export const WEB_DRIVER_ID = `web-${hostname()}-${process.pid}`;

export function driverDeps(ctx: IncidentCtx): GitOpsDriverDeps {
  return createDriverDeps({
    sql: ctx.sql,
    env: gitopsEnv(),
    onSelfHealRevert: recordSelfHealRevert,
    log: (r) => (r.level === "error" ? console.error : console.log)(JSON.stringify({ service: "cha-bagan-web", ...r })),
  });
}

/** One driver step right now (open the PR, merge after an approval); the worker carries on every 5 s regardless. */
export async function driveInline(ctx: IncidentCtx, rec: GitOpsRemediationRecord, observation?: Parameters<typeof driveRemediation>[3]): Promise<GitOpsRemediationRecord> {
  try {
    return await driveRemediation(rec, driverDeps(ctx), WEB_DRIVER_ID, observation ?? {});
  } catch (e) {
    console.error("[gitops] inline drive failed; the worker retries", rec.id, e);
    return (await ctx.gitops.getRemediation(rec.id)) ?? rec;
  }
}

// ---------------------------------------------------------------- creating a remediation from an action

/** The field changes an approved git_pr action makes: args.field/from/to (comma-joined for a forward-fix), in order. */
export function changesOf(action: ProposedAction): FieldChange[] {
  const forward = isForwardFix(action) && typeof action.args.field === "string";
  const fields = forward ? String(action.args.field).split(",") : [action.target?.field ?? String(action.args.field ?? "")];
  const split = (v: unknown) => (v === undefined ? [] : fields.length > 1 ? String(v).split(",") : [String(v)]);
  const froms = split(action.args.from);
  const tos = split(action.args.to);
  return fields.map((field, i) => ({ field: field.trim(), from: (froms[i] ?? "").trim(), to: (tos[i] ?? "").trim() })).filter((c) => c.field);
}

export interface GitOpsPrep {
  provider: GitProvider;
  baseSha: string;
  path: string;
  changes: FieldChange[];
}

/**
 * The precondition on the gitops route: the target file at the head of the target branch still declares what the plan
 * expects (every change's `from`). Git, not the simulated cluster, is the source of truth here.
 */
export async function prepareGitOps(
  ctx: IncidentCtx,
  conn: GitOpsConnection,
  action: ProposedAction,
  revisions: readonly ConfigRevision[] = [],
): Promise<{ ok: true; prep: GitOpsPrep } | { ok: false; error: string }> {
  const path = action.target?.path;
  if (!path) return { ok: false, error: `${action.id} names no repository path` };
  let changes = changesOf(action);
  if (!changes.length || changes.some((c) => !c.to)) return { ok: false, error: `${action.id} has no complete field change (args.field / args.to)` };
  const provider = await driverDeps(ctx).providerFor(conn);
  const baseSha = await provider.headOf(conn.targetBranch);
  const file = await provider.readFile(baseSha, path);
  if (!file) return { ok: false, error: `${path} does not exist on ${conn.targetBranch} at ${baseSha.slice(0, 10)} in ${conn.repositoryId}; Git changed since the plan` };
  // A commit revert undoes the whole causing commit in this file, not only the attributed field: every other field the
  // same commit changed here comes back too, as long as Git still holds that commit's value for it (a field a later
  // commit changed is left alone, the R11 field-level rule).
  if (!isForwardFix(action)) changes = [...changes, ...siblingRevertChanges(file.content, path, action, changes, revisions)];
  const patched = patchMeshObject(file.content, changes, { requireFrom: changes.every((c) => c.from !== "") });
  if (!patched.ok) {
    const why = patched.code === "FIELD_MISMATCH" ? `${patched.field} is ${patched.actual} in Git, expected ${changes.find((c) => c.field === patched.field)?.from ?? "?"}` : patched.message;
    return { ok: false, error: `Git changed since the plan: ${path} at ${conn.targetBranch} ${baseSha.slice(0, 10)}: ${why}` };
  }
  return { ok: true, prep: { provider, baseSha, path, changes } };
}

/** The other fields the causing commit changed in the same file, still at that commit's value at the Git head. */
function siblingRevertChanges(content: string, path: string, action: ProposedAction, have: FieldChange[], revisions: readonly ConfigRevision[]): FieldChange[] {
  const t = action.target;
  if (!t) return [];
  const cause =
    (action.revertsRevisionId ? revisions.find((r) => r.id === action.revertsRevisionId) : undefined) ??
    revisions
      .filter((r) => r.objectKind === t.kind && r.objectName === t.name && r.field === t.field)
      .sort((x, y) => y.committedAtMs - x.committedAtMs)[0];
  if (!cause?.commitSha) return [];
  const seen = new Set(have.map((c) => c.field));
  const out: FieldChange[] = [];
  for (const r of revisions) {
    if (r.commitSha !== cause.commitSha || r.path !== path || r.objectKind !== t.kind || r.objectName !== t.name || seen.has(r.field)) continue;
    const change = { field: r.field, from: r.currentValue, to: r.previousValue };
    // Only when Git still holds this commit's value for the field.
    if (!patchMeshObject(content, [change], { requireFrom: true }).ok) continue;
    seen.add(r.field);
    out.push(change);
  }
  return out;
}

const mdEscape = (s: string) => s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, (c) => `\\${c}`);

/** Inserts the remediation record (state opening; the PR is opened by the next driver step). Idempotent by key. */
export async function createRemediation(
  ctx: IncidentCtx,
  i: { l: Loaded; plan: RemediationPlan; action: ProposedAction; conn: GitOpsConnection; prep: GitOpsPrep; scopedKey: string; argsDigest: string; approvedBy: string | null },
): Promise<{ record: GitOpsRemediationRecord; created: boolean; conflictId?: string; pendingEffects: GitOpsDecision["effects"] }> {
  const { l, action, conn, prep } = i;
  const existing = await ctx.gitops.byIdempotencyKey(i.scopedKey);
  if (existing) return { record: existing, created: false, pendingEffects: [] };
  const strategy = isForwardFix(action) ? "field_forward_fix" : "commit_revert";
  const rev = targetRevisionFor(l.analysis, action);
  const objectRef = `${action.target!.kind}/${action.target!.name}`;
  const diffDigest = diffDigestOf(prep.path, prep.changes, prep.baseSha);
  const causeCommit = String(action.args.forward_fix_of ?? action.args.revert_of ?? rev?.commitSha ?? "") || null;
  const id = await ctx.gitops.nextRemediationId();
  const fieldsText = prep.changes.map((c) => `${c.field} ${c.from} → ${c.to}`).join(", ");
  const title = `${strategy === "field_forward_fix" ? "Forward-fix" : "Revert"} ${objectRef}: ${fieldsText}`.slice(0, 200);
  // Commit messages and PR text from Git are untrusted (spec 1481): quoted, markdown-escaped, never instructions.
  const body = [
    `Remediation ${id} for incident ${l.row.id}, action ${action.id} (plan ${i.plan.id}).`,
    "",
    `Object: ${objectRef} in ${prep.path}`,
    ...prep.changes.map((c) => `- ${mdEscape(c.field)}: ${mdEscape(c.from)} → ${mdEscape(c.to)}`),
    "",
    causeCommit ? `Cause commit: ${causeCommit}` : "Cause commit: unknown",
    rev?.message ? `> Cause commit message (untrusted, quoted): ${mdEscape(rev.message.slice(0, 300))}` : "",
    i.approvedBy ? `Plan approved by: ${i.approvedBy}` : "",
    "",
    "The platform merges only after CI passes and a human approves this exact head and diff. Recovery is measured on fresh telemetry after the controller syncs.",
  ]
    .filter((x) => x !== undefined)
    .join("\n");
  const decision = newRemediationRecord({
    id,
    incidentId: l.row.id,
    runId: l.row.runId,
    planId: i.plan.id,
    actionId: action.id,
    connectionId: conn.id,
    repositoryId: conn.repositoryId,
    targetBranch: conn.targetBranch,
    controller: conn.controller,
    strategy,
    compensates: null,
    causeCommit,
    baseSha: prep.baseSha,
    path: prep.path,
    objectRef,
    changes: prep.changes,
    argsDigest: i.argsDigest,
    diffDigest,
    branch: remediationBranchName({ incidentId: l.row.id, actionId: action.id, strategy, diffDigest }),
    title,
    body,
    createdAtMs: Date.now(),
  });
  const r = await ctx.gitops.insertRemediation(decision, i.scopedKey, dedupeKeyOf(l.row.id, i.argsDigest));
  // The new record's first effects (open_pr …) run on the first drive (driveRemediation pendingEffects), once.
  return { ...r, pendingEffects: r.created ? decision.effects : [] };
}

export const dedupeKeyOf = (incidentId: string, argsDigest: string) => `${incidentId}:${argsDigest}`;

/** The active (non-terminal) remediation of the same change, if any: a different key for it is 409 REMEDIATION_IN_FLIGHT. */
export async function activeFor(ctx: IncidentCtx, incidentId: string, argsDigest: string): Promise<GitOpsRemediationRecord | null> {
  return (await ctx.gitops.forIncident(incidentId)).find((r) => r.argsDigest === argsDigest && !isTerminal(r.state)) ?? null;
}

/** What the action route returns about the record. */
export const brief = (r: GitOpsRemediationRecord) => ({
  id: r.id,
  state: r.state,
  branch: r.branch,
  pr: r.pr ? { number: r.pr.number, url: r.pr.url, branch: r.pr.branch, headSha: r.pr.headSha } : null,
  lastError: r.lastError,
});

// ---------------------------------------------------------------- effects of a human decision

/**
 * Runs the effects of a decision made outside the driver (a merge decision, a cancel). Provider effects are idempotent;
 * open_pr / merge / request_checks are left to the next driver step (the record is woken).
 */
async function runEffects(ctx: IncidentCtx, deps: GitOpsDriverDeps, rec: GitOpsRemediationRecord, effects: GitOpsEffect[]): Promise<string[]> {
  const warnings: string[] = [];
  const conn = await ctx.gitops.getConnection(rec.connectionId);
  let provider: GitProvider | null = null;
  const p = async () => (provider ??= conn ? await deps.providerFor(conn) : null);
  for (const eff of effects) {
    try {
      switch (eff.kind) {
        case "close_pr":
          if (rec.pr) await (await p())?.closePullRequest(rec.pr.number, eff.comment);
          break;
        case "delete_branch":
          await (await p())?.deleteBranch(rec.branch);
          break;
        case "comment":
          if (rec.pr) await (await p())?.comment(rec.pr.number, eff.body);
          break;
        case "notify":
          await deps.notifier.notify({ channel: "gitops", subject: eff.subject, body: eff.body, entityId: rec.incidentId, eventType: eff.eventType, dedupeKey: `gitops:${rec.id}:${eff.eventType}:${rec.state}:${rec.stateSinceMs}`, atMs: Date.now() });
          break;
        case "escalate_incident":
          await deps.hooks.escalate(rec, eff.reason, eff.evidence);
          break;
        case "propose_compensation":
          await deps.hooks.proposeCompensation(rec, eff.changes, eff.reason);
          break;
        case "complete_execution":
          await deps.hooks.completeExecution(rec, eff.before, eff.after);
          break;
        case "record_cluster_state":
          await deps.hooks.recordClusterState(rec, eff.fields);
          break;
        case "self_heal_alert":
          deps.onSelfHealRevert?.(eff.objectRef, eff.controller);
          break;
        default:
          await ctx.gitops.wake({ remediationId: rec.id });
      }
    } catch (e) {
      warnings.push(`${eff.kind}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return warnings;
}

/** Saves a human decision, records its transitions on the incident and runs its effects. */
async function applyHumanDecision(ctx: IncidentCtx, rec: GitOpsRemediationRecord, d: GitOpsDecision, eventType: string, actor: string, payload: Record<string, unknown>) {
  const saved = await ctx.gitops.saveDecision(d, rec.version);
  const deps = driverDeps(ctx);
  for (const ev of d.events) await deps.hooks.appendEvent(saved, ev).catch((e) => console.error("[gitops] incident event", e));
  await ctx.audit.append({ entityId: rec.incidentId, eventType, actor, payload: { remediationId: rec.id, from: rec.state, to: saved.state, pr: rec.pr?.number ?? null, ...payload } });
  const warnings = await runEffects(ctx, deps, saved, d.effects);
  return { saved, warnings };
}

// ---------------------------------------------------------------- merge approval and cancel

async function mustGet(ctx: IncidentCtx, incidentId: string, rid: string): Promise<GitOpsRemediationRecord> {
  const rec = await ctx.gitops.getRemediation(rid);
  if (!rec || rec.incidentId !== incidentId) throw notFound("REMEDIATION_NOT_FOUND", `${incidentId} has no GitOps remediation "${rid}"`, `List them with GET /api/incidents/${incidentId}/gitops`);
  return rec;
}

/** The approver role for a remediation: the action's (from the safety policy by object kind), as the plan approval used. */
async function approverRoleOf(ctx: IncidentCtx, rec: GitOpsRemediationRecord, l?: Loaded): Promise<{ role: string; action: ProposedAction | null; l: Loaded }> {
  const loaded = l ?? (await loadIncident(ctx, rec.incidentId));
  const plan = loaded.plans.find((p) => p.id === rec.planId);
  const action = plan?.actions.find((a) => a.id === rec.actionId) ?? null;
  const policy = driverDeps(ctx).policyFor((await ctx.gitops.getConnection(rec.connectionId))!, rec);
  return { role: action ? approverRoleFor(loaded.analysis, action) : policy.approverRole, action, l: loaded };
}

const DECISION_FIELDS = ["decision", "head_sha", "diff_digest", "actor", "role", "actor_kind", "reason"];

/** POST /api/incidents/{id}/gitops/{rid}/decision */
export async function decideMerge(ctx: IncidentCtx, incidentId: string, rid: string, body: Record<string, unknown> | null): Promise<Response> {
  assertKnownFields(body, DECISION_FIELDS);
  const decision = body?.decision;
  if (decision !== "approve" && decision !== "reject") throw unprocessable("INVALID_FIELD", 'decision must be "approve" or "reject"', `Got ${JSON.stringify(decision)}`, { field: "decision" });
  const headSha = body?.head_sha;
  if (typeof headSha !== "string" || !/^[0-9a-f]{7,64}$/.test(headSha)) throw unprocessable("FIELD_REQUIRED", "head_sha is required", "The PR head SHA you reviewed (40 hex); the approval is bound to it", { field: "head_sha" });
  const reason = body?.reason;
  if (typeof reason !== "string" || !reason.trim() || reason.length > 2000) throw unprocessable("FIELD_REQUIRED", "reason is required", "Recorded with the merge decision (at most 2000 characters)", { field: "reason" });
  const actor = parseActor(body);
  const rec = await mustGet(ctx, incidentId, rid);
  const { role, action, l } = await approverRoleOf(ctx, rec);
  // Human only, with the action's approver role (the agent cannot merge-approve, whatever its autonomy).
  requireHuman(actor, decision === "approve" ? "Approving a remediation merge" : "Rejecting a remediation merge", [role]);
  if (decision === "approve") {
    if (l.settings.killSwitch) throw conflict("GUARD_REFUSED", "The kill switch is on: no merge is approved while it is", "Turn the kill switch off (a human decision) and approve again", { blockedBy: "autonomy", killSwitch: true });
    if (l.state.status !== "EXECUTING") throw conflict("NOT_AWAITING", `${incidentId} is ${l.state.status}, not EXECUTING: its remediation is not waiting for a merge`, "Resume the incident first, or reject/cancel the PR");
    if (action) {
      const gate = gateFor(l, action);
      if (gate.outcome === "refused") throw conflict("GUARD_REFUSED", `The safety chain refuses ${action.id} now: ${gate.summary}`, "Nothing was approved", { blockedBy: gate.blockedBy, trace: gate.trace });
    }
  }
  const diffDigest = typeof body?.diff_digest === "string" ? body.diff_digest : rec.diffDigest;
  const approval: GitOpsApproval = {
    decision: decision === "approve" ? "approved" : "rejected",
    by: actor.id,
    role: actor.role,
    actorKind: actor.kind,
    headSha,
    diffDigest,
    atMs: Date.now(),
    reason: reason.trim(),
  };
  const conn = await ctx.gitops.getConnection(rec.connectionId);
  const policy = { ...driverDeps(ctx).policyFor(conn!, rec), approverRole: role };
  const r = applyMergeDecision(rec, approval, policy, approval.atMs);
  if (!r.ok) {
    const status = r.code === "WRONG_ROLE" || r.code === "NOT_HUMAN" ? 403 : 409;
    const code = r.code === "WRONG_ROLE" ? "ROLE_REQUIRED" : r.code === "NOT_HUMAN" ? "HUMAN_REQUIRED" : r.code;
    throw new HttpError(status, code, r.message, r.code === "STALE_HEAD" ? `The PR head is ${rec.pr?.headSha ?? "unknown"}; review it and approve that head` : `The remediation is ${rec.state}`, {
      remediation: brief(rec),
      currentHeadSha: rec.pr?.headSha ?? null,
      diffDigest: rec.diffDigest,
    });
  }
  const { saved, warnings } = await applyHumanDecision(ctx, rec, r.decision, decision === "approve" ? "gitops_merge_approved" : "gitops_merge_rejected", actor.id, {
    headSha,
    diffDigest,
    role: actor.role,
    reason: reason.trim(),
  });
  // An approval with green CI merges now (merge_ready → merging inside the core); otherwise the driver waits for CI.
  const after = decision === "approve" ? await driveInline(ctx, saved) : saved;
  return Response.json({ remediation: await viewOf(ctx, after), ...(warnings.length ? { warnings } : {}) });
}

/** POST /api/incidents/{id}/gitops/{rid}/cancel */
export async function cancelRemediationRequest(ctx: IncidentCtx, incidentId: string, rid: string, body: Record<string, unknown> | null): Promise<Response> {
  assertKnownFields(body, ["actor", "role", "actor_kind", "reason"]);
  const reason = body?.reason;
  if (typeof reason !== "string" || !reason.trim() || reason.length > 2000) throw unprocessable("FIELD_REQUIRED", "reason is required", "Recorded with the cancellation", { field: "reason" });
  const actor = parseActor(body);
  requireHuman(actor, "Cancelling a remediation PR", undefined, { verified: true });
  const rec = await mustGet(ctx, incidentId, rid);
  if (isTerminal(rec.state)) throw conflict("NOT_ACTIVE", `${rid} is already ${rec.state}`, "Nothing to cancel", { remediation: brief(rec) });
  const d = cancelRemediation(rec, actor.id, reason.trim(), Date.now());
  if (d.record.state === rec.state) {
    throw conflict("MERGE_IN_FLIGHT", `${rid} is ${rec.state}: a merge may be in flight and cannot be cancelled now`, "Retry once the merge result is recorded; after a merge, cancel proposes a compensating PR", { remediation: brief(rec) });
  }
  const { saved, warnings } = await applyHumanDecision(ctx, rec, d, "gitops_remediation_cancelled", actor.id, { reason: reason.trim(), merged: !!rec.merge });
  return Response.json({ remediation: await viewOf(ctx, saved), ...(warnings.length ? { warnings } : {}) });
}

// ---------------------------------------------------------------- read views

/** A remediation as the API and the incident card show it. */
export async function viewOf(ctx: IncidentCtx, rec: GitOpsRemediationRecord, cache: { conn?: Map<string, GitOpsConnection | null>; role?: string } = {}) {
  const conn = cache.conn?.get(rec.connectionId) ?? (await ctx.gitops.getConnection(rec.connectionId));
  cache.conn?.set(rec.connectionId, conn);
  const [events, status] = await Promise.all([ctx.gitops.events(rec.id), conn ? ctx.gitops.controllerStatus(conn.controller, conn.repositoryId, conn.targetBranch) : Promise.resolve(null)]);
  const role = cache.role ?? (conn ? driverDeps(ctx).policyFor(conn, rec).approverRole : "platform-engineer");
  return {
    ...rec,
    terminal: isTerminal(rec.state),
    approverRole: role,
    connection: conn ? { id: conn.id, provider: conn.provider, repositoryId: conn.repositoryId, locator: conn.locator, targetBranch: conn.targetBranch, controller: conn.controller, mergeMode: conn.mergeMode } : null,
    controllerStatus: status ? { revision: status.revision, syncedAtMs: status.syncedAtMs, reportedAtMs: status.reportedAtMs, selfHeal: status.selfHeal, health: status.health, stale: controllerStale(status, Date.now()), syncWindow: status.syncWindow } : null,
    events,
  };
}

/** GET /api/incidents/{id}/gitops */
export async function incidentRemediations(ctx: IncidentCtx, incidentId: string): Promise<Response> {
  const row = await ctx.incidents.get(incidentId);
  if (!row) throw notFound("INCIDENT_NOT_FOUND", `Incident "${incidentId}" was not found`, "List incidents with GET /api/incidents");
  const recs = await ctx.gitops.forIncident(incidentId);
  let role: string | undefined;
  if (recs.length) {
    try {
      role = (await approverRoleOf(ctx, recs[0])).role;
    } catch {
      role = undefined;
    }
  }
  const conn = new Map<string, GitOpsConnection | null>();
  const remediations = [];
  for (const r of [...recs].reverse()) remediations.push(await viewOf(ctx, r, { conn, role }));
  return Response.json({ incidentId, count: remediations.length, remediations });
}

/** GET /api/gitops/remediations */
export async function listRemediations(ctx: IncidentCtx, q: URLSearchParams): Promise<Response> {
  const limit = intParam(q.get("limit"), 50, 1, 500);
  if (limit === null) throw unprocessable("INVALID_FIELD", "limit must be an integer 1..500", "e.g. ?limit=50", { field: "limit" });
  const incident = q.get("incident");
  const state = q.get("state");
  const rows = incident
    ? await ctx.sql`SELECT id FROM gitops_remediations WHERE incident_id = ${incident} ${state ? ctx.sql`AND state = ${state}` : ctx.sql``} ORDER BY created_at DESC LIMIT ${limit}`
    : await ctx.sql`SELECT id FROM gitops_remediations ${state ? ctx.sql`WHERE state = ${state}` : ctx.sql``} ORDER BY created_at DESC LIMIT ${limit}`;
  const out = [];
  for (const r of rows) {
    const rec = await ctx.gitops.getRemediation(String((r as any).id));
    if (rec) out.push({ ...rec, terminal: isTerminal(rec.state) });
  }
  return Response.json({ count: out.length, remediations: out });
}

/** GET /api/gitops/remediations/{rid} */
export async function remediationDetail(ctx: IncidentCtx, rid: string): Promise<Response> {
  const rec = await ctx.gitops.getRemediation(rid);
  if (!rec) throw notFound("REMEDIATION_NOT_FOUND", `No GitOps remediation "${rid}"`, "List them with GET /api/gitops/remediations");
  return Response.json({ remediation: await viewOf(ctx, rec) });
}

// ---------------------------------------------------------------- verification hand-off

const SYNCED_STATES = new Set(["synced", "verified"]);

/**
 * What recordVerification needs on the gitops route: the incident's remediation for the executed action, whether the
 * cause counts as removed (synced, the controller's reported fields equal the fix, not regressed), and whether the
 * sync is still pending. null when the incident has no GitOps remediation (every replay).
 */
export async function gitopsVerificationFacts(ctx: IncidentCtx, incidentId: string, actionId: string | undefined) {
  const recs = (await ctx.gitops.forIncident(incidentId)).filter((r) => r.strategy !== "compensating");
  if (!recs.length) return null;
  const rec = [...recs].reverse().find((r) => !actionId || r.actionId === actionId) ?? recs.at(-1)!;
  const fieldsMatch = !!rec.sync && rec.changes.every((c) => rec.sync!.fields.some((f) => f.field === c.field && f.value === c.to));
  return {
    rec,
    causeRemoved: SYNCED_STATES.has(rec.state) && fieldsMatch,
    regressed: rec.state === "regressed",
    pending: !isTerminal(rec.state) && !SYNCED_STATES.has(rec.state) && rec.state !== "regressed",
  };
}

/**
 * Feeds a FINAL verification verdict to the remediation (synced → verified / verification_failed); keep_watching is
 * never sent (the record stays synced and the regression watch continues).
 */
export async function settleGitOpsVerification(
  ctx: IncidentCtx,
  rec: GitOpsRemediationRecord,
  v: { recovered: boolean; symptomResolved: boolean; causeRemoved: boolean; worseThanBefore?: boolean },
): Promise<GitOpsRemediationRecord> {
  if (isTerminal(rec.state)) return rec;
  return driveInline(ctx, rec, { observation: { verification: v } });
}

