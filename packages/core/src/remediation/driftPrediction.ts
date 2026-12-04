// R11 "a Flux-style 10-minute silent regression predicted" and "sync window recognised" (Section 18, Figure 10).
// A fix applied outside Git looks like recovery — until the GitOps controller next reconciles and re-applies the
// value Git still declares. Nothing new lands in Git, no alert names a change: the regression is silent. The same
// happens when a merged-but-not-yet-synced commit still carries the bad value. This module predicts WHEN the bad
// value comes back and warns BEFORE acting, so the fix goes through Git first.
//
// Controller semantics (errata #11: "30 s holds for Argo CD, not Flux"):
// - Flux (kustomize-controller / helm-controller): re-applies the whole Git state every `interval` (commonly 10 min)
//   and overwrites drift whether or not anyone calls it "self-heal". A self_heal=false flag does not protect a live fix.
// - Argo CD with selfHeal: reverts drift within seconds (~30 s here); the self-heal guard already refuses live patches.
// - Argo CD without selfHeal, automated sync: leaves drift alone until the NEXT Git revision is synced, which then
//   re-applies the whole object — including the bad value.
// - A closed sync window delays any Git fix until it opens; a pending revision syncs when it opens.
// Pure: no clock reads, no IO.

import type { ConfigRevision } from "../types";
import type { GitOpsFacts, LiveValue } from "../attribution/facts";
import type { Guard, GuardTrace, SafetyContext, SafetyVerdict } from "../safety/types";
import { DEFAULT_GUARDS } from "../safety/guards";
import type { ChangeChannel } from "./types";

export type RegressionRisk = "will_regress" | "may_regress" | "fix_delayed" | "none";

export interface RegressionTarget {
  kind: string;
  name: string;
  field: string;
  repository?: string;
  path?: string;
}

export interface RegressionPrediction {
  risk: RegressionRisk;
  controller: string | null;
  controllerKind: "flux" | "argocd" | "unknown" | null;
  managed: boolean;
  object: string;
  field: string;
  /** The value Git (HEAD of the synced branch) declares for the field. */
  gitValue: string | null;
  /** The value running in the cluster. */
  liveValue: string | null;
  /** The value the fix sets. */
  fixValue: string;
  /** When the bad value is predicted to come back (or the Git fix to land, for fix_delayed). */
  predictedAtMs: number | null;
  minutesUntil: number | null;
  /** True when the prediction is a latest-possible bound (last reconcile time unknown). */
  upperBound: boolean;
  /** A merged revision not yet applied that will (re)introduce a value other than the fix. */
  pendingRevisionId: string | null;
  reasons: string[];
  recommendation: string;
  /** Warn before acting: the action must not be presented as a fix on its own. */
  warnBeforeActing: boolean;
  evidence: string[];
}

export interface RegressionInput {
  gitops: GitOpsFacts | null;
  target: RegressionTarget;
  /** The value the remediation sets (e.g. the restored previousValue). */
  fixValue: string;
  /** How the fix reaches the cluster: live_cluster for a patch, git_pr for a Git change. */
  channel: ChangeChannel;
  revisions: ConfigRevision[];
  liveState?: LiveValue[];
  nowMs: number;
}

const DEFAULT_INTERVAL_S: Record<"flux" | "argocd" | "unknown", number> = { flux: 600, argocd: 180, unknown: 600 };
const ARGO_SELF_HEAL_S = 30;
const gitLike = (r: ConfigRevision) => r.source === "git" || r.source === "gitops";
const iso = (ms: number) => new Date(ms).toISOString();

export function gitopsControllerKind(g: GitOpsFacts): "flux" | "argocd" | "unknown" {
  if (g.kind === "flux" || g.kind === "argocd") return g.kind;
  if (/flux|kustomize-controller|helm-controller/i.test(g.controller)) return "flux";
  if (/argo/i.test(g.controller)) return "argocd";
  return "unknown";
}

function isManaged(g: GitOpsFacts, t: RegressionTarget): boolean {
  if (t.repository && g.repository && t.repository !== g.repository) return false;
  if (!t.path || g.managedPaths.length === 0) return !!t.repository && t.repository === g.repository;
  return g.managedPaths.some((p) => t.path!.startsWith(p));
}

