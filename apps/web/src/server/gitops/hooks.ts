// The incident side of a GitOps remediation (GitOpsIncidentHooks, design §6): what the driver does to the incident
// when its PR syncs, fails or moves. The incident lifecycle still moves only through its existing commands
// (complete_execution, escalate); every transition is also an incident event ("gitops_remediation", written to the
// audit history by the incident store). Package imports only: the worker (apps/worker/src/gitops.ts) reuses this file.

import { DEFAULT_SAFETY_POLICY, beginCompensation, dispatch, isTerminal, policyFrom, safetyPolicyFrom, settleCompensation, type Actor, type IncidentEvent, type IncidentState, type Notifier } from "@ops/core";
import type { FieldChange, GitOpsRemediationRecord, GitOpsStepEvent, PlatformConfig } from "@ops/core";
import { ConcurrencyError, newEventId, PgIncidentStore, PgSettingsStore } from "@ops/adapters/src/db/incidentStore";
import { PgAuditStore, PgConfigStore } from "@ops/adapters/src/db/stores";
import { PgGitOpsStore, type GitOpsConnection } from "@ops/adapters/src/db/gitopsStore";
import { createGitProvider } from "@ops/adapters/src/git/factory";
import type { GitOpsDriverDeps } from "@ops/adapters/src/gitops/driver";
import { OutboxNotifier, PgOutboxWriter } from "@ops/adapters/src/notify/outbox";
import { SimulatedCluster } from "@ops/adapters/src/remediation/simulatedCluster";
import type { Sql } from "@ops/adapters/src/db/client";

/** The platform's own actor for lifecycle commands the driver dispatches. */
export const GITOPS_DRIVER: Actor = { id: "platform", role: "platform", kind: "system" };

export interface IncidentHookDeps {
  sql: Sql;
  incidents: PgIncidentStore;
  audit: { append(e: { entityId: string; eventType: string; actor: string; payload: Record<string, unknown> }): Promise<unknown> };
  /** Called for propose_compensation: opens the compensating PR (it still needs its own human merge approval). */
  proposeCompensation?: (rec: GitOpsRemediationRecord, changes: FieldChange[], reason: string) => Promise<void>;
  log?: (msg: string, extra: Record<string, unknown>) => void;
}

const incidentNow = (row: { clockAnchorMs: number; wallAnchorMs: number }) => row.clockAnchorMs + Math.max(0, Date.now() - row.wallAnchorMs);

const recordRef = (rec: GitOpsRemediationRecord) => ({
  gitopsRemediationId: rec.id,
  actionId: rec.actionId,
  planId: rec.planId,
  connectionId: rec.connectionId,
  repository: rec.repositoryId,
  branch: rec.branch,
  prNumber: rec.pr?.number ?? null,
  prUrl: rec.pr?.url ?? null,
  headSha: rec.pr?.headSha ?? null,
  mergeSha: rec.merge?.sha ?? null,
  syncRevision: rec.sync?.revision ?? null,
});

/**
 * Appends events built against the incident's current state, retrying on a concurrent append (the build function is
 * re-run on the fresh state). Returns null when the build function decides there is nothing to append.
 */
async function appendWithRetry(
  deps: IncidentHookDeps,
  incidentId: string,
  build: (state: IncidentState, nowMs: number) => IncidentEvent[] | null,
): Promise<{ status: string } | null> {
  for (let attempt = 0; ; attempt++) {
    const loaded = await deps.incidents.load(incidentId);
    if (!loaded) throw new Error(`incident ${incidentId} not found`);
    const events = build(loaded.state, incidentNow(loaded.row));
    if (!events || !events.length) return null;
    try {
      return await deps.incidents.append(incidentId, events, { expectedVersion: loaded.row.version });
    } catch (e) {
      if (e instanceof ConcurrencyError && attempt < 4) continue;
      throw e;
    }
  }
}

/** The last gitops_remediation event this remediation put on the incident (hooks re-run on a retried step). */
const lastRecordEvent = (state: IncidentState, rec: GitOpsRemediationRecord) =>
  [...state.events].reverse().find((e) => e.type === ("gitops_remediation" as never) && (e.payload as { gitopsRemediationId?: string }).gitopsRemediationId === rec.id);
/** This remediation already escalated the incident (a retried step must not escalate or audit twice). */
const escalatedBy = (state: IncidentState, rec: GitOpsRemediationRecord) =>
  state.events.some((e) => e.type === "incident_escalated" && (e.payload as { gitopsRemediationId?: string }).gitopsRemediationId === rec.id);

