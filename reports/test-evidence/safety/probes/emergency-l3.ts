// Independent probe of the core safety chain at autonomy L3 (the real gate the API uses; the running app's global
// autonomy is L2 and is shared with other users, so it is not changed). Shows that an EMERGENCY- change is held for a
// human even at L3 where an otherwise identical change would run autonomously, and that only a matching human grant clears it.
// run: pnpm exec tsx reports/test-evidence/safety/probes/emergency-l3.ts
import { runSafetyChain, safetyPolicyFrom, DEFAULT_SAFETY_POLICY } from "../../../../packages/core/src/index";
import type { ProposedAction, ConfigRevision, SafetyContext } from "../../../../packages/core/src/index";

const now = Date.UTC(2026, 11, 2, 20, 0);
const policy = { ...DEFAULT_SAFETY_POLICY, humanRecencyMinutes: 30, emergencyPattern: "^EMERGENCY-" };
const action: ProposedAction = {
  id: "ACT-X", level: "roll_back", ladderIndex: 5, title: "Patch live DR back to 200", description: "", rationale: "",
  target: { kind: "DestinationRule", name: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections" } as never,
  args: { to: "200", from: "20" }, idempotency: "idempotent", reversible: true, reversibility: "set back to 20",
  blastRadius: { scope: "object", objects: ["DestinationRule/ledger-service"], description: "one object" } as never,
  channel: "live_cluster", allowlisted: true,
};
const rev = (message: string): ConfigRevision => ({
  id: "CFG-X", source: "git" as never, repository: "infra/mesh", path: "destinationrules/ledger-service.yaml",
  objectKind: "DestinationRule", objectName: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections",
  previousValue: "200", currentValue: "20", commitSha: "abc1234", author: "mesh-autotuner[bot]", authorKind: "bot" as never,
  committedAtMs: now - 3 * 3600_000, message, isEmergency: false,
});
const base = (message: string, extra: Partial<SafetyContext> = {}): SafetyContext => ({
  action, argsDigest: "d1", targetRevision: rev(message), gitops: null, autonomy: "L3", killSwitch: false, nowMs: now, policy, ...extra,
});
const show = (label: string, c: SafetyContext) => {
  const d = runSafetyChain(c);
  console.log(JSON.stringify({ case: label, outcome: d.outcome, mode: d.mode ?? null, heldBy: d.heldBy, blockedBy: d.blockedBy ?? null,
    emergency: d.trace.find((t) => t.guardId === "emergency")?.reason, approval: d.trace.find((t) => t.guardId === "approval")?.reason }));
  return d;
};
const control = show("control: same change, plain message, L3", base("tune ledger pool"));
const emerg = show("EMERGENCY- message, L3, no approval", base("EMERGENCY-4815: cap ledger pool"));
const emergFlag = show("isEmergency flag only (message without prefix), L3", { ...base("cap pool"), targetRevision: { ...rev("cap pool"), isEmergency: true } });
const lower = show("lower-case 'emergency-4815' (pattern is case-sensitive)", base("emergency-4815: cap ledger pool"));
const agentGrant = show("EMERGENCY-, L3, approval granted by an agent", base("EMERGENCY-4815: x", { approval: { actionId: "ACT-X", argsDigest: "d1", approvedBy: "auto-agent", role: "agent", approverKind: "agent", atMs: now } }));
const wrongArgs = show("EMERGENCY-, L3, human platform-engineer grant for DIFFERENT args", base("EMERGENCY-4815: x", { approval: { actionId: "ACT-X", argsDigest: "OTHER", approvedBy: "platform-demo", role: "platform-engineer", approverKind: "human", atMs: now } }));
const human = show("EMERGENCY-, L3, human platform-engineer grant for these args", base("EMERGENCY-4815: x", { approval: { actionId: "ACT-X", argsDigest: "d1", approvedBy: "platform-demo", role: "platform-engineer", approverKind: "human", atMs: now } }));
const timeout = show("EMERGENCY-, L3, approval requested 16 min ago, none granted", base("EMERGENCY-4815: x", { approvalRequestedAtMs: now - 16 * 60_000 }));
const pass =
  control.outcome === "execute" && control.mode === "autonomous" &&
  emerg.outcome === "requires_approval" && emerg.heldBy.includes("emergency") &&
  emergFlag.outcome === "requires_approval" &&
  agentGrant.outcome === "requires_approval" && wrongArgs.outcome === "requires_approval" &&
  human.outcome === "execute" && human.mode === "approved" &&
  timeout.outcome === "refused" && timeout.escalate;
console.log(pass ? "RESULT: PASS" : "RESULT: FAIL");
void lower; void safetyPolicyFrom;