export function predictSilentRegression(input: RegressionInput): RegressionPrediction {
  const { gitops: g, target: t, fixValue, nowMs } = input;
  const object = `${t.kind}/${t.name}`;
  const sameField = (r: ConfigRevision) => r.objectKind === t.kind && r.objectName === t.name && r.field === t.field;
  const git = input.revisions.filter((r) => gitLike(r) && sameField(r) && (!t.repository || r.repository === t.repository));
  // Git's value: newest merged revision of the field (pending or synced).
  const merged = git.filter((r) => (r.mergedAtMs ?? r.committedAtMs) <= nowMs).sort((a, b) => (b.mergedAtMs ?? b.committedAtMs) - (a.mergedAtMs ?? a.committedAtMs));
  const gitValue = merged[0]?.currentValue ?? null;
  const pending = merged.filter((r) => r.syncedAtMs === undefined || r.syncedAtMs > nowMs);
  const live = (input.liveState ?? []).find((l) => l.object === object && l.field === t.field);
  const liveValue = live?.value ?? null;
  const base = {
    controller: g?.controller ?? null,
    controllerKind: g ? gitopsControllerKind(g) : null,
    object,
    field: t.field,
    gitValue,
    liveValue,
    fixValue,
    upperBound: false,
    pendingRevisionId: null as string | null,
    evidence: [...(merged[0] ? [merged[0].id] : []), ...(live ? [`live:${object}#${t.field}`] : [])],
  };
  const none = (reason: string): RegressionPrediction => ({
    ...base,
    risk: "none",
    managed: !!g && isManaged(g, t),
    predictedAtMs: null,
    minutesUntil: null,
    reasons: [reason],
    recommendation: "No GitOps reconciliation threatens this fix.",
    warnBeforeActing: false,
  });
  if (!g) return none(`No GitOps controller manages ${object}.`);
  if (!isManaged(g, t)) return none(`${g.controller} does not manage ${t.repository ?? g.repository}/${t.path ?? object}.`);

  const kind = gitopsControllerKind(g);
  const interval = g.reconcileIntervalSeconds ?? DEFAULT_INTERVAL_S[kind];
  const windowClosed = !!g.syncWindow && /closed|deny|freeze/i.test(g.syncWindow);
  const opensAt = windowClosed ? g.syncWindowOpensAtMs ?? null : null;
  const nextReconcile = (): { at: number; upper: boolean } => {
    let at: number;
    let upper = false;
    if (g.lastReconcileAtMs !== undefined) {
      at = g.lastReconcileAtMs + interval * 1000;
      while (at <= nowMs) at += interval * 1000;
    } else {
      at = nowMs + interval * 1000;
      upper = true;
    }
    if (opensAt !== null && at < opensAt) at = opensAt;
    return { at, upper };
  };
  const result = (risk: RegressionRisk, at: number | null, upper: boolean, reasons: string[], recommendation: string, pendingId: string | null = null): RegressionPrediction => ({
    ...base,
    risk,
    managed: true,
    predictedAtMs: at,
    minutesUntil: at === null ? null : Math.max(0, Math.round(((at - nowMs) / 60_000) * 10) / 10),
    upperBound: upper,
    pendingRevisionId: pendingId,
    reasons,
    recommendation,
    warnBeforeActing: risk !== "none",
    evidence: [...base.evidence, ...(pendingId ? [pendingId] : [])],
  });
  const viaGit = `Change ${t.field} to ${fixValue} in ${g.repository}${t.path ? `/${t.path}` : ""} through a pull request first; then the controller applies the fix instead of undoing it.`;

  // 1. A merged revision the controller has not applied yet that carries a value other than the fix.
  const badPending = pending.find((r) => r.currentValue !== fixValue);
  if (badPending && input.channel !== "git_pr") {
    const n = nextReconcile();
    return result(
      "will_regress",
      n.at,
      n.upper,
      [
        `${badPending.id} (${badPending.commitSha}, merged ${iso(badPending.mergedAtMs ?? badPending.committedAtMs)}) sets ${t.field} = ${badPending.currentValue} and has not been applied yet.`,
        `${g.controller} will apply it at its next reconciliation${opensAt !== null ? ` (sync window opens ${iso(opensAt)})` : ""} — about ${iso(n.at)} — and silently reintroduce ${badPending.currentValue}.`,
      ],
      `Supersede ${badPending.commitSha} in Git (forward-fix on top of it) before ${iso(n.at)}; a live patch or an older fix would be overwritten.`,
      badPending.id,
    );
  }

  // 2. Git fix while a sync window is closed: recognised, not a regression, but the fix is delayed.
  if (input.channel === "git_pr" && windowClosed) {
    return result(
      "fix_delayed",
      opensAt,
      opensAt === null,
      [`Sync window for ${g.controller} is closed (${g.syncWindow}); a merged fix reaches the cluster only when it opens${opensAt !== null ? ` at ${iso(opensAt)}` : ""}.`],
      "Merge the fix now so it is the revision applied when the window opens; any live mitigation in the meantime will be overwritten at that moment.",
    );
  }
  if (input.channel === "git_pr") return none(`The fix goes through ${g.repository}; ${g.controller} will apply it rather than fight it.`);

  // 3. A live fix (or a live value already differing from Git) while Git still declares another value.
  const liveFix = input.channel === "live_cluster" || (liveValue !== null && liveValue === fixValue);
  if (!liveFix || gitValue === null || gitValue === fixValue) {
    return none(gitValue === fixValue ? `Git already declares ${t.field} = ${fixValue}.` : `No live fix differs from Git for ${t.field}.`);
  }
  if (kind === "flux") {
    const n = nextReconcile();
    return result(
      "will_regress",
      n.at,
      n.upper,
      [
        `${g.controller} is Flux-style: it re-applies ${g.repository} every ${Math.round(interval / 60)} min and overwrites drift${g.selfHeal ? "" : " — self_heal=false does not stop it"}.`,
        `Git still declares ${t.field} = ${gitValue}; the live fix sets ${fixValue}.`,
        `${n.upper ? "At the latest" : "At the next reconciliation"}, ${iso(n.at)}, ${gitValue} comes back without any new commit or change event: a silent regression ${n.upper ? `within ${Math.round(interval / 60)} min` : `in ${Math.round((n.at - nowMs) / 60_000)} min`}.`,
      ],
      viaGit,
    );
  }
  if (kind === "argocd" && g.selfHeal) {
    return result(
      "will_regress",
      nowMs + ARGO_SELF_HEAL_S * 1000,
      true,
      [`${g.controller} has self-heal on: it reverts drift on ${object} within ~${ARGO_SELF_HEAL_S} s.`, `Git still declares ${t.field} = ${gitValue}.`],
      viaGit,
    );
  }
  if (kind === "argocd" && g.autoSync !== false) {
    return result(
      "may_regress",
      null,
      false,
      [
        `${g.controller} leaves drift alone (self-heal off) but syncs every new Git revision automatically; the next sync of ${g.repository} re-applies ${object} with ${t.field} = ${gitValue}.`,
        "When that happens depends on the next merge to the repository, not on the clock: the fix can disappear with an unrelated commit.",
      ],
      viaGit,
    );
  }
  return none(`${g.controller} does not reconcile ${object} on its own (manual sync); the live value stays until someone syncs.`);
}

