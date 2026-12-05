// GitOps remediation driver (reports/gitops-design.md §4, §10 WP2): the imperative shell around the pure core state
// machine. One step = observe (PR, checks, controller status/reports, ancestry, kill switch) → core decideGitOpsStep
// → execute the effects → save the decision (record + transition events + next_check_at, one transaction, version
// checked). It loops while an effect produced a new observation (PR opened, merged, CI ran), at most 5 iterations.
//
// Failure handling:
// - open_pr / merge results are fed back to the core as `lastEffect`; the core owns their attempt budget and backoff.
// - A transient failure of an effect that must happen (close the PR, delete the branch, request CI, an incident hook)
//   aborts the step WITHOUT saving: the record keeps its state, next_check_at moves forward by a bounded backoff
//   (5 s … 5 min) and the next drive decides the same transition again. Provider effects are idempotent (branch +
//   idempotency key, merge with expectedHeadSha, idempotent close/delete); hooks must be idempotent too.
// - Notifications never block a transition (the notifier has its own outbox/retry).
// - A lease (claimDue, SKIP LOCKED) keeps two workers or instances from driving the same record (R17).

import type {
  AuditStore,
  Clock,
  ControllerStatus,
  ControllerSyncReport,
  FieldChange,
  GitOpsDecision,
  GitOpsEffect,
  GitOpsObservation,
  GitOpsPolicy,
  GitOpsRemediationRecord,
  GitOpsStepEvent,
  GitProvider,
  Notifier,
  PullRequestRef,
  PullRequestState,
} from "@ops/core";
import { decideGitOpsStep, isTerminal, materializeOpenPrInput } from "@ops/core";
import type { GitOpsConnection, PgGitOpsStore } from "../db/gitopsStore";
import { GitOpsConcurrencyError } from "../db/gitopsStore";
import { GitProviderError, errorText, isTransientGitError } from "../git/errors";
import { GitError, GitUnsafeInputError } from "../git/gitCli";

export interface GitOpsIncidentHooks {
  completeExecution(rec: GitOpsRemediationRecord, before: string, after: string): Promise<void>;
  escalate(rec: GitOpsRemediationRecord, reason: string, evidence: string[]): Promise<void>;
  appendEvent(rec: GitOpsRemediationRecord, ev: GitOpsStepEvent): Promise<void>;
  recordClusterState(rec: GitOpsRemediationRecord, fields: { field: string; value: string }[]): Promise<void>;
  proposeCompensation(rec: GitOpsRemediationRecord, changes: FieldChange[], reason: string): Promise<void>;
}

export interface GitOpsDriverDeps {
  store: PgGitOpsStore;
  providerFor(c: GitOpsConnection): Promise<GitProvider>;
  hooks: GitOpsIncidentHooks;
  control(): Promise<{ killSwitch: boolean; autonomy: "L0" | "L1" | "L2" | "L3" }>;
  notifier: Notifier;
  audit: AuditStore;
  clock: Clock;
  policyFor(c: GitOpsConnection, r: GitOpsRemediationRecord): GitOpsPolicy;
  onSelfHealRevert?(objectRef: string, controller: string): void;
  /** Optional tracing wrapper (R13): the web/worker passes an OpenTelemetry span helper. */
  span?<T>(name: string, attributes: Record<string, string | number | boolean>, fn: () => Promise<T>): Promise<T>;
  /** Optional structured log sink (never receives secrets). */
  log?(rec: { level: "info" | "warn" | "error"; msg: string; remediationId: string; [k: string]: unknown }): void;
}

export interface DriveOptions {
  /** Extra facts for the FIRST decision only (e.g. the final verification verdict from recordVerification). */
  observation?: Partial<Pick<GitOpsObservation, "verification">>;
  /**
   * Effects of a decision that is ALREADY SAVED but not yet executed, e.g. the `open_pr` of newRemediationRecord
   * right after store.insertRemediation (created=true). They run first and their result feeds the first decision,
   * so the open attempt is not spent twice. Never pass effects of a decision that was not saved.
   */
  pendingEffects?: GitOpsEffect[];
}

export const DRIVER_MAX_ITERATIONS = 5;
export const DRIVER_LEASE_MS = 60_000;
/** Bounded backoff for a step aborted by a transient failure (per record, consecutive failures). */
export const DRIVER_BACKOFF_MS = [5_000, 15_000, 45_000, 120_000, 300_000] as const;

/** Thrown inside a step when an effect that must happen failed transiently; the step is retried later. */
class DeferStep extends Error {
  constructor(readonly effect: GitOpsEffect["kind"], readonly cause: unknown) {
    super(`${effect}: ${errorText(cause)}`);
  }
}

