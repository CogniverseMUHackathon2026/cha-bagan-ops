// The eight guards, in the Section 19 order, then the Section 20 per-hour executed-action budget. Each one names
// itself and the facts behind its verdict.
// To add a guard, write one more Guard and put it in the array: no existing guard changes.

import type { Guard, SafetyVerdict, SafetyContext } from "./types";

const pass = (reason: string, facts?: SafetyVerdict["facts"]): SafetyVerdict => ({ outcome: "pass", reason, facts });
const hold = (reason: string, facts?: SafetyVerdict["facts"]): SafetyVerdict => ({ outcome: "hold", reason, facts });
const block = (reason: string, escalate: boolean, facts?: SafetyVerdict["facts"]): SafetyVerdict => ({
  outcome: "block",
  reason,
  escalate,
  facts,
});

/** Why escalate-level actions pass every guard. */
export const ESCALATION_EXEMPT_REASON = "escalation changes no system; always allowed, even with the kill switch";

/**
 * Handing an incident to a human (action level "escalate") changes no system, so no guard may refuse or hold
 * it: not the kill switch, not L0, not an approval wait. Every guard below is wrapped with this exemption;
 * every other action is checked exactly as before.
 */
function exemptEscalation(g: Guard): Guard {
  return {
    ...g,
    check(ctx, prior) {
      if (ctx.action.level === "escalate") return pass(ESCALATION_EXEMPT_REASON, { escalationExempt: true });
      return g.check(ctx, prior);
    },
  };
}

const minutes = (ms: number) => Math.max(0, Math.floor(ms / 60_000));
const objectName = (ctx: SafetyContext) =>
  ctx.targetRevision
    ? `${ctx.targetRevision.objectKind}/${ctx.targetRevision.objectName}`
    : ctx.action.target
      ? `${ctx.action.target.kind}/${ctx.action.target.name}`
      : "the target";

/** Most recent moment a human touched the change: latest of commit, merge and sync times (errata #10). */
function lastTouchMs(ctx: SafetyContext): { ms: number; which: string } | null {
  const r = ctx.targetRevision;
  if (!r) return null;
  const cands: [number | undefined, string][] = [
    [r.committedAtMs, "committed"],
    [r.mergedAtMs, "merged"],
    [r.syncedAtMs, "synced"],
  ];
  let best: { ms: number; which: string } | null = null;
  for (const [ms, which] of cands) if (ms !== undefined && (!best || ms > best.ms)) best = { ms, which };
  return best;
}

export const humanRecencyGuard: Guard = exemptEscalation({
  id: "human_recency",
  name: "Recent human change",
  check(ctx) {
    const r = ctx.targetRevision;
    if (!r) return pass("No configuration change is being undone");
    const touch = lastTouchMs(ctx)!;
    const age = minutes(ctx.nowMs - r.committedAtMs);
    const limit = ctx.policy.humanRecencyMinutes;
    const humans = [r.authorKind === "human" ? r.author : null, r.mergedBy && !/\[bot\]|-bot$|^bot/.test(r.mergedBy) ? r.mergedBy : null]
      .filter(Boolean)
      .join(", merged by ");
    if (r.authorKind !== "human") {
      return pass(`${objectName(ctx)} was last changed by ${r.authorKind} "${r.author}" ${age} min ago`, { author: r.author, ageMinutes: age });
    }
    const sinceTouch = minutes(ctx.nowMs - touch.ms);
    if (ctx.nowMs - r.committedAtMs < limit * 60_000 || ctx.nowMs - touch.ms < limit * 60_000) {
      return hold(
        `${humans} changed ${objectName(ctx)} (${r.field}: ${r.previousValue} → ${r.currentValue}) ${age} min ago, ` +
          `${touch.which} ${sinceTouch} min ago (< ${limit} min). A human owns this change: propose and wait.`,
        { author: r.author, ageMinutes: age, limitMinutes: limit, commit: r.commitSha },
      );
    }
    return pass(`${r.author} changed ${objectName(ctx)} ${age} min ago (≥ ${limit} min)`, { author: r.author, ageMinutes: age });
  },
});