const event = (nowMs: number, incidentId: string, payload: Record<string, unknown>): IncidentEvent => ({
  id: newEventId(),
  entityId: incidentId,
  type: "gitops_remediation",
  actor: GITOPS_DRIVER,
  ts: nowMs,
  payload,
});

/** GitOpsIncidentHooks backed by the incident event store (the same commands the API runs). */
export function createIncidentHooks(deps: IncidentHookDeps) {
  return {
    /** synced → EXECUTING → VERIFYING. lastExecution.atMs becomes the sync confirmation time: verification measures fresh telemetry after it. */
    async completeExecution(rec: GitOpsRemediationRecord, before: string, after: string): Promise<void> {
      // A compensating PR's sync is not the incident's fix: it is recorded, never completes an execution.
      if (rec.strategy === "compensating") return;
      const res = await appendWithRetry(deps, rec.incidentId, (state, nowMs) => {
        // Idempotent: a retried step after this action already completed appends nothing.
        if (state.processing.lastExecution?.actionId === rec.actionId && state.status !== "EXECUTING") return null;
        if (state.status !== "EXECUTING") {
          return [event(nowMs, rec.incidentId, { ...recordRef(rec), state: rec.state, note: `synced, but the incident is ${state.status}: complete_execution not dispatched` })];
        }
        const r = dispatch(state, { kind: "complete_execution", actionId: rec.actionId, before, after }, GITOPS_DRIVER, { newId: newEventId, nowMs });
        if (!r.ok) return [event(nowMs, rec.incidentId, { ...recordRef(rec), state: rec.state, note: `complete_execution refused: ${r.error.message}` })];
        const executed = r.value.find((e) => e.type === "action_executed");
        if (executed) {
          Object.assign(executed.payload, {
            channel: "git_pr",
            route: "gitops",
            ...recordRef(rec),
            detail: `PR #${rec.pr?.number ?? "?"} merged as ${rec.merge?.sha.slice(0, 10) ?? "?"} and synced by ${rec.sync?.controller ?? rec.controller} at revision ${rec.sync?.revision.slice(0, 10) ?? "?"}; verification measures telemetry from now on`,
            commitAtMs: rec.createdAtMs,
            mergedAtMs: rec.merge?.atMs ?? null,
            syncedAtMs: rec.sync?.syncedAtMs ?? null,
            syncConfirmedAtMs: rec.sync?.confirmedAtMs ?? null,
          });
        }
        return r.value;
      });
      deps.log?.("gitops_complete_execution", { incident: rec.incidentId, remediation: rec.id, status: res?.status ?? null });
    },

    /** Failures and timeouts: EXECUTING (or VERIFYING) → ESCALATED with the evidence; a human owns it from here. */
    async escalate(rec: GitOpsRemediationRecord, reason: string, evidence: string[]): Promise<void> {
      let repeat = false;
      const res = await appendWithRetry(deps, rec.incidentId, (state, nowMs) => {
        // Idempotent: a retried step after this remediation already escalated appends and audits nothing.
        if (escalatedBy(state, rec)) {
          repeat = true;
          return null;
        }
        const out: IncidentEvent[] = [];
        const r = ["PLANNING", "EXECUTING", "VERIFYING"].includes(state.status)
          ? dispatch(state, { kind: "escalate", reason: `GitOps remediation ${rec.id} (${rec.state}): ${reason}`, evidence }, GITOPS_DRIVER, { newId: newEventId, nowMs })
          : null;
        if (r?.ok) {
          const esc = r.value.find((e) => e.type === "incident_escalated");
          if (esc) Object.assign(esc.payload, { ...recordRef(rec), gitopsState: rec.state, code: `GITOPS_${rec.state.toUpperCase()}` });
          out.push(...r.value);
        } else {
          out.push(event(nowMs, rec.incidentId, { ...recordRef(rec), state: rec.state, note: `escalation requested (${reason}) while the incident is ${state.status}` }));
        }
        return out;
      });
      if (repeat) return;
      await deps.audit.append({ entityId: rec.incidentId, eventType: "gitops_escalated", actor: GITOPS_DRIVER.id, payload: { ...recordRef(rec), state: rec.state, reason, evidence } });
      deps.log?.("gitops_escalated", { incident: rec.incidentId, remediation: rec.id, state: rec.state, reason, status: res?.status ?? null });
    },

    /** Every transition of the sub-aggregate, on the incident's history (and so in the audit log). */
    async appendEvent(rec: GitOpsRemediationRecord, ev: GitOpsStepEvent): Promise<void> {
      await appendWithRetry(deps, rec.incidentId, (state, nowMs) => {
        // Idempotent: the same transition re-run by a retried step is not recorded twice.
        const last = lastRecordEvent(state, rec)?.payload as { from?: string; to?: string; trigger?: string } | undefined;
        if (last && last.from === ev.from && last.to === ev.to && last.trigger === ev.trigger) return null;
        return [event(nowMs, rec.incidentId, { ...recordRef(rec), from: ev.from, to: ev.to, trigger: ev.trigger, by: ev.actor, detail: ev.detail, ...(ev.data ? { data: ev.data } : {}) })];
      });
      // The driver itself writes the audit event gitops_<to> for each transition.
    },

    /**
     * The fields the controller reported after the sync, mirrored into the platform's model of the cluster (source
     * gitops_sync), so a re-plan sees the world as the controller left it. This records an observation; nothing is
     * written to the live system.
     */
    async recordClusterState(rec: GitOpsRemediationRecord, fields: { field: string; value: string }[]): Promise<void> {
      const cluster = new SimulatedCluster(deps.sql, rec.runId);
      for (const f of fields) await cluster.set(rec.objectRef, f.field, f.value, `${rec.id}:sync:${f.field}`, "gitops_sync", rec.sync?.controller ?? rec.controller);
    },

    async proposeCompensation(rec: GitOpsRemediationRecord, changes: FieldChange[], reason: string): Promise<void> {
      await deps.audit.append({ entityId: rec.incidentId, eventType: "gitops_compensation_proposed", actor: GITOPS_DRIVER.id, payload: { ...recordRef(rec), changes, reason } });
      if (deps.proposeCompensation) await deps.proposeCompensation(rec, changes, reason);
      else {
        await appendWithRetry(deps, rec.incidentId, (_s, nowMs) => [
          event(nowMs, rec.incidentId, { ...recordRef(rec), state: rec.state, note: `compensation proposed (${reason}): ${changes.map((c) => `${c.field} ${c.from}→${c.to}`).join(", ")}; a human opens it` }),
        ]);
      }
    },
  };
}

