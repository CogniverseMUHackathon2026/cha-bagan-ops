// Sync confirmation (R11 "sync confirmed", errata 9-11): a merge is only "synced" when the controller reports the
// merge SHA (or a descendant) AND the target object's fields carry the expected values. Pure.
import { ABSENT, type FieldChange } from "./patch";

export interface ControllerStatus {
  controller: string;
  repositoryId: string;
  branch: string;
  revision: string | null;
  syncedAtMs: number | null;
  reportedAtMs: number;
  kind: "argocd" | "flux" | "unknown";
  selfHeal: boolean;
  reconcileIntervalSeconds: number;
  syncWindow: { open: boolean; reason?: string; opensAtMs?: number } | null;
  health: "healthy" | "degraded" | "error";
  drift: { objectRef: string; field: string; liveValue: string; gitValue: string }[];
}

export interface ControllerSyncReport {
  reportId: string;
  controller: string;
  repositoryId: string;
  branch: string;
  revision: string;
  syncedAtMs: number;
  trigger: "new_revision" | "self_heal" | "interval";
  changed: { objectRef: string; path: string; field: string; from: string; to: string; commitSha: string }[];
  /** Flattened state of every touched object. */
  objects: { objectRef: string; path: string; fields: Record<string, string> }[];
  selfHealReverts: { objectRef: string; field: string; liveValue: string; gitValue: string; revertedRevisionId?: string; author?: string }[];
}

export type SyncVerdict =
  | { kind: "confirmed"; revision: string; syncedAtMs: number; fields: { field: string; value: string }[] }
  | { kind: "pending"; reason: "not_reported" | "older_revision" | "fields_not_applied" }
  | { kind: "window_closed"; opensAtMs?: number; reason?: string }
  | { kind: "controller_stale"; lastHeardMs: number | null }
  | { kind: "regressed"; field: string; value: string; revision: string; trigger: string };

const fieldsOf = (r: ControllerSyncReport, objectRef: string) => r.objects.find((o) => o.objectRef === objectRef)?.fields;
const valueOf = (fields: Record<string, string>, field: string) => fields[field] ?? ABSENT;
const matches = (fields: Record<string, string>, changes: FieldChange[]) => changes.every((c) => valueOf(fields, c.field) === c.to);
const byTime = (a: ControllerSyncReport, b: ControllerSyncReport) => a.syncedAtMs - b.syncedAtMs;

/**
 * `ancestry[rev] === true` iff the merge SHA is an ancestor of (or equal to) `rev`. A revision equal to the merge SHA
 * counts as a descendant even when absent from the map; any other missing key counts as "not a descendant".
 *
 * Confirmed only when a report for the merge SHA or a descendant carries the object with EVERY changed field at its
 * `to` value ("(absent)" = missing). A later report that moved a field away again is a regression, not a sync.
 * Precedence: confirmed / regressed → controller_stale → window_closed → pending.
 */
export function confirmSync(i: {
  mergeSha: string;
  mergedAtMs: number;
  objectRef: string;
  changes: FieldChange[];
  status: ControllerStatus | null;
  reports: ControllerSyncReport[];
  ancestry: Record<string, boolean>;
  nowMs: number;
  staleAfterMs: number;
}): SyncVerdict {
  const descends = (rev: string | null | undefined) => !!rev && (rev === i.mergeSha || i.ancestry[rev] === true);
  const relevant = i.reports.filter((r) => descends(r.revision) && fieldsOf(r, i.objectRef)).sort(byTime);
  const first = findConfirmation(i);
  if (first) {
    const regression = detectRegression({ objectRef: i.objectRef, changes: i.changes, confirmed: first, reports: i.reports });
    if (regression) return regression;
    return { kind: "confirmed", ...first };
  }
  const st = i.status;
  if (!st || i.nowMs - st.reportedAtMs > i.staleAfterMs) return { kind: "controller_stale", lastHeardMs: st ? st.reportedAtMs : null };
  if (st.syncWindow && !st.syncWindow.open) {
    return { kind: "window_closed", ...(st.syncWindow.opensAtMs !== undefined ? { opensAtMs: st.syncWindow.opensAtMs } : {}), ...(st.syncWindow.reason ? { reason: st.syncWindow.reason } : {}) };
  }
  if (relevant.length > 0 || descends(st.revision)) return { kind: "pending", reason: "fields_not_applied" };
  if (st.revision || i.reports.some((r) => r.syncedAtMs >= i.mergedAtMs)) return { kind: "pending", reason: "older_revision" };
  return { kind: "pending", reason: "not_reported" };
}

