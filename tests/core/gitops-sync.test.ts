// Sync confirmation (design §5): merge SHA or a descendant AND the target fields; older revisions, stale controller,
// closed sync window, regression after a Flux-style re-apply or a later commit, self-heal flap, wire mapping.

import { describe, expect, it } from "vitest";
import {
  ABSENT,
  confirmSync,
  controllerStatusFromWire,
  detectRegression,
  detectSelfHealFlap,
  type ControllerStatus,
  type ControllerSyncReport,
  type FieldChange,
} from "@ops/core";

const OBJ = "DestinationRule/ledger-service";
const FIELD = "trafficPolicy.connectionPool.tcp.maxConnections";
const CHANGES: FieldChange[] = [{ field: FIELD, from: "20", to: "200" }];
const MERGE = "m".repeat(40);
const CHILD = "n".repeat(40);
const OLD = "o".repeat(40);
const T = Date.parse("2026-12-05T03:00:00Z");
let seq = 0;

const status = (over: Partial<ControllerStatus> = {}): ControllerStatus => ({
  controller: "sync-test",
  repositoryId: "local/mesh-test",
  branch: "main",
  revision: MERGE,
  syncedAtMs: T + 5_000,
  reportedAtMs: T + 5_000,
  kind: "argocd",
  selfHeal: true,
  reconcileIntervalSeconds: 10,
  syncWindow: { open: true },
  health: "healthy",
  drift: [],
  ...over,
});
const report = (revision: string, fields: Record<string, string>, at: number, trigger: ControllerSyncReport["trigger"] = "new_revision", over: Partial<ControllerSyncReport> = {}): ControllerSyncReport => ({
  reportId: `r${++seq}`,
  controller: "sync-test",
  repositoryId: "local/mesh-test",
  branch: "main",
  revision,
  syncedAtMs: at,
  trigger,
  changed: [],
  objects: [{ objectRef: OBJ, path: "destinationrules/ledger-service.json", fields }],
  selfHealReverts: [],
  ...over,
});
const base = { mergeSha: MERGE, mergedAtMs: T, objectRef: OBJ, changes: CHANGES, nowMs: T + 10_000, staleAfterMs: 30_000 };

describe("confirmSync", () => {
  it("confirmed: the merge SHA with every field at its target value", () => {
    const v = confirmSync({ ...base, status: status(), reports: [report(MERGE, { [FIELD]: "200" }, T + 5_000)], ancestry: {} });
    expect(v).toEqual({ kind: "confirmed", revision: MERGE, syncedAtMs: T + 5_000, fields: [{ field: FIELD, value: "200" }] });
  });

  it("confirmed: a descendant revision (ancestry) counts", () => {
    const v = confirmSync({ ...base, status: status({ revision: CHILD }), reports: [report(CHILD, { [FIELD]: "200" }, T + 6_000)], ancestry: { [CHILD]: true } });
    expect(v.kind).toBe("confirmed");
  });

  it("an older revision (not a descendant) never confirms, even with the right value", () => {
    const v = confirmSync({ ...base, status: status({ revision: OLD }), reports: [report(OLD, { [FIELD]: "200" }, T + 6_000)], ancestry: { [OLD]: false } });
    expect(v).toEqual({ kind: "pending", reason: "older_revision" });
  });

  it("the right revision with the fields not applied is pending (fields_not_applied)", () => {
    const v = confirmSync({ ...base, status: status(), reports: [report(MERGE, { [FIELD]: "20" }, T + 5_000)], ancestry: {} });
    expect(v).toEqual({ kind: "pending", reason: "fields_not_applied" });
  });

  it("nothing reported since the merge → not_reported", () => {
    const v = confirmSync({ ...base, status: status({ revision: null, syncedAtMs: null }), reports: [], ancestry: {} });
    expect(v).toEqual({ kind: "pending", reason: "not_reported" });
  });

  it("a stale or absent controller → controller_stale", () => {
    expect(confirmSync({ ...base, status: status({ reportedAtMs: T - 60_000 }), reports: [], ancestry: {} })).toEqual({ kind: "controller_stale", lastHeardMs: T - 60_000 });
    expect(confirmSync({ ...base, status: null, reports: [], ancestry: {} })).toEqual({ kind: "controller_stale", lastHeardMs: null });
  });

  it("a closed sync window is recognised with its opening time", () => {
    const v = confirmSync({ ...base, status: status({ revision: OLD, syncWindow: { open: false, reason: "freeze", opensAtMs: T + 3_600_000 } }), reports: [], ancestry: {} });
    expect(v).toEqual({ kind: "window_closed", opensAtMs: T + 3_600_000, reason: "freeze" });
  });

  it("an (absent) target is confirmed by the field missing", () => {
    const v = confirmSync({ ...base, changes: [{ field: "x.y", from: "1", to: ABSENT }], status: status(), reports: [report(MERGE, { [FIELD]: "20" }, T + 5_000)], ancestry: {} });
    expect(v.kind).toBe("confirmed");
  });

  it("confirmed and later moved away → regressed", () => {
    const v = confirmSync({ ...base, status: status(), reports: [report(MERGE, { [FIELD]: "200" }, T + 5_000), report(CHILD, { [FIELD]: "20" }, T + 8_000)], ancestry: { [CHILD]: true } });
    expect(v).toMatchObject({ kind: "regressed", field: FIELD, value: "20", revision: CHILD });
  });
});