export const emergencyGuard: Guard = exemptEscalation({
  id: "emergency",
  name: "Declared emergency",
  check(ctx) {
    const r = ctx.targetRevision;
    if (!r) return pass("No configuration change is being undone");
    let pattern: RegExp;
    try {
      pattern = new RegExp(ctx.policy.emergencyPattern);
    } catch {
      return block(`Emergency pattern "${ctx.policy.emergencyPattern}" is not a valid expression; failing closed`, true);
    }
    const record = r.changeRecordId ? ctx.changeRecords?.find((c) => c.id === r.changeRecordId) : undefined;
    const openEmergency = record && record.type === "emergency" && record.status === "open";
    const matches = pattern.test(r.message);
    if (matches || r.isEmergency || openEmergency) {
      const why = [
        matches ? `commit ${r.commitSha} message "${r.message}" matches ${ctx.policy.emergencyPattern}` : null,
        r.isEmergency && !matches ? `revision ${r.id} is flagged as an emergency change` : null,
        openEmergency ? `emergency change record ${record!.id} is open` : null,
      ]
        .filter(Boolean)
        .join("; ");
      return hold(`${why}. Deliberate mitigation by ${r.author}: never auto-reverted.`, {
        author: r.author,
        commit: r.commitSha,
        changeRecord: record?.id ?? "",
      });
    }
    if (/\b(hotfix|mitigat|freeze|incident)\b/i.test(r.message)) {
      return pass(
        `Message "${r.message}" hints at intent but does not match the declared pattern ${ctx.policy.emergencyPattern}; read as evidence, not as a declaration`,
        { ambiguousIntent: true },
      );
    }
    return pass(`No emergency declaration on ${r.commitSha}`);
  },
});

/**
 * What the self-heal guard needs and does not have, or null when it can decide. Ownership never looked up, or a
 * controller whose self-heal setting is unknown, leaves the guard unable to decide. With self-heal on, a record
 * without managed paths or repository, or a live-cluster patch without a target or manifest path, leaves "is this
 * object managed?" unanswerable. With self-heal off nothing fights the change, so the paths cannot change the answer.
 * Mesh-runtime steps carry no manifest path by design (they are not manifest writes).
 */
function missingOwnershipData(g: SafetyContext["gitops"], t: SafetyContext["action"]["target"], channel: string): string | null {
  if (g === undefined) return "GitOps ownership data is missing";
  if (!g) return null;
  if (typeof g.selfHeal !== "boolean") return `${g.controller}'s self-heal setting is missing`;
  if (!g.selfHeal) return null;
  if (!Array.isArray(g.managedPaths) || g.managedPaths.length === 0) return `${g.controller}'s managed paths are missing`;
  if (t?.repository && !g.repository) return `${g.controller}'s repository is missing`;
  if (channel === "live_cluster" && !t) return "the action names no target object";
  if (channel === "live_cluster" && !t!.path) return "the target's manifest path is missing";
  return null;
}

