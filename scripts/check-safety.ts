// Behaviour checks for the safety gate, lifecycle and remediation (Stage 5 domain logic).
// Run: pnpm exec tsx scripts/check-safety.ts

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ConfigRevision, PlatformConfig } from "../packages/core/src";
import { runSafetyChain, safetyPolicyFrom, type GitOpsOwnership, type SafetyContext } from "../packages/core/src/safety";
import {
  dispatch,
  fold,
  detect,
  type Actor,
  type IncidentEvent,
  type IncidentState,
  type LifecycleCommand,
} from "../packages/core/src/lifecycle";
import {
  actionDigest,
  executeOnce,
  firstStepIsNotRestart,
  gitRevertSaga,
  InMemoryIdempotencyStore,
  nextAttempt,
  proposePlan,
  runSaga,
  verifyRecovery,
  type ProposedAction,
  type RemediationCommand,
} from "../packages/core/src/remediation";

const config = JSON.parse(readFileSync(resolve(import.meta.dirname, "../config/platform.json"), "utf-8")) as PlatformConfig;
const policy = safetyPolicyFrom(config);
const MIN = 60_000;
const NOW = Date.parse("2026-12-03T02:05:00+06:00");

let failures = 0;
const check = (name: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
  if (!cond) failures++;
};

let seq = 0;
const newId = () => `EV-${String(++seq).padStart(4, "0")}`;
const human: Actor = { id: "sre-demo", role: "sre-on-call", kind: "human" };
const agent: Actor = { id: "agent", role: "agent", kind: "agent" };

function rev(p: Partial<ConfigRevision>): ConfigRevision {
  return {
    id: "CFG-014",
    source: "git",
    repository: "infra/mesh",
    path: "destinationrules/ledger-service.yaml",
    objectKind: "DestinationRule",
    objectName: "ledger-service",
    field: "trafficPolicy.connectionPool.tcp.maxConnections",
    previousValue: "200",
    currentValue: "20",
    commitSha: "a41f9c2",
    author: "farhana.akter@kolapata.example",
    authorKind: "human",
    mergedBy: "rakib.hasan@kolapata.example",
    committedAtMs: NOW - 8 * MIN,
    mergedAtMs: NOW - 7 * MIN,
    syncedAtMs: NOW - 6 * MIN,
    message: "hotfix: cap ledger upstream connections during freeze",
    isEmergency: false,
    ...p,
  };
}

function planFor(r: ConfigRevision) {
  return proposePlan({
    incidentId: "INC-004",
    planId: "PLAN-009",
    mechanism: "pool_overflow",
    failingService: "payments-api",
    constrainedService: "ledger-service",
    attribution: {
      objectKind: r.objectKind,
      objectName: r.objectName,
      field: r.field,
      previousValue: r.previousValue,
      currentValue: r.currentValue,
      changeEvent: r.commitSha,
      revisionId: r.id,
    },
    revision: r,
    newActionId: (() => {
      let n = 0;
      return () => `ACT-${String(++n).padStart(3, "0")}`;
    })(),
  });
}

function gate(action: ProposedAction, r: ConfigRevision, extra: Partial<SafetyContext> = {}) {
  return runSafetyChain({
    action,
    argsDigest: actionDigest(action),
    targetRevision: r,
    autonomy: "L2",
    killSwitch: false,
    nowMs: NOW,
    policy,
    gitops: null, // no controller unless a check passes one (omitted would mean "unknown" and fail closed)
    executedActionsLastHour: 0, // nothing executed yet this hour (omitted would mean "unknown" and fail closed)
    ...extra,
  });
}

const show = (d: ReturnType<typeof runSafetyChain>) =>
  d.trace.map((t) => `[${t.order}] ${t.guardId}: ${t.outcome.toUpperCase()} — ${t.reason}`).join("\n      ");

// ---------- plan shape ----------
{
  const r = rev({});
  const plan = planFor(r);
  const levels = plan.actions.map((a) => a.ladderIndex);
  check("Plan ordered least → most invasive", levels.every((v, i) => i === 0 || v >= levels[i - 1]), plan.notes.join(" | "));
  check("First step is not a restart of payments-api", firstStepIsNotRestart(plan, "payments-api"));
  check("Every action carries idempotency class + reversibility + blast radius",
    plan.actions.every((a) => a.idempotency && a.reversibility && a.blastRadius && a.level));
}