// ---------------------------------------------------------------------------------------------------------
// Guard: added to the chain without changing any existing guard (Section 19: "a new guard needs no change to existing ones").

/** GitOps ownership as the safety context carries it, plus the optional controller kind / last reconcile time. */
type OwnershipWithExtras = NonNullable<SafetyContext["gitops"]> & { kind?: "flux" | "argocd" | "unknown"; lastReconcileAtMs?: number };

export const silentRegressionGuard: Guard = {
  id: "silent_regression",
  name: "GitOps silent-regression prediction",
  check(ctx: SafetyContext, _prior: GuardTrace[]): SafetyVerdict {
    void _prior;
    const g = ctx.gitops as OwnershipWithExtras | null | undefined;
    const t = ctx.action.target;
    if (!g || !t || ctx.action.channel !== "live_cluster") return { outcome: "pass", reason: "No live change to a GitOps-managed object" };
    const facts: GitOpsFacts = {
      controller: g.controller,
      repository: g.repository,
      selfHeal: g.selfHeal,
      reconcileIntervalSeconds: g.reconcileIntervalSeconds,
      managedPaths: g.managedPaths,
      syncWindow: g.syncWindow && !g.syncWindow.open ? `closed${g.syncWindow.reason ? `: ${g.syncWindow.reason}` : ""}` : null,
      kind: g.kind,
      lastReconcileAtMs: g.lastReconcileAtMs,
      syncWindowOpensAtMs: g.syncWindow?.opensAtMs,
    };
    const to = String(ctx.action.args.to ?? "");
    const p = predictSilentRegression({
      gitops: facts,
      target: { kind: t.kind, name: t.name, field: t.field ?? "", repository: t.repository, path: t.path },
      fixValue: to,
      channel: "live_cluster",
      revisions: ctx.targetRevision ? [ctx.targetRevision] : [],
      nowMs: ctx.nowMs,
    });
    // Argo CD self-heal is the self_heal guard's refusal; this guard covers what that guard lets through.
    if (p.risk === "none" || (p.controllerKind === "argocd" && g.selfHeal)) return { outcome: "pass", reason: p.reasons[0] ?? "No regression predicted" };
    return {
      outcome: "hold",
      reason: `Silent regression predicted: ${p.reasons.join(" ")} ${p.recommendation}`,
      facts: {
        controller: g.controller,
        risk: p.risk,
        ...(p.predictedAtMs !== null ? { predictedAt: new Date(p.predictedAtMs).toISOString(), minutesUntil: p.minutesUntil ?? 0 } : {}),
      },
    };
  },
};

/** The default chain with the silent-regression guard placed right after the sync-window guard. */
export function guardsWithRegressionPrediction(guards: Guard[] = DEFAULT_GUARDS): Guard[] {
  if (guards.some((g) => g.id === silentRegressionGuard.id)) return guards;
  const i = guards.findIndex((g) => g.id === "sync_window");
  const out = [...guards];
  out.splice(i >= 0 ? i + 1 : out.length - 1, 0, silentRegressionGuard);
  return out;
}