export const selfHealGuard: Guard = exemptEscalation({
  id: "self_heal",
  name: "Self-healing controller ownership",
  check(ctx) {
    const g = ctx.gitops;
    const t = ctx.action.target;
    // `null` is a known answer (no controller owns anything here); `undefined` means ownership was never looked up.
    if (g === null) return pass("No GitOps controller owns the target");
    const missing = missingOwnershipData(g, t, ctx.action.channel);
    if (missing) {
      // A Git pull request goes through the controller's own source of truth: it is synced, never fought.
      if (ctx.action.channel === "git_pr") return pass(`Change goes through Git as a pull request; it is synced, not fought (${missing})`);
      return block(
        `Cannot establish whether a self-healing controller owns ${t ? `${t.kind}/${t.name}` : "the target"}: ${missing}. ` +
          `Failing closed: an out-of-band change to a controller-owned object would be reverted and flap. Remediate through Git or have a human confirm ownership.`,
        true,
        { ownershipUnknown: true },
      );
    }
    if (!g || !t) return pass("No GitOps controller owns the target");
    const sameRepo = !t.repository || t.repository === g.repository;
    const managed = sameRepo && !!t.path && g.managedPaths.some((p) => t.path!.startsWith(p));
    if (!managed) return pass(`${g.controller} does not manage ${t.path ?? objectName(ctx)}`);
    if (ctx.action.channel === "git_pr") {
      return pass(`Change goes through ${g.repository} as a pull request; ${g.controller} will sync it, not fight it`, {
        controller: g.controller,
      });
    }
    if (!g.selfHeal) {
      return pass(`${g.controller} manages ${t.path} but self-heal is off; an out-of-band change will drift until the next sync`, {
        controller: g.controller,
      });
    }
    const every = g.reconcileIntervalSeconds ?? 30;
    return block(
      `${g.controller} has self-heal on ${g.repository}/${t.path} and re-applies Git every ~${every} s. ` +
        `Applying ${ctx.action.title} to the live cluster would be reverted and flap. Refusing: two controllers would contend for ${t.kind}/${t.name}. ` +
        `Remediate through Git instead.`,
      true,
      { controller: g.controller, path: `${g.repository}/${t.path}`, reconcileSeconds: every },
    );
  },
});

export const syncWindowGuard: Guard = exemptEscalation({
  id: "sync_window",
  name: "Sync window",
  check(ctx) {
    const w = ctx.gitops?.syncWindow;
    if (!w || w.open) return pass("No closed sync window applies");
    if (ctx.action.channel !== "git_pr") return pass("Action does not depend on a GitOps sync");
    return hold(
      `Sync window for ${ctx.gitops!.controller} is closed${w.reason ? ` (${w.reason})` : ""}; a merged revert would not reach the cluster until it opens`,
      { controller: ctx.gitops!.controller },
    );
  },
});

export const idempotencyGuard: Guard = exemptEscalation({
  id: "idempotency",
  name: "Idempotency and reversibility",
  check(ctx) {
    const a = ctx.action;
    if (!ctx.argsDigest) return block("Action has no idempotency key/argument digest; refusing to execute", false);
    if (a.idempotency === "irreversible") return hold(`${a.title} is irreversible (${a.reversibility}); needs a human`);
    if (a.idempotency === "non_idempotent") return hold(`${a.title} is not idempotent: a replay would change the world twice; needs a human`);
    if (!a.reversible) return hold(`${a.title} cannot be undone (${a.reversibility}); needs a human`);
    return pass(`Idempotent and reversible: ${a.reversibility}`);
  },
});

export const blastRadiusGuard: Guard = exemptEscalation({
  id: "blast_radius",
  name: "Blast radius",
  check(ctx) {
    const b = ctx.action.blastRadius;
    const max = ctx.policy.maxAutoBlastObjects;
    if (b.scope === "service" || b.scope === "multi_service" || b.objects.length > max) {
      return hold(`Touches ${b.description} (${b.objects.length} object(s), scope ${b.scope}); more than ${max} object(s) needs a human`, {
        objects: b.objects.length,
      });
    }
    return pass(`Limited to ${b.description}`, { objects: b.objects.length });
  },
});

export const autonomyGuard: Guard = exemptEscalation({
  id: "autonomy",
  name: "Autonomy level",
  check(ctx) {
    if (ctx.killSwitch) return block("Kill switch is on: every incident is at L0 (observe only)", false);
    switch (ctx.autonomy) {
      case "L0":
        return block("Autonomy L0: the agent may only observe and explain", false);
      case "L1":
        return hold("Autonomy L1: the agent suggests; a human confirms each action");
      case "L2":
        return hold("Autonomy L2: a named human must approve this exact action and its arguments");
      case "L3":
        if (ctx.action.channel === "git_pr") return hold("Git remediation (R11) always needs human approval and CI, even at L3");
        if (!ctx.action.allowlisted) return hold(`${ctx.action.title} is not on the L3 allowlist`);
        return pass("Autonomy L3 and the action is allowlisted");
      default:
        // A level outside L0-L3 (a typo, a stale setting, a missing value) fails closed.
        return block(`Unknown autonomy level "${String(ctx.autonomy)}": failing closed (observe only)`, false, { autonomy: String(ctx.autonomy) });
    }
  },
});

