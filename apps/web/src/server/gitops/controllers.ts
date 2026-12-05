// GitOps controller reports (design §7): demo-mesh's controller (or any controller adapter) POSTs its status after every
// reconcile and as a heartbeat. The wire JSON (snake_case) maps 1:1 onto core ControllerStatus / ControllerSyncReport.
// A report never confirms anything by itself: the driver's confirmSync decides, from these rows, whether a merge synced.

import type { ControllerStatus, ControllerSyncReport } from "@ops/core";
import { apiError, assertKnownFields } from "../http";
import type { IncidentCtx } from "../incidents/context";

/* eslint-disable @typescript-eslint/no-explicit-any */

export class WireError extends Error {
  constructor(
    public readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

const STATUS_FIELDS = ["controller", "repository", "branch", "kind", "self_heal", "reconcile_interval_seconds", "sync_window", "health", "revision", "synced_at", "drift", "report", "reported_at"] as const;
const KINDS = ["argocd", "flux", "unknown"] as const;
const HEALTH = ["healthy", "degraded", "error"] as const;
const TRIGGERS = ["new_revision", "self_heal", "interval"] as const;
const SHA_RE = /^[0-9a-f]{7,64}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const MAX_ITEMS = 2000;

function s(o: any, field: string, path: string, opts: { required?: boolean; max?: number; re?: RegExp } = {}): string | null {
  const v = o?.[field];
  if (v === undefined || v === null || v === "") {
    if (opts.required) throw new WireError(path, `${path} is required`);
    return null;
  }
  if (typeof v !== "string") throw new WireError(path, `${path} must be a string`);
  if (v.length > (opts.max ?? 500)) throw new WireError(path, `${path} is too long (at most ${opts.max ?? 500} characters)`);
  if (opts.re && !opts.re.test(v)) throw new WireError(path, `${path} has an invalid format`);
  return v;
}

function iso(o: any, field: string, path: string, required = false): number | null {
  const v = s(o, field, path, { required, max: 64 });
  if (v === null) return null;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) throw new WireError(path, `${path} must be an ISO-8601 time`);
  return ms;
}

function arr(o: any, field: string, path: string): any[] {
  const v = o?.[field];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new WireError(path, `${path} must be an array`);
  if (v.length > MAX_ITEMS) throw new WireError(path, `${path} has more than ${MAX_ITEMS} items`);
  return v;
}

/** Scalars as the controller flattened them; numbers/booleans are normalised to strings. */
function scalar(v: unknown, path: string): string {
  if (typeof v === "string") {
    if (v.length > 2000) throw new WireError(path, `${path} is too long`);
    return v;
  }
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "boolean") return String(v);
  if (v === null) return "null";
  throw new WireError(path, `${path} must be a string, number or boolean`);
}

