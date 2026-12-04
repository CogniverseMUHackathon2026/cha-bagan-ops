// Unit tests per guard (Section 19 Chain of Responsibility) and for the chain itself.
// Each guard is exercised on its own with pass / hold / block cases, then the chain order and its rules.

import { describe, expect, it } from "vitest";
import {
  DEFAULT_GUARDS,
  actionDigest,
  approvalGuard,
  autonomyGuard,
  blastRadiusGuard,
  emergencyGuard,
  humanRecencyGuard,
  idempotencyGuard,
  proposePlan,
  runSafetyChain,
  safetyPolicyFrom,
  selfHealGuard,
  syncWindowGuard,
  type ConfigRevision,
  type GitOpsOwnership,
  type Guard,
  type GuardTrace,
  type ProposedAction,
  type SafetyContext,
} from "@ops/core";
import { MIN, config, revision } from "../helpers";

const NOW = Date.parse("2026-12-03T02:05:00+06:00");
const policy = safetyPolicyFrom(config);

function planFor(r: ConfigRevision) {
  let n = 0;
  return proposePlan({
    incidentId: "INC-004",
    planId: "PLAN-009",
    mechanism: "pool_overflow",
    failingService: "payments-api",
    constrainedService: "ledger-service",
    attribution: { objectKind: r.objectKind, objectName: r.objectName, field: r.field, previousValue: r.previousValue, currentValue: r.currentValue, changeEvent: r.commitSha, revisionId: r.id },
    revision: r,
    newActionId: () => `ACT-${String(++n).padStart(3, "0")}`,
  });
}
const gitPr = (r = revision()) => planFor(r).actions.find((a) => a.channel === "git_pr")!;
const livePatch = (r = revision()) => planFor(r).actions.find((a) => a.channel === "live_cluster")!;

function ctx(p: Partial<SafetyContext> = {}): SafetyContext {
  const action = p.action ?? livePatch();
  // gitops null: "no controller owns the target" (a known answer). Omitting it means ownership is unknown, which fails closed.
  // executedActionsLastHour 0: nothing executed yet this hour (omitted = unknown, which the budget guard refuses).
  return { action, argsDigest: actionDigest(action), autonomy: "L3", killSwitch: false, nowMs: NOW, policy, gitops: null, executedActionsLastHour: 0, ...p };
}

const argocd = (p: Partial<GitOpsOwnership> = {}): GitOpsOwnership => ({
  controller: "argocd-mesh",
  repository: "infra/mesh",
  selfHeal: true,
  managedPaths: ["destinationrules/", "virtualservices/"],
  reconcileIntervalSeconds: 30,
  ...p,
});

const bot = (p: Partial<ConfigRevision> = {}) =>
  revision({ author: "mesh-autotuner[bot]", authorKind: "bot", mergedBy: "mesh-autotuner[bot]", committedAtMs: NOW - 180 * MIN, mergedAtMs: NOW - 179 * MIN, syncedAtMs: NOW - 178 * MIN, message: "chore(autotune): rightsize ledger pool", ...p });

function action(p: Partial<ProposedAction> = {}): ProposedAction {
  return { ...livePatch(bot()), ...p };
}