export const approvalGuard: Guard = exemptEscalation({
  id: "approval",
  name: "Human approval",
  check(ctx, prior) {
    const holds = prior.filter((t) => t.outcome === "hold");
    const t = ctx.targetRevision?.objectKind ?? ctx.action.target?.kind ?? "";
    const role = ctx.policy.approverRoleByObjectKind[t] ?? ctx.policy.defaultApproverRole;
    if (holds.length === 0) return pass("No earlier guard requires a human");
    const a = ctx.approval;
    if (a) {
      // A grant that does not count leaves the action held, naming the role that must approve it.
      const refuse = (refusal: string, reason: string): SafetyVerdict => ({
        outcome: "hold",
        reason,
        approverRole: role,
        facts: { refusal, requiredRole: role, grantRole: a.role, grantedBy: a.approvedBy },
      });
      if (a.approverKind !== "human") return refuse("not_human", `Approval by ${a.approverKind} "${a.approvedBy}" does not count; a human ${role} must approve`);
      if (a.role !== role) {
        return refuse(
          "role_mismatch",
          `Approval by ${a.approvedBy} (${a.role || "no role"}) does not count: ${t || "this action"} changes need a ${role}`,
        );
      }
      if (a.actionId !== ctx.action.id) return refuse("other_action", `Approval on record is for ${a.actionId}, not ${ctx.action.id}`);
      if (a.argsDigest !== ctx.argsDigest) return refuse("other_args", "Approval on record was for different arguments; approve the exact action again");
      return pass(`Approved by ${a.approvedBy} (${a.role})`, { approvedBy: a.approvedBy, role: a.role });
    }
    const requested = ctx.approvalRequestedAtMs;
    const timeout = ctx.policy.approvalTimeoutMinutes;
    if (requested !== undefined && ctx.nowMs - requested > timeout * 60_000) {
      return block(`No approval within ${timeout} min of the request; escalating (approval is never automatic)`, true);
    }
    return { outcome: "hold", reason: `Needs approval from a ${role}: ${holds.map((h) => h.guardName).join(", ")}`, approverRole: role };
  },
});

/**
 * Section 20 budget: "per hour: maximum executed actions … any breach stops the agent and escalates". Counts actions
 * executed platform-wide in the last wall-clock hour (supplied by the caller) against safety.maxExecutedActionsPerHour.
 * A human approval does not lift it. An unknown count or an unusable limit fails closed.
 */
export const actionBudgetGuard: Guard = exemptEscalation({
  id: "action_budget",
  name: "Executed-action budget (per hour)",
  check(ctx) {
    const limit = ctx.policy.maxExecutedActionsPerHour;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) {
      return block(`Per-hour action budget "${String(limit)}" is not a usable limit; failing closed`, true, { limit: String(limit) });
    }
    const used = ctx.executedActionsLastHour;
    if (typeof used !== "number" || !Number.isInteger(used) || used < 0) {
      return block(`Actions executed in the last hour are unknown; failing closed (budget ${limit}/h)`, true, { limit });
    }
    if (used >= limit) {
      return block(`${used} action(s) executed in the last hour; the budget is ${limit}/h. Automatic handling stops and a human takes over`, true, { used, limit });
    }
    return pass(`${used} of ${limit} action(s) executed in the last hour`, { used, limit });
  },
});

/**
 * Section 19 order: human-recency → emergency → self-heal → sync window → idempotency → blast radius → autonomy →
 * approval; then the Section 20 per-hour action budget, which no approval lifts.
 */
export const DEFAULT_GUARDS: Guard[] = [
  humanRecencyGuard,
  emergencyGuard,
  selfHealGuard,
  syncWindowGuard,
  idempotencyGuard,
  blastRadiusGuard,
  autonomyGuard,
  approvalGuard,
  actionBudgetGuard,
];