/** Parses the wire body (design §7) into a status and an optional sync report. Throws WireError naming the field. */
export function parseControllerReport(body: Record<string, unknown>, receivedAtMs: number): { status: ControllerStatus; report: ControllerSyncReport | null } {
  const controller = s(body, "controller", "controller", { required: true, max: 100, re: NAME_RE })!;
  const repositoryId = s(body, "repository", "repository", { required: true, max: 200, re: NAME_RE })!;
  const branch = s(body, "branch", "branch", { required: true, max: 200, re: NAME_RE })!;
  const kind = (s(body, "kind", "kind") ?? "unknown") as ControllerStatus["kind"];
  if (!KINDS.includes(kind)) throw new WireError("kind", `kind must be one of ${KINDS.join(", ")}`);
  const selfHeal = body.self_heal;
  if (typeof selfHeal !== "boolean") throw new WireError("self_heal", "self_heal must be a boolean");
  const interval = body.reconcile_interval_seconds;
  if (typeof interval !== "number" || !Number.isFinite(interval) || interval <= 0 || interval > 86_400) {
    throw new WireError("reconcile_interval_seconds", "reconcile_interval_seconds must be a number 1..86400");
  }
  const health = (s(body, "health", "health") ?? "healthy") as ControllerStatus["health"];
  if (!HEALTH.includes(health)) throw new WireError("health", `health must be one of ${HEALTH.join(", ")}`);
  const revision = s(body, "revision", "revision", { max: 64, re: SHA_RE });
  const syncedAtMs = iso(body, "synced_at", "synced_at");

  let syncWindow: ControllerStatus["syncWindow"] = null;
  const w = body.sync_window as any;
  if (w !== undefined && w !== null) {
    if (typeof w !== "object" || Array.isArray(w) || typeof w.open !== "boolean") throw new WireError("sync_window", "sync_window must be {open: boolean, reason?, opens_at?}");
    const reason = s(w, "reason", "sync_window.reason", { max: 500 });
    const opensAtMs = iso(w, "opens_at", "sync_window.opens_at");
    syncWindow = { open: w.open, ...(reason ? { reason } : {}), ...(opensAtMs !== null ? { opensAtMs } : {}) };
  }
  const drift = arr(body, "drift", "drift").map((d, i) => ({
    objectRef: s(d, "object", `drift[${i}].object`, { required: true, max: 300 })!,
    field: s(d, "field", `drift[${i}].field`, { required: true, max: 500 })!,
    liveValue: scalar(d?.live_value ?? d?.liveValue ?? "", `drift[${i}].live_value`),
    gitValue: scalar(d?.git_value ?? d?.gitValue ?? "", `drift[${i}].git_value`),
  }));

  const status: ControllerStatus = {
    controller,
    repositoryId,
    branch,
    revision,
    syncedAtMs,
    // The platform's receipt time: a controller's own clock never makes a stale status look fresh.
    reportedAtMs: receivedAtMs,
    kind,
    selfHeal,
    reconcileIntervalSeconds: interval,
    syncWindow,
    health,
    drift,
  };

  const r = body.report as any;
  if (r === undefined || r === null) return { status, report: null };
  if (typeof r !== "object" || Array.isArray(r)) throw new WireError("report", "report must be an object");
  const reportId = s(r, "report_id", "report.report_id", { required: true, max: 300 })!;
  const trigger = (s(r, "trigger", "report.trigger", { required: true }) ?? "") as ControllerSyncReport["trigger"];
  if (!TRIGGERS.includes(trigger)) throw new WireError("report.trigger", `report.trigger must be one of ${TRIGGERS.join(", ")}`);
  const reportRevision = s(r, "revision", "report.revision", { max: 64, re: SHA_RE }) ?? revision;
  if (!reportRevision) throw new WireError("revision", "a report needs the revision it applied (revision or report.revision)");
  const reportSyncedAt = iso(r, "synced_at", "report.synced_at") ?? syncedAtMs ?? receivedAtMs;
  const changed = arr(r, "changed", "report.changed").map((c, i) => ({
    objectRef: s(c, "object", `report.changed[${i}].object`, { required: true, max: 300 })!,
    path: s(c, "path", `report.changed[${i}].path`, { required: true, max: 512 })!,
    field: s(c, "field", `report.changed[${i}].field`, { required: true, max: 500 })!,
    from: scalar(c?.from ?? "", `report.changed[${i}].from`),
    to: scalar(c?.to ?? "", `report.changed[${i}].to`),
    commitSha: s(c, "commit", `report.changed[${i}].commit`, { max: 64, re: SHA_RE }) ?? reportRevision,
  }));
  const objects = arr(r, "objects", "report.objects").map((o, i) => {
    const f = o?.fields;
    if (!f || typeof f !== "object" || Array.isArray(f)) throw new WireError(`report.objects[${i}].fields`, `report.objects[${i}].fields must be an object of flattened field → value`);
    const keys = Object.keys(f);
    if (keys.length > MAX_ITEMS) throw new WireError(`report.objects[${i}].fields`, "too many fields");
    return {
      objectRef: s(o, "object", `report.objects[${i}].object`, { required: true, max: 300 })!,
      path: s(o, "path", `report.objects[${i}].path`, { required: true, max: 512 })!,
      fields: Object.fromEntries(keys.map((k) => [k, scalar(f[k], `report.objects[${i}].fields.${k}`)])),
    };
  });
  const selfHealReverts = arr(r, "self_heal_reverts", "report.self_heal_reverts").map((x, i) => ({
    objectRef: s(x, "object", `report.self_heal_reverts[${i}].object`, { required: true, max: 300 })!,
    field: s(x, "field", `report.self_heal_reverts[${i}].field`, { required: true, max: 500 })!,
    liveValue: scalar(x?.live_value ?? x?.liveValue ?? "", `report.self_heal_reverts[${i}].live_value`),
    gitValue: scalar(x?.git_value ?? x?.gitValue ?? "", `report.self_heal_reverts[${i}].git_value`),
    ...(typeof x?.reverted_revision_id === "string" ? { revertedRevisionId: x.reverted_revision_id.slice(0, 200) } : {}),
    ...(typeof x?.author === "string" ? { author: x.author.slice(0, 200) } : {}),
  }));
  return {
    status,
    report: { reportId, controller, repositoryId, branch, revision: reportRevision, syncedAtMs: reportSyncedAt, trigger, changed, objects, selfHealReverts },
  };
}