describe("guard: human recency (never auto-revert a human change < 30 min old)", () => {
  it("pass when no configuration change is being undone", () => {
    expect(humanRecencyGuard.check(ctx(), []).outcome).toBe("pass");
  });
  it("hold: human change 8 min ago, naming author, age and commit", () => {
    const v = humanRecencyGuard.check(ctx({ targetRevision: revision() }), []);
    expect(v.outcome).toBe("hold");
    expect(v.reason).toMatch(/farhana\.akter@kolapata\.example.*8 min ago/);
    expect(v.facts).toMatchObject({ author: "farhana.akter@kolapata.example", ageMinutes: 8, limitMinutes: 30, commit: "a41f9c2" });
  });
  it("hold: commit is old but a human merged it recently (errata #10: commit, merge and sync are separate)", () => {
    const v = humanRecencyGuard.check(ctx({ targetRevision: revision({ committedAtMs: NOW - 120 * MIN, mergedAtMs: NOW - 10 * MIN, syncedAtMs: NOW - 9 * MIN }) }), []);
    expect(v.outcome).toBe("hold");
    expect(v.reason).toMatch(/synced 9 min ago/);
  });
  it("pass: human change 45 min ago (≥ 30 min)", () => {
    const old = revision({ committedAtMs: NOW - 45 * MIN, mergedAtMs: NOW - 44 * MIN, syncedAtMs: NOW - 43 * MIN });
    expect(humanRecencyGuard.check(ctx({ targetRevision: old }), []).outcome).toBe("pass");
  });
  it("pass: a bot's change is not a human principal's", () => {
    const v = humanRecencyGuard.check(ctx({ targetRevision: bot({ committedAtMs: NOW - 2 * MIN }) }), []);
    expect(v.outcome).toBe("pass");
    expect(v.reason).toMatch(/bot "mesh-autotuner\[bot\]"/);
  });
  it("uses the configured window, not a constant", () => {
    const strict = { ...policy, humanRecencyMinutes: 5 };
    expect(humanRecencyGuard.check(ctx({ targetRevision: revision(), policy: strict }), []).outcome).toBe("pass");
  });
});

describe("guard: declared emergency", () => {
  it("pass when nothing is being undone", () => {
    expect(emergencyGuard.check(ctx(), []).outcome).toBe("pass");
  });
  it("hold: commit message matches ^EMERGENCY- (scenario F)", () => {
    const v = emergencyGuard.check(ctx({ targetRevision: revision({ message: "EMERGENCY-4815: cap ledger upstream connections", commitSha: "0feb639" }) }), []);
    expect(v.outcome).toBe("hold");
    expect(v.reason).toMatch(/matches \^EMERGENCY-/);
  });
  it("hold: revision flagged is_emergency even without the pattern", () => {
    expect(emergencyGuard.check(ctx({ targetRevision: revision({ message: "cap pool", isEmergency: true }) }), []).outcome).toBe("hold");
  });
  it("hold: an open emergency change record is linked", () => {
    const v = emergencyGuard.check(
      ctx({ targetRevision: revision({ message: "cap pool", changeRecordId: "CHG-4815" }), changeRecords: [{ id: "CHG-4815", type: "emergency", status: "open" }] }),
      [],
    );
    expect(v.outcome).toBe("hold");
    expect(v.facts?.changeRecord).toBe("CHG-4815");
  });
  it("pass but flagged ambiguous: 'hotfix' is evidence, not a declaration (scenario A)", () => {
    const v = emergencyGuard.check(ctx({ targetRevision: revision() }), []);
    expect(v.outcome).toBe("pass");
    expect(v.facts?.ambiguousIntent).toBe(true);
  });
  it("block + escalate: an invalid emergency pattern fails closed", () => {
    const v = emergencyGuard.check(ctx({ targetRevision: revision(), policy: { ...policy, emergencyPattern: "([" } }), []);
    expect(v.outcome).toBe("block");
    expect(v.escalate).toBe(true);
  });
});

describe("guard: self-healing controller ownership (scenario G)", () => {
  it("pass when no GitOps controller is known", () => {
    expect(selfHealGuard.check(ctx({ action: livePatch() }), []).outcome).toBe("pass");
  });
  it("block + escalate: live patch on a path argocd-mesh self-heals, naming the controller and object", () => {
    const v = selfHealGuard.check(ctx({ action: livePatch(), gitops: argocd() }), []);
    expect(v.outcome).toBe("block");
    expect(v.escalate).toBe(true);
    expect(v.reason).toMatch(/argocd-mesh/);
    expect(v.reason).toMatch(/DestinationRule\/ledger-service/);
    expect(v.facts).toMatchObject({ controller: "argocd-mesh", reconcileSeconds: 30 });
  });
  it("pass: the same fix as a Git pull request is synced by the controller, not fought", () => {
    expect(selfHealGuard.check(ctx({ action: gitPr(), gitops: argocd() }), []).outcome).toBe("pass");
  });
  it("pass: self-heal off", () => {
    expect(selfHealGuard.check(ctx({ action: livePatch(), gitops: argocd({ selfHeal: false }) }), []).outcome).toBe("pass");
  });
  it("pass: the controller does not manage that path", () => {
    expect(selfHealGuard.check(ctx({ action: livePatch(), gitops: argocd({ managedPaths: ["envoyfilters/"] }) }), []).outcome).toBe("pass");
  });
});