type LastEffect = NonNullable<GitOpsObservation["lastEffect"]>;

const PROVIDER_FEEDBACK: GitOpsEffect["kind"][] = ["open_pr", "merge", "request_checks"];
const STATES_WITH_CHECKS = new Set(["opening", "awaiting_approval_and_ci", "merge_ready", "approval_timeout"]);

/** Consecutive transient failures per record in this process (resets on a saved step). */
const failureCounts = new Map<string, number>();

function backoffFor(id: string): number {
  const n = (failureCounts.get(id) ?? 0) + 1;
  failureCounts.set(id, n);
  return DRIVER_BACKOFF_MS[Math.min(n, DRIVER_BACKOFF_MS.length) - 1];
}

// ---------------------------------------------------------------- observe

async function observe(
  rec: GitOpsRemediationRecord,
  provider: GitProvider,
  deps: GitOpsDriverDeps,
  lastEffect: LastEffect | undefined,
  extra: DriveOptions["observation"],
): Promise<GitOpsObservation> {
  const obs: GitOpsObservation = { nowMs: deps.clock.now(), control: await deps.control() };
  if (lastEffect) obs.lastEffect = lastEffect;
  if (extra?.verification !== undefined) obs.verification = extra.verification;
  const pr: PullRequestRef | null = rec.pr;

  let prState: PullRequestState | null | undefined;
  if (pr) {
    try {
      prState = await provider.getPullRequest(pr.number);
      obs.pr = prState;
    } catch (e) {
      if (!isTransientGitError(e)) obs.pr = null; // PR gone (deleted repo/record): let the core decide
    }
  }
  if (pr && STATES_WITH_CHECKS.has(rec.state)) {
    try {
      obs.checks = await provider.listChecks(prState?.headSha ?? pr.headSha);
    } catch {
      /* unknown is not "no checks": leave undefined */
    }
  }
  if (rec.merge || rec.state === "awaiting_sync" || rec.state === "synced" || rec.state === "sync_timeout" || rec.state === "regressed") {
    const status: ControllerStatus | null = await deps.store.controllerStatus(rec.controller, rec.repositoryId, rec.targetBranch);
    obs.controller = status;
    const since = (rec.merge?.atMs ?? rec.stateSinceMs) - 60_000;
    const reports: ControllerSyncReport[] = await deps.store.syncReportsSince(rec.controller, rec.repositoryId, rec.targetBranch, since);
    obs.reports = reports;
    if (rec.merge?.sha) {
      const ancestry: Record<string, boolean> = {};
      const revs = new Set<string>(reports.map((r) => r.revision));
      if (status?.revision) revs.add(status.revision);
      for (const rev of revs) {
        if (rev === rec.merge.sha) ancestry[rev] = true;
        else if (/^[0-9a-f]{40}$/.test(rev)) {
          try {
            ancestry[rev] = await provider.isAncestor(rec.merge.sha, rev);
          } catch {
            ancestry[rev] = false;
          }
        } else ancestry[rev] = false;
      }
      obs.ancestry = ancestry;
    }
  }
  return obs;
}

// ---------------------------------------------------------------- effects