// ---------------------------------------------------------------- driver dependencies (web inline steps and the worker)

export interface DriverDepsOptions {
  sql: Sql;
  /** Provider environment (GITOPS_LOCAL_ROOT, GITOPS_LOCAL_CI_SCRIPT, GITHUB tokens by reference …). */
  env: NodeJS.ProcessEnv;
  notifier?: Notifier;
  onSelfHealRevert?: (objectRef: string, controller: string) => void;
  log?: GitOpsDriverDeps["log"];
  span?: GitOpsDriverDeps["span"];
}

const DEFAULT_RECONCILE_S = 30;
const CONFIG_TTL_MS = 60_000;

/**
 * Everything driveRemediation/driveDue need, built from one Postgres pool. Policy inputs (approval timeout and approver
 * roles from the platform config, the controller's reconcile interval) are refreshed in providerFor, which the driver
 * calls right before policyFor; until then the core defaults apply.
 */
export function createDriverDeps(o: DriverDepsOptions): GitOpsDriverDeps {
  const store = new PgGitOpsStore(o.sql);
  const incidents = new PgIncidentStore(o.sql);
  const audit = new PgAuditStore(o.sql);
  const settings = new PgSettingsStore(o.sql);
  const configStore = new PgConfigStore(o.sql);
  const notifier = o.notifier ?? new OutboxNotifier(new PgOutboxWriter(o.sql));
  const intervals = new Map<string, number>();
  let config: { at: number; approvalTimeoutMinutes: number; roles: Record<string, string>; defaultRole: string } | null = null;
  const log = (msg: string, extra: Record<string, unknown>) => o.log?.({ level: "info", msg, remediationId: String(extra.remediation ?? ""), ...extra });

  const refreshConfig = async () => {
    if (config && Date.now() - config.at < CONFIG_TTL_MS) return;
    try {
      const policy = safetyPolicyFrom((await configStore.current()).config as PlatformConfig);
      config = { at: Date.now(), approvalTimeoutMinutes: policy.approvalTimeoutMinutes, roles: policy.approverRoleByObjectKind, defaultRole: policy.defaultApproverRole };
    } catch {
      config = { at: Date.now(), approvalTimeoutMinutes: DEFAULT_SAFETY_POLICY.approvalTimeoutMinutes, roles: DEFAULT_SAFETY_POLICY.approverRoleByObjectKind, defaultRole: DEFAULT_SAFETY_POLICY.defaultApproverRole };
    }
  };
  const approvalTimeoutMinutes = () => {
    const env = Number(o.env.GITOPS_APPROVAL_TIMEOUT_MS ?? o.env.APPROVAL_TIMEOUT_MS);
    if (Number.isFinite(env) && env > 0) return env / 60_000;
    return config?.approvalTimeoutMinutes ?? DEFAULT_SAFETY_POLICY.approvalTimeoutMinutes;
  };
  const providerFor = async (c: GitOpsConnection) => {
    await refreshConfig();
    const status = await store.controllerStatus(c.controller, c.repositoryId, c.targetBranch).catch(() => null);
    intervals.set(c.id, status?.reconcileIntervalSeconds ?? DEFAULT_RECONCILE_S);
    return createGitProvider(c, { sql: o.sql, env: o.env });
  };

  /** Opens the compensating PR (a new record, its own human merge approval; never auto-merged). Idempotent per original. */
  const openCompensation = async (rec: GitOpsRemediationRecord, _changes: FieldChange[], reason: string) => {
    const conn = await store.getConnection(rec.connectionId);
    if (!conn) return;
    const provider = await providerFor(conn);
    const baseSha = await provider.headOf(conn.targetBranch);
    const original = (await store.getRemediation(rec.id)) ?? rec;
    const r = beginCompensation(original, { id: await store.nextRemediationId(), baseSha, reason, by: GITOPS_DRIVER.id }, Date.now());
    if (!r.ok) {
      log("gitops: compensation not opened", { remediation: rec.id, code: r.code, detail: r.message });
      return;
    }
    const ins = await store.insertRemediation(r.compensation, `${rec.id}:compensate`, `${rec.incidentId}:compensate:${rec.id}`);
    log("gitops: compensating PR proposed", { remediation: rec.id, compensation: ins.record.id, created: ins.created });
  };

  return {
    store,
    providerFor,
    hooks: createIncidentHooks({ sql: o.sql, incidents, audit, proposeCompensation: openCompensation, log }),
    control: async () => {
      const s = await settings.get();
      return { killSwitch: s.killSwitch, autonomy: s.effectiveAutonomy };
    },
    notifier,
    audit,
    clock: { now: () => Date.now() },
    policyFor: (c, r) => {
      const kind = r.objectRef.split("/")[0] ?? "";
      const role = config?.roles[kind] ?? DEFAULT_SAFETY_POLICY.approverRoleByObjectKind[kind] ?? config?.defaultRole ?? DEFAULT_SAFETY_POLICY.defaultApproverRole;
      return policyFrom(c, { approvalTimeoutMinutes: approvalTimeoutMinutes() }, role, intervals.get(c.id) ?? DEFAULT_RECONCILE_S);
    },
    onSelfHealRevert: o.onSelfHealRevert,
    log: o.log,
    span: o.span,
  };
}

/**
 * Settles originals whose compensating PR finished (compensated / compensation_failed). Run on every driver tick;
 * idempotent (an original already settled is skipped, and the save is version-checked).
 */
export async function settleCompensations(sql: Sql, deps: GitOpsDriverDeps): Promise<number> {
  const rows = await sql`
    SELECT c.id AS cid, o.id AS oid FROM gitops_remediations c JOIN gitops_remediations o ON o.id = c.compensates
    WHERE c.compensates IS NOT NULL AND o.state NOT IN ('compensated', 'compensation_failed') LIMIT 50`;
  let n = 0;
  for (const r of rows as unknown as { cid: string; oid: string }[]) {
    const [comp, orig] = await Promise.all([deps.store.getRemediation(r.cid), deps.store.getRemediation(r.oid)]);
    if (!comp || !orig || !isTerminal(comp.state) && comp.state !== "synced") continue;
    const d = settleCompensation(orig, comp, Date.now());
    if (!d) continue;
    try {
      const saved = await deps.store.saveDecision(d, orig.version);
      for (const ev of d.events) await deps.hooks.appendEvent(saved, ev).catch(() => {});
      n++;
    } catch (e) {
      if (!(e instanceof ConcurrencyError)) throw e;
    }
  }
  return n;
}