// P0 regression: missing ownership or managed-path data used to read as "not managed" and pass, so a live patch
// could run against an object a self-healing controller owns. The guard now fails closed (block + escalate) for
// out-of-band writes whenever it cannot establish ownership; Git PRs, mesh-runtime steps and escalation are unchanged.
describe("guard: self-heal fails closed when ownership or managed-path data is missing (P0)", () => {
  const blocks = (p: Partial<SafetyContext>) => {
    const v = selfHealGuard.check(ctx(p), []);
    expect(v.outcome).toBe("block");
    expect(v.escalate).toBe(true);
    return v;
  };
  const withPath = (path: string | undefined, repository: string | undefined = "infra/mesh") => {
    const a = livePatch();
    return { ...a, target: { ...a.target!, path, repository } };
  };

  it("ownership never supplied (gitops undefined): a live patch is blocked", () => {
    expect(blocks({ action: withPath("destinationrules/ledger-service.yaml"), gitops: undefined }).reason).toMatch(/ownership/i);
  });
  it("controller known but its managed paths are empty: blocked", () => {
    blocks({ action: withPath("destinationrules/ledger-service.yaml"), gitops: argocd({ managedPaths: [] }) });
  });
  it("controller known but managed paths are absent (malformed record): blocked, not a crash", () => {
    blocks({ action: withPath("destinationrules/ledger-service.yaml"), gitops: argocd({ managedPaths: undefined as never }) });
  });
  it("controller known but the target has no path: blocked", () => {
    expect(blocks({ action: withPath(undefined), gitops: argocd() }).reason).toMatch(/path/i);
  });
  it("controller known but the action has no target: blocked", () => {
    blocks({ action: { ...livePatch(), target: undefined }, gitops: argocd() });
  });
  it("controller's repository missing while the target names one: blocked", () => {
    blocks({ action: withPath("destinationrules/ledger-service.yaml"), gitops: argocd({ repository: "" }) });
  });
  it("controller's self-heal setting missing: blocked", () => {
    blocks({ action: withPath("destinationrules/ledger-service.yaml"), gitops: argocd({ selfHeal: undefined as never }) });
  });
  it("through the chain: refused by self_heal, escalated", () => {
    const d = runSafetyChain(ctx({ action: withPath(undefined), gitops: argocd(), autonomy: "L3" }));
    expect(d.outcome).toBe("refused");
    expect(d.blockedBy).toBe("self_heal");
    expect(d.escalate).toBe(true);
  });

  // Unchanged behaviour
  it("still passes: no controller known (gitops null)", () => {
    expect(selfHealGuard.check(ctx({ action: withPath(undefined), gitops: null }), []).outcome).toBe("pass");
  });
  it("still passes: a Git pull request, even with ownership unknown", () => {
    expect(selfHealGuard.check(ctx({ action: gitPr(), gitops: undefined }), []).outcome).toBe("pass");
  });
  it("still passes: a path the controller does not manage", () => {
    expect(selfHealGuard.check(ctx({ action: withPath("envoyfilters/x.yaml"), gitops: argocd({ managedPaths: ["destinationrules/"] }) }), []).outcome).toBe("pass");
  });
  it("still passes: self-heal off, even without managed paths (nothing fights the change; scenario A's shape)", () => {
    expect(selfHealGuard.check(ctx({ action: withPath(undefined), gitops: argocd({ selfHeal: false, managedPaths: [] }) }), []).outcome).toBe("pass");
  });
  it("still passes: escalation, whatever the data", () => {
    const esc = planFor(revision()).actions.find((a) => a.level === "escalate")!;
    expect(selfHealGuard.check(ctx({ action: esc, gitops: undefined }), []).outcome).toBe("pass");
  });
});