describe("detectRegression", () => {
  const confirmed = { revision: MERGE, syncedAtMs: T + 5_000 };
  it("a Flux-style interval re-apply of an older value ~10 min later is a silent regression", () => {
    const r = detectRegression({ objectRef: OBJ, changes: CHANGES, confirmed, reports: [report(MERGE, { [FIELD]: "200" }, T + 5_000), report(OLD, { [FIELD]: "20" }, T + 10 * 60_000, "interval")] });
    expect(r).toEqual({ kind: "regressed", field: FIELD, value: "20", revision: OLD, trigger: "interval" });
  });
  it("a later commit that sets the field again is a regression", () => {
    const r = detectRegression({ objectRef: OBJ, changes: CHANGES, confirmed, reports: [report(CHILD, { [FIELD]: "50" }, T + 60_000)] });
    expect(r).toMatchObject({ field: FIELD, value: "50", trigger: "new_revision" });
  });
  it("later reports that keep the value, or touch other objects, are not", () => {
    const other = report(CHILD, {}, T + 60_000, "new_revision", { objects: [{ objectRef: "VirtualService/x", path: "p", fields: { a: "1" } }] });
    expect(detectRegression({ objectRef: OBJ, changes: CHANGES, confirmed, reports: [report(CHILD, { [FIELD]: "200" }, T + 60_000), other] })).toBeNull();
  });
  it("the confirming report itself never counts as a regression", () => {
    expect(detectRegression({ objectRef: OBJ, changes: CHANGES, confirmed, reports: [report(MERGE, { [FIELD]: "200" }, T + 5_000)] })).toBeNull();
  });
});

describe("detectSelfHealFlap (spec 167-169, errata 9)", () => {
  const revert = (at: number) =>
    report(MERGE, { [FIELD]: "20" }, at, "self_heal", { selfHealReverts: [{ objectRef: OBJ, field: FIELD, liveValue: "200", gitValue: "20", author: "ops-platform" }] });
  it("repeated self-heal reverts of the same field are a flap; growing gaps mean backoff", () => {
    const f = detectSelfHealFlap({ objectRef: OBJ, reports: [revert(T + 5_000), revert(T + 15_000), revert(T + 35_000)], sinceMs: T });
    expect(f).toMatchObject({ field: FIELD, reverts: 3, backoffGrowing: true, controller: "sync-test", authors: ["ops-platform"] });
  });
  it("one revert, or reverts before the window, is not a flap", () => {
    expect(detectSelfHealFlap({ objectRef: OBJ, reports: [revert(T + 5_000)], sinceMs: T })).toBeNull();
    expect(detectSelfHealFlap({ objectRef: OBJ, reports: [revert(T - 5_000), revert(T - 1_000)], sinceMs: T })).toBeNull();
  });
});

describe("controllerStatusFromWire (the §7 POST body)", () => {
  it("maps status and report 1:1 onto the core types", () => {
    const r = controllerStatusFromWire(
      {
        controller: "sync-test",
        repository: "local/mesh-test",
        branch: "main",
        kind: "flux",
        self_heal: false,
        reconcile_interval_seconds: 600,
        sync_window: { open: false, reason: "freeze", opens_at: "2026-12-05T04:00:00Z" },
        health: "healthy",
        revision: MERGE,
        synced_at: "2026-12-05T03:00:05Z",
        drift: [],
        report: {
          report_id: `sync-test:${MERGE}:1`,
          trigger: "new_revision",
          changed: [{ object: OBJ, path: "destinationrules/ledger-service.json", field: FIELD, from: "20", to: "200", commit: MERGE }],
          objects: [{ object: OBJ, path: "destinationrules/ledger-service.json", fields: { [FIELD]: "200" } }],
          self_heal_reverts: [],
        },
      },
      T + 6_000,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.status).toMatchObject({ kind: "flux", selfHeal: false, reconcileIntervalSeconds: 600, reportedAtMs: T + 6_000, syncWindow: { open: false, reason: "freeze", opensAtMs: Date.parse("2026-12-05T04:00:00Z") } });
    expect(r.report).toMatchObject({ revision: MERGE, syncedAtMs: Date.parse("2026-12-05T03:00:05Z"), changed: [{ objectRef: OBJ, commitSha: MERGE }], objects: [{ objectRef: OBJ, fields: { [FIELD]: "200" } }] });
  });
  it("a heartbeat without a report has report null; a malformed body is refused", () => {
    const r = controllerStatusFromWire({ controller: "c", repository: "r", branch: "main" }, T);
    expect(r.ok && r.report).toBeNull();
    expect(controllerStatusFromWire({ controller: "c" }, T).ok).toBe(false);
    expect(controllerStatusFromWire(null, T).ok).toBe(false);
  });
});