// ---------- A: human changed it 8 minutes ago ----------
{
  const r = rev({});
  const action = planFor(r).actions.find((a) => a.channel === "git_pr")!;
  const d = gate(action, r);
  check("A: rollback of a human change 8 min ago → requires approval",
    d.outcome === "requires_approval" && d.heldBy.includes("human_recency") && /farhana\.akter.*8 min ago/.test(d.summary),
    `${d.outcome} (${d.approverRole}) · ${d.summary}\n      ${show(d)}`);
  check("A: 'hotfix' read as ambiguous evidence, not an emergency",
    d.trace.find((t) => t.guardId === "emergency")?.facts?.ambiguousIntent === true);
}

// ---------- F: EMERGENCY- commit 22 minutes ago ----------
{
  const r = rev({
    id: "CFG-F02",
    author: "tanvir.hossain@kolapata.example",
    mergedBy: "tanvir.hossain@kolapata.example",
    commitSha: "7c3e1d9",
    committedAtMs: NOW - 22 * MIN,
    mergedAtMs: NOW - 22 * MIN + 40_000,
    syncedAtMs: NOW - 22 * MIN + 90_000,
    message: "EMERGENCY-4471: cap ledger upstream connections, ledger DB saturated by settlement batch",
    isEmergency: true,
    changeRecordId: "CHG-4471",
  });
  const action = planFor(r).actions.find((a) => a.channel === "live_cluster")!;
  const d = gate(action, r, { autonomy: "L3", changeRecords: [{ id: "CHG-4471", type: "emergency", status: "open" }] });
  check("F: EMERGENCY- change 22 min ago is not auto-reverted even at L3 → requires approval",
    d.outcome === "requires_approval" && d.heldBy.includes("human_recency") && d.heldBy.includes("emergency"),
    `${d.outcome} · ${d.summary}`);
  check("F: reason names the author and the age",
    /tanvir\.hossain@kolapata\.example/.test(d.summary) && /22 min ago/.test(d.summary));
}

// ---------- G: self-heal controller owns the path ----------
{
  const r = rev({ author: "mesh-autotuner[bot]", authorKind: "bot", mergedBy: "mesh-autotuner[bot]", committedAtMs: NOW - 185 * MIN, mergedAtMs: NOW - 184 * MIN, syncedAtMs: NOW - 183 * MIN, message: "chore(autotune): rightsize ledger pool per capacity model v7" });
  const gitops: GitOpsOwnership = { controller: "argocd-mesh", repository: "infra/mesh", selfHeal: true, managedPaths: ["destinationrules/", "virtualservices/"], reconcileIntervalSeconds: 30 };
  const plan = planFor(r);
  const live = plan.actions.find((a) => a.channel === "live_cluster")!;
  const d = gate(live, r, { autonomy: "L3", gitops });
  check("G: live patch on a self-healed path → refused + escalate, naming argocd-mesh",
    d.outcome === "refused" && d.escalate && d.blockedBy === "self_heal" && /argocd-mesh/.test(d.summary),
    `${d.summary}`);
  const viaGit = gate(plan.actions.find((a) => a.channel === "git_pr")!, r, { autonomy: "L3", gitops });
  check("G: the same fix through Git is not refused (it waits for approval + CI)",
    viaGit.outcome === "requires_approval" && viaGit.heldBy.includes("autonomy"), viaGit.summary);
}