async function execute(
  d: GitOpsDecision,
  provider: GitProvider,
  deps: GitOpsDriverDeps,
): Promise<{ feedback: LastEffect | undefined; warnings: string[] }> {
  const rec = d.record;
  let feedback: LastEffect | undefined;
  const warnings: string[] = [];
  /** An effect that must happen: a permanent provider error is recorded and the step goes on; anything else defers it. */
  const must = async (kind: GitOpsEffect["kind"], fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      const permanent = ((e instanceof GitProviderError || e instanceof GitError) && !e.transient) || e instanceof GitUnsafeInputError;
      if (!permanent) throw new DeferStep(kind, e);
      warnings.push(`${kind}: ${errorText(e)}`);
    }
  };

  for (const eff of d.effects) {
    switch (eff.kind) {
      case "open_pr": {
        try {
          const file = await provider.readFile(rec.baseSha, rec.path);
          const m = materializeOpenPrInput(eff.input, rec, file);
          if (!m.ok) {
            feedback = { kind: "open_pr", ok: false, transient: false, detail: `${m.code}: ${m.message}` };
            break;
          }
          const pr = await provider.openPullRequest(m.input);
          feedback = { kind: "open_pr", ok: true, transient: false, detail: `PR #${pr.number} opened on ${pr.branch}`, data: { pr } };
        } catch (e) {
          feedback = { kind: "open_pr", ok: false, transient: isTransientGitError(e), detail: errorText(e) };
        }
        break;
      }
      case "request_checks": {
        if (!rec.pr) break;
        await must("request_checks", () => provider.requestChecks(rec.pr!));
        feedback ??= { kind: "request_checks", ok: true, transient: false, detail: "checks requested" };
        break;
      }
      case "merge": {
        if (!rec.pr) {
          feedback = { kind: "merge", ok: false, transient: false, detail: "no pull request to merge" };
          break;
        }
        try {
          const r = await provider.merge(rec.pr.number, {
            expectedHeadSha: eff.expectedHeadSha,
            method: "merge",
            commitTitle: `Merge PR #${rec.pr.number}: ${rec.title}`.slice(0, 200),
            commitMessage: `Remediation ${rec.id} for incident ${rec.incidentId} (action ${rec.actionId}).\nApproved head: ${eff.expectedHeadSha}`,
          });
          feedback = {
            kind: "merge",
            ok: r.merged,
            transient: r.reason === "transient",
            detail: r.detail,
            data: { ...(r.mergeSha ? { mergeSha: r.mergeSha } : {}), ...(r.merged ? { mergedAtMs: deps.clock.now() } : {}), ...(r.reason ? { reason: r.reason } : {}) },
          };
        } catch (e) {
          const transient = isTransientGitError(e);
          feedback = { kind: "merge", ok: false, transient, detail: errorText(e), data: transient ? { reason: "transient" } : {} };
        }
        break;
      }
      case "close_pr":
        if (rec.pr) await must("close_pr", () => provider.closePullRequest(rec.pr!.number, eff.comment));
        break;
      case "delete_branch":
        await must("delete_branch", () => provider.deleteBranch(rec.branch));
        break;
      case "comment":
        if (rec.pr) await must("comment", () => provider.comment(rec.pr!.number, eff.body));
        break;
      case "complete_execution":
        await must("complete_execution", () => deps.hooks.completeExecution(rec, eff.before, eff.after));
        break;
      case "escalate_incident":
        await must("escalate_incident", () => deps.hooks.escalate(rec, eff.reason, eff.evidence));
        break;
      case "record_cluster_state":
        await must("record_cluster_state", () => deps.hooks.recordClusterState(rec, eff.fields));
        break;
      case "propose_compensation":
        await must("propose_compensation", () => deps.hooks.proposeCompensation(rec, eff.changes, eff.reason));
        break;
      case "notify":
        try {
          await deps.notifier.notify({
            channel: "gitops",
            subject: eff.subject,
            body: eff.body,
            entityId: rec.incidentId,
            eventType: eff.eventType,
            dedupeKey: `gitops:${rec.id}:${eff.eventType}:${rec.state}:${rec.stateSinceMs}`,
            atMs: deps.clock.now(),
          });
        } catch (e) {
          warnings.push(`notify: ${errorText(e)}`);
        }
        break;
      case "self_heal_alert":
        try {
          deps.onSelfHealRevert?.(eff.objectRef, eff.controller);
        } catch (e) {
          warnings.push(`self_heal_alert: ${errorText(e)}`);
        }
        break;
    }
  }
  return { feedback, warnings };
}

// ---------------------------------------------------------------- one record

async function audit(deps: GitOpsDriverDeps, rec: GitOpsRemediationRecord, events: GitOpsStepEvent[]) {
  for (const ev of events) {
    try {
      await deps.audit.append({
        entityId: rec.incidentId,
        eventType: `gitops_${ev.to}`,
        actor: ev.actor,
        tsMs: deps.clock.now(),
        payload: { remediationId: rec.id, from: ev.from, to: ev.to, trigger: ev.trigger, detail: ev.detail, pr: rec.pr?.number ?? null, ...(ev.data ?? {}) },
      });
    } catch {
      /* the transition is already recorded in gitops_remediation_events */
    }
    try {
      await deps.hooks.appendEvent(rec, ev);
    } catch (e) {
      deps.log?.({ level: "warn", msg: "gitops: incident event append failed", remediationId: rec.id, error: errorText(e) });
    }
  }
}

/**
 * Drives one remediation until it waits on the outside world (a human, CI, the controller) or 5 iterations ran.
 * Returns the latest stored record. Never throws for provider/hook failures (they are deferred with backoff);
 * throws only for programming errors.
 */