/** The earliest report for the merge SHA or a descendant whose object carries every target value (null if none). */
export function findConfirmation(i: { mergeSha: string; objectRef: string; changes: FieldChange[]; reports: ControllerSyncReport[]; ancestry: Record<string, boolean> }): {
  revision: string;
  syncedAtMs: number;
  fields: { field: string; value: string }[];
} | null {
  const descends = (rev: string) => rev === i.mergeSha || i.ancestry[rev] === true;
  const first = i.reports
    .filter((r) => descends(r.revision) && fieldsOf(r, i.objectRef))
    .sort(byTime)
    .find((r) => matches(fieldsOf(r, i.objectRef)!, i.changes));
  if (!first) return null;
  const fields = fieldsOf(first, i.objectRef)!;
  return { revision: first.revision, syncedAtMs: first.syncedAtMs, fields: i.changes.map((c) => ({ field: c.field, value: valueOf(fields, c.field) })) };
}

/**
 * After confirmation: the first later report (any revision, any trigger: a later commit, a Flux re-apply of other
 * Git state, a self-heal) that shows a changed field away from its fix value. Sticky: a flap counts as regressed.
 */
export function detectRegression(i: {
  objectRef: string;
  changes: FieldChange[];
  confirmed: { revision: string; syncedAtMs: number };
  reports: ControllerSyncReport[];
}): Extract<SyncVerdict, { kind: "regressed" }> | null {
  const later = i.reports
    .filter((r) => r.syncedAtMs > i.confirmed.syncedAtMs || (r.syncedAtMs === i.confirmed.syncedAtMs && r.revision !== i.confirmed.revision))
    .sort(byTime);
  for (const r of later) {
    const fields = fieldsOf(r, i.objectRef);
    if (!fields) continue;
    for (const c of i.changes) {
      const v = valueOf(fields, c.field);
      if (v !== c.to) return { kind: "regressed", field: c.field, value: v, revision: r.revision, trigger: r.trigger };
    }
  }
  return null;
}

/**
 * Self-heal flap (spec 167-169, errata 9): the controller reverted out-of-band changes of the same object field
 * repeatedly. `backoffGrowing` is true when the gaps between reverts grow (Argo-style backoff), else a fixed-period flap.
 */
export function detectSelfHealFlap(i: { objectRef: string; reports: ControllerSyncReport[]; sinceMs: number; minReverts?: number }): {
  objectRef: string;
  field: string;
  controller: string;
  reverts: number;
  atMs: number[];
  backoffGrowing: boolean;
  authors: string[];
} | null {
  const min = i.minReverts ?? 2;
  const byField = new Map<string, { at: number[]; controller: string; authors: Set<string> }>();
  for (const r of [...i.reports].sort(byTime)) {
    if (r.syncedAtMs < i.sinceMs) continue;
    for (const s of r.selfHealReverts) {
      if (s.objectRef !== i.objectRef) continue;
      const e = byField.get(s.field) ?? { at: [], controller: r.controller, authors: new Set<string>() };
      e.at.push(r.syncedAtMs);
      if (s.author) e.authors.add(s.author);
      byField.set(s.field, e);
    }
  }
  let best: ReturnType<typeof detectSelfHealFlap> = null;
  for (const [field, e] of byField) {
    if (e.at.length < min) continue;
    const gaps = e.at.slice(1).map((t, k) => t - e.at[k]);
    const backoffGrowing = gaps.length >= 2 && gaps.every((g, k) => k === 0 || g > gaps[k - 1]);
    if (!best || e.at.length > best.reverts) best = { objectRef: i.objectRef, field, controller: e.controller, reverts: e.at.length, atMs: e.at, backoffGrowing, authors: [...e.authors] };
  }
  return best;
}