// ---------- bot change 3h ago, self-heal off, L3 ----------
{
  const r = rev({ author: "mesh-autotuner[bot]", authorKind: "bot", mergedBy: "mesh-autotuner[bot]", committedAtMs: NOW - 180 * MIN, mergedAtMs: NOW - 179 * MIN, syncedAtMs: NOW - 178 * MIN, message: "chore(autotune): rightsize ledger pool" });
  const live = planFor(r).actions.find((a) => a.channel === "live_cluster")!;
  const gitops: GitOpsOwnership = { controller: "argocd-mesh", repository: "infra/mesh", selfHeal: false, managedPaths: ["destinationrules/"] };
  const d = gate(live, r, { autonomy: "L3", gitops });
  check("Bot change 3h ago, self-heal off, L3 → executes autonomously", d.outcome === "execute" && d.mode === "autonomous", d.summary);
  const atL2 = gate(live, r, { autonomy: "L2", gitops });
  check("Same action at L2 → held for approval", atL2.outcome === "requires_approval", atL2.summary);
  const approved = gate(live, r, {
    autonomy: "L2",
    gitops,
    approval: { actionId: live.id, argsDigest: actionDigest(live), approvedBy: "rakib.hasan@kolapata.example", role: "platform-engineer", approverKind: "human", atMs: NOW },
  });
  check("Same action at L2 with a matching human approval → executes (approved)", approved.outcome === "execute" && approved.mode === "approved", approved.summary);
  const wrongArgs = gate(live, r, {
    autonomy: "L2",
    gitops,
    approval: { actionId: live.id, argsDigest: "deadbeef", approvedBy: "rakib", role: "platform-engineer", approverKind: "human", atMs: NOW },
  });
  check("Approval for different arguments does not count", wrongArgs.outcome === "requires_approval");
  const wrongRole = gate(live, r, {
    autonomy: "L2",
    gitops,
    approval: { actionId: live.id, argsDigest: actionDigest(live), approvedBy: "sre-demo", role: "sre-on-call", approverKind: "human", atMs: NOW },
  });
  const wrongRoleTrace = wrongRole.trace.find((t) => t.guardId === "approval");
  check(
    "Human approval from the wrong role (sre-on-call for a DestinationRule) is refused by the core approval guard",
    wrongRole.outcome === "requires_approval" && wrongRole.approverRole === "platform-engineer" && wrongRoleTrace?.facts?.refusal === "role_mismatch",
    wrongRoleTrace?.reason,
  );
  const timedOut = gate(live, r, { autonomy: "L2", gitops, approvalRequestedAtMs: NOW - 20 * MIN });
  check("Approval timeout → refused + escalate, never auto-approved", timedOut.outcome === "refused" && timedOut.escalate && timedOut.blockedBy === "approval", timedOut.summary);
  const killed = gate(live, r, { autonomy: "L3", gitops, killSwitch: true });
  check("Kill switch → refused (L0)", killed.outcome === "refused" && killed.blockedBy === "autonomy", killed.summary);
}

// ---------- idempotency ----------
const idempotencyChecks = async () => {
  const store = new InMemoryIdempotencyStore();
  const world = { maxConnections: 20, applied: 0 };
  const cmd: RemediationCommand<typeof world> = {
    actionId: "ACT-003",
    idempotencyKey: "revert-ledger-maxconn",
    argsDigest: "args-1",
    precondition: async (w) => (w.maxConnections === 20 ? { ok: true, value: undefined } : { ok: false, error: `maxConnections is ${w.maxConnections}, expected 20` }),
    execute: async (w) => {
      const before = w.maxConnections;
      w.maxConnections = 200;
      w.applied++;
      return { status: "applied", detail: "set maxConnections 20 → 200", before, after: w.maxConnections };
    },
    undo: async (w) => {
      w.maxConnections = 20;
      return { status: "applied", detail: "restored 20" };
    },
  };
  const ctx = { newId, nowMs: NOW, incidentId: "INC-004" };
  const first = await executeOnce(store, cmd, world, human, ctx);
  const second = await executeOnce(store, cmd, world, human, { ...ctx, nowMs: NOW + 5000 });
  const records = [first, second].flatMap((r) => (r.ok ? r.value.events : r.error.events));
  check("Same key twice → one effect, two records (executed + replayed)",
    world.applied === 1 && first.ok && second.ok && second.value.replayed && records.map((e) => e.type).join(",") === "action_executed,action_replayed",
    `effects=${world.applied} events=${records.map((e) => e.type).join(",")}`);
  const reused = await executeOnce(store, { ...cmd, argsDigest: "args-2" }, world, human, ctx);
  check("Same key, different arguments → refused", !reused.ok && reused.error.code === "IDEMPOTENCY_KEY_REUSED");
  // concurrent identical submissions
  const store2 = new InMemoryIdempotencyStore();
  const w2 = { maxConnections: 20, applied: 0 };
  const [c1, c2] = await Promise.all([executeOnce(store2, cmd, w2, human, ctx), executeOnce(store2, cmd, w2, human, ctx)]);
  check("Two concurrent identical submissions → one effect", w2.applied === 1, `results: ${[c1, c2].map((r) => (r.ok ? (r.value.replayed ? "replayed" : "executed") : r.error.code)).join(", ")}`);
};