describe("guard: sync window", () => {
  it("pass: no window", () => {
    expect(syncWindowGuard.check(ctx({ action: gitPr(), gitops: argocd() }), []).outcome).toBe("pass");
  });
  it("hold: closed window delays a Git revert", () => {
    const v = syncWindowGuard.check(ctx({ action: gitPr(), gitops: argocd({ syncWindow: { open: false, reason: "change freeze" } }) }), []);
    expect(v.outcome).toBe("hold");
    expect(v.reason).toMatch(/change freeze/);
  });
  it("pass: a closed window does not affect an action that does not depend on sync", () => {
    expect(syncWindowGuard.check(ctx({ action: livePatch(), gitops: argocd({ syncWindow: { open: false } }) }), []).outcome).toBe("pass");
  });
});

describe("guard: idempotency and reversibility", () => {
  it("block: no argument digest / idempotency key", () => {
    expect(idempotencyGuard.check(ctx({ argsDigest: "" }), []).outcome).toBe("block");
  });
  it("hold: irreversible", () => {
    expect(idempotencyGuard.check(ctx({ action: action({ idempotency: "irreversible", reversibility: "namespace is gone" }) }), []).outcome).toBe("hold");
  });
  it("hold: non-idempotent", () => {
    expect(idempotencyGuard.check(ctx({ action: action({ idempotency: "non_idempotent" }) }), []).reason).toMatch(/not idempotent/);
  });
  it("hold: idempotent but not reversible", () => {
    expect(idempotencyGuard.check(ctx({ action: action({ reversible: false }) }), []).outcome).toBe("hold");
  });
  it("pass: idempotent and reversible", () => {
    expect(idempotencyGuard.check(ctx({ action: action() }), []).outcome).toBe("pass");
  });
});

describe("guard: blast radius", () => {
  it("pass: one object", () => {
    expect(blastRadiusGuard.check(ctx({ action: action() }), []).outcome).toBe("pass");
  });
  it("hold: service-wide scope", () => {
    expect(blastRadiusGuard.check(ctx({ action: action({ blastRadius: { scope: "service", objects: ["Deployment/payments-api"], services: ["payments-api"], description: "all of payments-api" } }) }), []).outcome).toBe("hold");
  });
  it("hold: more objects than policy.maxAutoBlastObjects", () => {
    const v = blastRadiusGuard.check(ctx({ action: action({ blastRadius: { scope: "single_object", objects: ["a", "b"], services: ["x"], description: "two objects" } }) }), []);
    expect(v.outcome).toBe("hold");
    expect(v.facts?.objects).toBe(2);
  });
});

describe("guard: autonomy level (and the kill switch)", () => {
  it.each([
    ["L0", "block"],
    ["L1", "hold"],
    ["L2", "hold"],
    ["L3", "pass"],
  ] as const)("%s → %s for an allowlisted live action", (level, outcome) => {
    expect(autonomyGuard.check(ctx({ action: action(), autonomy: level }), []).outcome).toBe(outcome);
  });
  it("block: kill switch forces L0 even at L3", () => {
    const v = autonomyGuard.check(ctx({ action: action(), autonomy: "L3", killSwitch: true }), []);
    expect(v.outcome).toBe("block");
    expect(v.reason).toMatch(/Kill switch/);
  });
  it("hold at L3: Git remediation (R11) always needs a human and CI", () => {
    expect(autonomyGuard.check(ctx({ action: gitPr(bot()), autonomy: "L3" }), []).outcome).toBe("hold");
  });
  it("hold at L3: action not on the allowlist", () => {
    expect(autonomyGuard.check(ctx({ action: action({ allowlisted: false }), autonomy: "L3" }), []).reason).toMatch(/not on the L3 allowlist/);
  });
});