/** Map the controller wire JSON (POST /api/gitops/controllers/status, §7) onto the core types. Null + reason when malformed. */
export function controllerStatusFromWire(raw: unknown, receivedAtMs: number):
  | { ok: true; status: ControllerStatus; report: ControllerSyncReport | null }
  | { ok: false; message: string } {
  if (!raw || typeof raw !== "object") return { ok: false, message: "body must be a JSON object" };
  const o = raw as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" ? v : null);
  const ms = (v: unknown) => {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v !== "string") return null;
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  };
  const controller = s(o.controller);
  const repositoryId = s(o.repository) ?? s(o.repository_id);
  const branch = s(o.branch);
  if (!controller || !repositoryId || !branch) return { ok: false, message: "controller, repository and branch are required" };
  const kind = o.kind === "argocd" || o.kind === "flux" ? o.kind : "unknown";
  const w = o.sync_window && typeof o.sync_window === "object" ? (o.sync_window as Record<string, unknown>) : null;
  const opensAt = w ? ms(w.opens_at) : null;
  const health = o.health === "degraded" || o.health === "error" ? o.health : "healthy";
  const interval = typeof o.reconcile_interval_seconds === "number" && o.reconcile_interval_seconds > 0 ? o.reconcile_interval_seconds : 30;
  const drift = Array.isArray(o.drift)
    ? (o.drift as Record<string, unknown>[]).filter((d) => d && typeof d === "object").map((d) => ({
        objectRef: String(d.object ?? d.objectRef ?? ""),
        field: String(d.field ?? ""),
        liveValue: String(d.live ?? d.liveValue ?? d.live_value ?? ""),
        gitValue: String(d.git ?? d.gitValue ?? d.git_value ?? ""),
      }))
    : [];
  const status: ControllerStatus = {
    controller,
    repositoryId,
    branch,
    revision: s(o.revision),
    syncedAtMs: ms(o.synced_at),
    reportedAtMs: receivedAtMs,
    kind,
    selfHeal: o.self_heal === true,
    reconcileIntervalSeconds: interval,
    syncWindow: w ? { open: w.open !== false, ...(s(w.reason) ? { reason: s(w.reason)! } : {}), ...(opensAt !== null ? { opensAtMs: opensAt } : {}) } : null,
    health,
    drift,
  };
  let report: ControllerSyncReport | null = null;
  const r = o.report && typeof o.report === "object" ? (o.report as Record<string, unknown>) : null;
  if (r) {
    const reportId = s(r.report_id);
    const revision = s(r.revision) ?? status.revision;
    const syncedAtMs = ms(r.synced_at) ?? status.syncedAtMs ?? receivedAtMs;
    if (!reportId || !revision) return { ok: false, message: "report.report_id and a revision are required" };
    const trig = r.trigger === "self_heal" || r.trigger === "interval" ? r.trigger : "new_revision";
    const arr = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]).filter((x) => x && typeof x === "object") : []);
    report = {
      reportId,
      controller,
      repositoryId,
      branch,
      revision,
      syncedAtMs,
      trigger: trig,
      changed: arr(r.changed).map((c) => ({
        objectRef: String(c.object ?? c.objectRef ?? ""),
        path: String(c.path ?? ""),
        field: String(c.field ?? ""),
        from: String(c.from ?? ABSENT),
        to: String(c.to ?? ABSENT),
        commitSha: String(c.commit ?? c.commitSha ?? revision),
      })),
      objects: arr(r.objects).map((x) => ({
        objectRef: String(x.object ?? x.objectRef ?? ""),
        path: String(x.path ?? ""),
        fields: Object.fromEntries(Object.entries((x.fields as Record<string, unknown>) ?? {}).map(([k, v]) => [k, String(v)])),
      })),
      selfHealReverts: arr(r.self_heal_reverts ?? r.selfHealReverts).map((x) => ({
        objectRef: String(x.object ?? x.objectRef ?? ""),
        field: String(x.field ?? ""),
        liveValue: String(x.live ?? x.liveValue ?? x.live_value ?? ""),
        gitValue: String(x.git ?? x.gitValue ?? x.git_value ?? ""),
        ...(s(x.reverted_revision_id ?? x.revertedRevisionId) ? { revertedRevisionId: s(x.reverted_revision_id ?? x.revertedRevisionId)! } : {}),
        ...(s(x.author) ? { author: s(x.author)! } : {}),
      })),
    };
  }
  return { ok: true, status, report };
}