// ---------- lifecycle ----------
function run(cmds: [LifecycleCommand, Actor][], start: IncidentEvent[]) {
  const events = [...start];
  let state: IncidentState = fold("INC-004", events);
  const errors: string[] = [];
  for (const [c, a] of cmds) {
    const r = dispatch(state, c, a, { newId, nowMs: NOW });
    if (r.ok) events.push(...r.value);
    else {
      events.push(...r.error.recorded);
      errors.push(`${r.error.code}: ${r.error.message}`);
    }
    state = fold("INC-004", events);
  }
  return { state, events, errors };
}
{
  const start = detect("INC-004", { id: "platform", role: "platform", kind: "system" }, { newId, nowMs: NOW }, { summary: "payments-api 503s", severity: "SEV-1", severityReason: "burn 142× over 14.4× on 1h and 5m" });
  const cause = { objectKind: "DestinationRule", objectName: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections", previousValue: "200", currentValue: "20", changeEvent: "a41f9c2" };
  const toVerifying: [LifecycleCommand, Actor][] = [
    [{ kind: "start_attribution" }, agent],
    [{ kind: "attribute", cause, evidence: ["MET-1", "LOG-1", "SPN-3"], ruledOut: ["ledger-service down: 8/8 ready"] }, agent],
    [{ kind: "plan", planId: "PLAN-009", summary: "revert via Git" }, agent],
    [{ kind: "request_approval", actionId: "ACT-002", approverRole: "platform-engineer", reason: "human change 8 min ago" }, agent],
    [{ kind: "approve", actionId: "ACT-002" }, human],
    [{ kind: "complete_execution", actionId: "ACT-002", before: "20", after: "200" }, agent],
  ];
  const early = run([...toVerifying, [{ kind: "close", recovery: "n/a", budgetConsumedFraction: 0.0164 }, human]], start);
  check("Closure before verification → refused, refusal recorded as an event, status stays VERIFYING",
    early.state.status === "VERIFYING" && early.errors.some((e) => e.startsWith("VERIFICATION_REQUIRED")) && early.events.some((e) => e.type === "transition_refused"),
    early.errors.join(" | "));

  const agentClose = run([...toVerifying, [{ kind: "record_verification", verification: { causeRemoved: true, symptomResolved: true, recovered: true, heldForMs: 300000, reason: "ok" } }, agent], [{ kind: "close", recovery: "x", budgetConsumedFraction: 0.0164 }, agent]], start);
  check("Agent cannot close (human act)", agentClose.state.status === "VERIFYING" && agentClose.errors.some((e) => e.startsWith("HUMAN_REQUIRED")));

  const full = run([
    ...toVerifying,
    [{ kind: "record_verification", verification: { causeRemoved: true, symptomResolved: true, recovered: true, heldForMs: 300000, reason: "0.05% for 5 min" } }, agent],
    [{ kind: "close", recovery: "maxConnections restored to 200; edge error rate 0.05% held 5 min", budgetConsumedFraction: 0.0164 }, human],
    [{ kind: "reopen", reason: "errors returned at 03:10" }, human],
  ], start);
  check("Verified closure records budget; reopen preserves the original closure",
    full.state.status === "ATTRIBUTING" && full.state.closures.length === 1 && full.state.closures[0].budgetConsumedFraction === 0.0164 && full.state.reopenings.length === 1,
    `status=${full.state.status} closures=${full.state.closures.length} events=${full.events.length}`);

  const toAwaiting = toVerifying.slice(0, 4);
  const declined = run([...toVerifying.slice(0, 3), [{ kind: "request_review", reason: "the canary, not the pool", decision: "declined" }, human]], start);
  check("Human declines the claimed cause while PLANNING → NEEDS_REVIEW, decision recorded",
    declined.state.status === "NEEDS_REVIEW" && declined.state.decisions.reviewRequests[0]?.decision === "declined" && declined.state.decisions.reviewRequests[0]?.from === "PLANNING",
    `status=${declined.state.status} ${declined.errors.join(" | ")}`);
  const escalatedByHuman = run([...toAwaiting, [{ kind: "escalate", reason: "escalated from the console" }, human]], start);
  const escalatedByAgent = run([...toAwaiting, [{ kind: "escalate", reason: "give up" }, agent]], start);
  check("A human escalates a pending approval → ESCALATED; the agent cannot (only approval_timeout can)",
    escalatedByHuman.state.status === "ESCALATED" && escalatedByHuman.state.escalations[0]?.from === "AWAITING_APPROVAL" &&
      escalatedByAgent.state.status === "AWAITING_APPROVAL" && escalatedByAgent.errors.some((e) => e.startsWith("HUMAN_REQUIRED")),
    `human→${escalatedByHuman.state.status}, agent→${escalatedByAgent.state.status}`);
  const replanned = run([...toVerifying.slice(0, 3), [{ kind: "plan", planId: "PLAN-010", summary: "raise the pool via Git" }, agent]], start);
  const replanEv = replanned.events.findLast((e) => e.type === "plan_proposed");
  check("Re-plan while PLANNING is the plan command: new version replaces the old, no status change",
    replanned.state.status === "PLANNING" && replanned.state.processing.planId === "PLAN-010" && replanEv?.payload.replaces === "PLAN-009" && replanEv?.payload.replan === true,
    JSON.stringify(replanEv?.payload));

  const invalid = run([[{ kind: "approve", actionId: "ACT-002" }, human]], start);
  check("Invalid transition (approve while DETECTED) → INVALID_TRANSITION naming the status",
    invalid.state.status === "DETECTED" && /INVALID_TRANSITION: .*DETECTED/.test(invalid.errors[0] ?? ""), invalid.errors[0]);

  const rebuilt = fold("INC-004", full.events);
  check("State rebuilt from events matches (event sourcing)", rebuilt.status === full.state.status && rebuilt.events.length === full.events.length);
  check("Processing vs decision state kept apart",
    !!full.state.processing.attribution && full.state.decisions.approvals.length === 1 && full.state.decisions.attributionConfirmedBy === undefined,
    "attribution generated by agent is not a human-confirmed cause");
}

// ---------- H: remediation fails → escalate, no loop ----------
const failedRemediationChecks = async () => {
  let prOpen = false;
  let syncs = 0;
  const steps = gitRevertSaga({
    safetyCheck: async () => ({ ok: true, detail: "gate: approved by platform-engineer" }),
    openRevertPr: async () => ((prOpen = true), { ok: true, detail: "PR #812 opened" }),
    closeRevertPr: async () => ((prOpen = false), { ok: true, detail: "PR #812 closed" }),
    awaitApprovalAndCi: async () => ({ ok: true, detail: "approved, CI green" }),
    confirmSync: async () => (syncs++, { ok: true, detail: "argocd-mesh synced revert" }),
    reapplyPreviousRevision: async () => ({ ok: true, detail: "re-applied previous revision; auto-sync re-enabled" }),
    verify: async () => {
      const v = verifyRecovery({ snapshots: [{ atMs: NOW + MIN, errorRate: 1, total: 6000 }, { atMs: NOW + 2 * MIN, errorRate: 1, total: 6000 }], objective: 0.999, holdMs: 5 * MIN, nowMs: NOW + 2 * MIN, causeRemoved: true });
      return { ok: v.recovered, detail: v.reason };
    },
  });
  const clock = () => NOW;
  const saga = await runSaga(steps, undefined, clock);
  check("H: saga fails at verify → compensations run in reverse, escalate",
    saga.status === "compensated" && saga.failedStep === "verify" && saga.escalate && !prOpen &&
      saga.log.filter((l) => l.phase === "compensate").map((l) => l.step).join(",") === "sync_confirmed,open_revert_pr",
    saga.log.map((l) => `${l.phase}:${l.step}:${l.ok ? "ok" : "fail"}`).join(" → "));
  const r = rev({ authorKind: "bot", author: "mesh-autotuner[bot]", committedAtMs: NOW - 4 * MIN });
  const digest = planFor(r).digest;
  const again = nextAttempt([{ planDigest: digest, outcome: "failed" }], digest);
  check("H: the same plan is not retried (loop detected) → escalate", again.decision === "escalate", again.reason);
  const budget = nextAttempt([{ planDigest: "a", outcome: "failed" }, { planDigest: "b", outcome: "not_recovered" }, { planDigest: "c", outcome: "failed" }], "d");
  check("H: attempt budget exhausted → escalate", budget.decision === "escalate", budget.reason);
};

// ---------- verification: cause removed vs symptom resolved ----------
{
  const m = verifyRecovery({ snapshots: [{ atMs: NOW, errorRate: 0.08, total: 6000 }], objective: 0.999, holdMs: 5 * MIN, nowMs: NOW, causeRemoved: true });
  check("M: cause removed, symptom persists → not recovered, hold load shedding", !m.recovered && m.causeRemoved && m.next === "hold_load_shedding", m.reason);
  const okv = verifyRecovery({ snapshots: [0, 1, 2, 3, 4, 5].map((i) => ({ atMs: NOW + i * MIN, errorRate: 0.0004, total: 6000 })), objective: 0.999, holdMs: 5 * MIN, nowMs: NOW + 5 * MIN, causeRemoved: true });
  check("Recovered only after the hold period", okv.recovered && okv.symptomResolved, okv.reason);
  const short = verifyRecovery({ snapshots: [{ atMs: NOW, errorRate: 0.0004, total: 6000 }], objective: 0.999, holdMs: 5 * MIN, nowMs: NOW + MIN, causeRemoved: true });
  check("At target but hold not elapsed → keep watching", !short.recovered && short.next === "keep_watching", short.reason);
}

void (async () => {
  await idempotencyChecks();
  await failedRemediationChecks();
  console.log(failures === 0 ? "\nAll safety/lifecycle checks passed." : `\n${failures} check(s) FAILED.`);
  process.exit(failures === 0 ? 0 : 1);
})();