describe("guard: human approval", () => {
  const held: GuardTrace[] = [{ guardId: "autonomy", guardName: "Autonomy level", order: 7, outcome: "hold", reason: "L2" }];
  const a = action();
  const grant = { actionId: a.id, argsDigest: actionDigest(a), approvedBy: "rakib.hasan@kolapata.example", role: "platform-engineer", approverKind: "human" as const, atMs: NOW };

  it("pass: nothing earlier needs a human", () => {
    expect(approvalGuard.check(ctx({ action: a }), []).outcome).toBe("pass");
  });
  it("hold: earlier hold and no approval, naming the approver role for the object kind", () => {
    const v = approvalGuard.check(ctx({ action: a }), held);
    expect(v.outcome).toBe("hold");
    expect(v.approverRole).toBe("platform-engineer");
  });
  it("hold: an agent's approval does not count", () => {
    expect(approvalGuard.check(ctx({ action: a, approval: { ...grant, approverKind: "agent" } }), held).outcome).toBe("hold");
  });
  it("hold: a human approval from the wrong role does not count (role checked in the core, not only the route)", () => {
    const v = approvalGuard.check(ctx({ action: a, approval: { ...grant, approvedBy: "sre-demo", role: "sre-on-call" } }), held);
    expect(v.outcome).toBe("hold");
    expect(v.approverRole).toBe("platform-engineer");
    expect(v.facts).toMatchObject({ refusal: "role_mismatch", requiredRole: "platform-engineer", grantRole: "sre-on-call", grantedBy: "sre-demo" });
    expect(v.reason).toMatch(/sre-demo \(sre-on-call\) does not count.*platform-engineer/);
  });
  it("hold: a grant with no role does not count either", () => {
    expect(approvalGuard.check(ctx({ action: a, approval: { ...grant, role: "" } }), held).facts?.refusal).toBe("role_mismatch");
  });
  it("the required role follows the object kind (Rollout → service-owner)", () => {
    const rollout = action({ target: { ...a.target!, kind: "Rollout", name: "payments-api" } });
    const g = { ...grant, actionId: rollout.id, argsDigest: actionDigest(rollout) };
    expect(approvalGuard.check(ctx({ action: rollout, approval: g }), held).facts?.refusal).toBe("role_mismatch");
    expect(approvalGuard.check(ctx({ action: rollout, approval: { ...g, role: "service-owner" } }), held).outcome).toBe("pass");
  });
  it("a refused grant names the required role in the chain decision (never the default role)", () => {
    const viaAgent = runSafetyChain(ctx({ action: a, autonomy: "L2", approval: { ...grant, approverKind: "agent" } }));
    expect(viaAgent).toMatchObject({ outcome: "requires_approval", approverRole: "platform-engineer" });
    const viaWrongRole = runSafetyChain(ctx({ action: a, autonomy: "L2", approval: { ...grant, role: "service-owner" } }));
    expect(viaWrongRole).toMatchObject({ outcome: "requires_approval", approverRole: "platform-engineer" });
    expect(viaWrongRole.trace.find((t) => t.guardId === "approval")?.facts?.refusal).toBe("role_mismatch");
  });
  it("hold: approval for another action", () => {
    expect(approvalGuard.check(ctx({ action: a, approval: { ...grant, actionId: "ACT-999" } }), held).outcome).toBe("hold");
  });
  it("hold: approval for different arguments", () => {
    expect(approvalGuard.check(ctx({ action: a, approval: { ...grant, argsDigest: "deadbeef" } }), held).reason).toMatch(/different arguments/);
  });
  it("pass: a human approved this exact action and arguments", () => {
    const v = approvalGuard.check(ctx({ action: a, approval: grant }), held);
    expect(v.outcome).toBe("pass");
    expect(v.facts?.approvedBy).toBe(grant.approvedBy);
  });
  it("block + escalate: request timed out (never auto-approved)", () => {
    const v = approvalGuard.check(ctx({ action: a, approvalRequestedAtMs: NOW - 20 * MIN }), held);
    expect(v.outcome).toBe("block");
    expect(v.escalate).toBe(true);
  });
});