/** A controller is stale when it has not reported for 3 reconcile intervals (at least 30 s). */
export function controllerStale(s: Pick<ControllerStatus, "reportedAtMs" | "reconcileIntervalSeconds">, nowMs: number): boolean {
  return nowMs - s.reportedAtMs > Math.max(30_000, 3 * s.reconcileIntervalSeconds * 1000);
}

/** Who the platform acts as in Git: a self-heal revert naming it is alert 3 (a controller reverted a platform action). */
const PLATFORM_AUTHORS = /cha-bagan-ops|ops@cha-bagan\.local|platform/i;

/** POST /api/gitops/controllers/status. Auth is checked by the route (liveAuth). */
export async function ingestControllerReport(ctx: IncidentCtx, body: Record<string, unknown> | null, onSelfHealRevert?: (objectRef: string, controller: string) => void): Promise<Response> {
  if (!body) return apiError(422, "FIELD_REQUIRED", "A controller status body is required", '{"controller": "demo-mesh-sync", "repository": "local/demo-mesh-mesh", "branch": "main", ...}');
  assertKnownFields(body, STATUS_FIELDS);
  let parsed: ReturnType<typeof parseControllerReport>;
  try {
    parsed = parseControllerReport(body, Date.now());
  } catch (e) {
    if (e instanceof WireError) return apiError(422, "INVALID_FIELD", e.message, "See demo-mesh/runtime/PROTOCOL.md, GitOps mode, for the status wire format", { field: e.field });
    throw e;
  }
  const { status, report } = parsed;
  await ctx.gitops.upsertControllerStatus(status);
  let duplicate = false;
  if (report) duplicate = (await ctx.gitops.appendSyncReport(report)).duplicate;
  const connection = await ctx.gitops.enabledConnectionFor(status.repositoryId);
  const matchedConnection = connection && connection.targetBranch === status.branch ? connection.id : null;
  // Wake every remediation of this repo/branch that waits on the controller, so a sync is confirmed within one driver
  // tick rather than at its next scheduled check.
  let woken = 0;
  if (matchedConnection) woken = await ctx.gitops.wake({ repositoryId: status.repositoryId, branch: status.branch, states: ["awaiting_sync", "synced", "sync_timeout"] });
  if (report && !duplicate) {
    for (const r of report.selfHealReverts) {
      if (r.author && PLATFORM_AUTHORS.test(r.author)) onSelfHealRevert?.(r.objectRef, status.controller);
    }
    if (report.selfHealReverts.length || report.trigger !== "interval") {
      await ctx.audit.append({
        entityId: `gitops:${status.controller}`,
        eventType: report.trigger === "self_heal" ? "gitops_self_heal" : "gitops_controller_sync",
        actor: status.controller,
        payload: {
          repository: status.repositoryId,
          branch: status.branch,
          revision: report.revision,
          trigger: report.trigger,
          changed: report.changed.slice(0, 50),
          selfHealReverts: report.selfHealReverts.slice(0, 50),
          reportId: report.reportId,
        },
      });
    }
  }
  return Response.json({ accepted: true, duplicate, matchedConnection, woken });
}

/**
 * Health as of now: the reported health while reports are fresh; "unknown" once the controller is stale (its last
 * "healthy" says nothing about the present). `health` keeps the last reported value.
 */
export function controllerHealthNow(s: Pick<ControllerStatus, "health" | "reportedAtMs" | "reconcileIntervalSeconds">, nowMs: number): ControllerStatus["health"] | "unknown" {
  return controllerStale(s, nowMs) ? "unknown" : s.health;
}

/** GET /api/gitops/controllers: every controller's last status, with the stale flag and its health as of now. */
export async function listControllers(ctx: IncidentCtx): Promise<Response> {
  const now = Date.now();
  const rows = await ctx.gitops.listControllerStatus();
  return Response.json({
    count: rows.length,
    controllers: rows.map((c) => ({
      ...c,
      stale: controllerStale(c, now),
      healthNow: controllerHealthNow(c, now),
      ageS: Math.round((now - c.reportedAtMs) / 100) / 10,
    })),
  });
}