export async function driveRemediation(
  rec: GitOpsRemediationRecord,
  deps: GitOpsDriverDeps,
  workerId: string,
  opts: DriveOptions = {},
): Promise<GitOpsRemediationRecord> {
  const run = async (): Promise<GitOpsRemediationRecord> => {
    const conn = await deps.store.getConnection(rec.connectionId);
    if (!conn) {
      deps.log?.({ level: "error", msg: "gitops: connection missing", remediationId: rec.id, connectionId: rec.connectionId });
      return rec;
    }
    const provider = await deps.providerFor(conn);
    const policy = deps.policyFor(conn, rec);
    let cur = rec;
    let lastEffect: LastEffect | undefined;
    if (opts.pendingEffects?.length) {
      try {
        const { feedback } = await execute({ record: cur, effects: opts.pendingEffects, events: [], nextCheckAtMs: null }, provider, deps);
        lastEffect = feedback && PROVIDER_FEEDBACK.includes(feedback.kind) ? feedback : undefined;
      } catch (e) {
        if (e instanceof DeferStep || isTransientGitError(e)) return defer(cur, deps, workerId, e);
        throw e;
      }
    }
    for (let i = 0; i < DRIVER_MAX_ITERATIONS; i++) {
      if (isTerminal(cur.state) && !lastEffect && !(i === 0 && opts.observation)) break;
      let decision: GitOpsDecision;
      let feedback: LastEffect | undefined;
      let warnings: string[] = [];
      try {
        const obs = await observe(cur, provider, deps, lastEffect, i === 0 ? opts.observation : undefined);
        decision = decideGitOpsStep(cur, obs, policy);
        ({ feedback, warnings } = await execute(decision, provider, deps));
      } catch (e) {
        if (e instanceof DeferStep || isTransientGitError(e)) return defer(cur, deps, workerId, e);
        throw e;
      }
      const toSave: GitOpsDecision = warnings.length
        ? { ...decision, record: { ...decision.record, lastError: warnings.join("; ").slice(0, 1000) } }
        : decision;
      try {
        cur = await deps.store.saveDecision(toSave, cur.version, workerId);
      } catch (e) {
        if (e instanceof GitOpsConcurrencyError) {
          // Someone else (a human approval, another instance) changed it: stop; the next drive starts fresh.
          deps.log?.({ level: "info", msg: "gitops: concurrent change; step dropped", remediationId: rec.id, reason: e.reason });
          return (await deps.store.getRemediation(rec.id)) ?? cur;
        }
        throw e;
      }
      failureCounts.delete(rec.id);
      await audit(deps, cur, decision.events);
      // Loop only when an effect produced something new to observe.
      lastEffect = feedback && PROVIDER_FEEDBACK.includes(feedback.kind) ? feedback : undefined;
      if (!lastEffect) break;
    }
    return cur;
  };
  try {
    return deps.span ? await deps.span("gitops.drive", { "gitops.remediation_id": rec.id, "gitops.state": rec.state, "incident.id": rec.incidentId }, run) : await run();
  } finally {
    await deps.store.releaseLease(rec.id, workerId).catch(() => {});
  }
}

/** Keeps the record's state, records the error and pushes next_check_at out by a bounded backoff. */
async function defer(rec: GitOpsRemediationRecord, deps: GitOpsDriverDeps, workerId: string, e: unknown): Promise<GitOpsRemediationRecord> {
  const wait = backoffFor(rec.id);
  const detail = errorText(e).slice(0, 500);
  deps.log?.({ level: "warn", msg: "gitops: step deferred", remediationId: rec.id, retryInMs: wait, error: detail });
  try {
    return await deps.store.saveDecision(
      { record: { ...rec, lastError: `deferred (retry in ${Math.round(wait / 1000)} s): ${detail}` }, effects: [], events: [], nextCheckAtMs: deps.clock.now() + wait },
      rec.version,
      workerId,
    );
  } catch (err) {
    if (err instanceof GitOpsConcurrencyError) return (await deps.store.getRemediation(rec.id)) ?? rec;
    throw err;
  }
}

/** Claims due records (lease) and drives each once. Returns how many were driven. */
export async function driveDue(deps: GitOpsDriverDeps, workerId: string, limit = 10): Promise<number> {
  const due = await deps.store.claimDue(workerId, limit, DRIVER_LEASE_MS, deps.clock.now());
  let n = 0;
  for (const rec of due) {
    try {
      await driveRemediation(rec, deps, workerId);
      n++;
    } catch (e) {
      deps.log?.({ level: "error", msg: "gitops: drive failed", remediationId: rec.id, error: errorText(e) });
      await deps.store.releaseLease(rec.id, workerId).catch(() => {});
    }
  }
  return n;
}

/** For tests: forget per-record failure counts. */
export function resetDriverBackoff(): void {
  failureCounts.clear();
}