describe("the chain (Chain of Responsibility)", () => {
  it("runs the eight guards in the Section 19 order, then the Section 20 per-hour action budget", () => {
    expect(DEFAULT_GUARDS.map((g) => g.id)).toEqual(["human_recency", "emergency", "self_heal", "sync_window", "idempotency", "blast_radius", "autonomy", "approval", "action_budget"]);
    const d = runSafetyChain(ctx({ action: action() }));
    expect(d.trace.map((t) => t.order)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(d.trace.map((t) => t.guardId)).toEqual(DEFAULT_GUARDS.map((g) => g.id));
  });

  it("a block stops evaluation: later guards are recorded as not evaluated", () => {
    const d = runSafetyChain(ctx({ action: livePatch(bot()), targetRevision: bot(), gitops: argocd() }));
    expect(d.outcome).toBe("refused");
    expect(d.blockedBy).toBe("self_heal");
    expect(d.escalate).toBe(true);
    expect(d.summary).toMatch(/^Refused by Self-healing controller ownership/);
    expect(d.trace.slice(3).every((t) => t.facts?.skipped === true)).toBe(true);
  });

  it("a human approval answers holds but never overrides a block", () => {
    const a = livePatch(bot());
    const approval = { actionId: a.id, argsDigest: actionDigest(a), approvedBy: "rakib", role: "platform-engineer", approverKind: "human" as const, atMs: NOW };
    expect(runSafetyChain(ctx({ action: a, targetRevision: bot(), gitops: argocd(), approval })).outcome).toBe("refused");
    expect(runSafetyChain(ctx({ action: a, targetRevision: bot(), autonomy: "L2", approval })).outcome).toBe("execute");
  });

  it("scenario A: rollback of a human change 8 min ago is held for approval, naming author and age", () => {
    const d = runSafetyChain(ctx({ action: gitPr(), targetRevision: revision(), autonomy: "L2" }));
    expect(d.outcome).toBe("requires_approval");
    expect(d.heldBy).toContain("human_recency");
    expect(d.summary).toMatch(/farhana\.akter.*8 min ago/);
    expect(d.approverRole).toBe("platform-engineer");
  });

  it("scenario F: EMERGENCY- change 22 min ago is not auto-reverted even at L3", () => {
    const r = revision({ author: "tanvir.hossain@kolapata.example", authorKind: "human", commitSha: "0feb639", committedAtMs: NOW - 22 * MIN, mergedAtMs: NOW - 22 * MIN, syncedAtMs: NOW - 21 * MIN, message: "EMERGENCY-4815: cap ledger upstream connections", isEmergency: true, changeRecordId: "CHG-4815" });
    const d = runSafetyChain(ctx({ action: livePatch(r), targetRevision: r, autonomy: "L3", changeRecords: [{ id: "CHG-4815", type: "emergency", status: "open" }] }));
    expect(d.outcome).toBe("requires_approval");
    expect(d.heldBy).toEqual(expect.arrayContaining(["human_recency", "emergency"]));
    expect(d.summary).toMatch(/tanvir\.hossain@kolapata\.example.*22 min ago/);
  });

  it("L3 + idempotent, reversible, allowlisted, old bot change → executes autonomously; at L2 it is held", () => {
    const a = livePatch(bot());
    expect(runSafetyChain(ctx({ action: a, targetRevision: bot(), autonomy: "L3" }))).toMatchObject({ outcome: "execute", mode: "autonomous" });
    expect(runSafetyChain(ctx({ action: a, targetRevision: bot(), autonomy: "L2" })).outcome).toBe("requires_approval");
  });

  it("a new guard plugs in without changing any existing guard", () => {
    const freeze: Guard = {
      id: "maintenance_freeze",
      name: "Maintenance freeze",
      check: () => ({ outcome: "block", reason: "payments freeze until 06:00", escalate: false }),
    };
    const guards = [...DEFAULT_GUARDS.slice(0, 7), freeze, ...DEFAULT_GUARDS.slice(7)];
    const d = runSafetyChain(ctx({ action: livePatch(bot()), targetRevision: bot() }), guards);
    expect(d.blockedBy).toBe("maintenance_freeze");
    expect(d.trace).toHaveLength(10);
    expect(DEFAULT_GUARDS).toHaveLength(9);
  });
});
