// R4 planner: builds a recovery plan from the attribution and blast radius, least invasive first.
// It never proposes restarting the service that shows the symptom: that service is usually the victim.

import type { ConfigRevision } from "../types";
import type { AttributionRef } from "../lifecycle/machine";
import { LADDER, LADDER_LABEL, actionDigest, digestOf, type ProposedAction, type RemediationPlan } from "./types";

export type FailureMechanism =
  | "pool_overflow" // 503 UO: client-side breaker at the caller's sidecar
  | "host_ejection" // 503 UH: caller's outlier detection
  | "deadline" // 504 UT
  | "upstream_error" // genuine 5xx at both reporters
  | "rate_limited" // 429 RL
  | "canary" // failing canary subset
  | "pod_crash" // one replica in CrashLoopBackOff
  | "retry_storm" // metastable: cause removed, retries sustain overload
  | "unknown";

export interface PlanInput {
  incidentId: string;
  planId: string;
  mechanism: FailureMechanism;
  /** Where the symptom shows (e.g. payments-api). Never restarted as a first step. */
  failingService: string;
  /** The constrained or broken upstream, when known (e.g. ledger-service). */
  constrainedService?: string;
  attribution?: AttributionRef | null;
  /** The revision behind the attribution, for revert actions. */
  revision?: ConfigRevision | null;
  route?: string;
  pod?: string;
  canaryRollout?: string;
  newActionId: () => string;
}

export function proposePlan(input: PlanInput): RemediationPlan {
  const actions: ProposedAction[] = [];
  const notes: string[] = [];
  const add = (a: Omit<ProposedAction, "id" | "ladderIndex">) =>
    actions.push({ ...a, id: input.newActionId(), ladderIndex: LADDER.indexOf(a.level) });

  const rev = input.revision ?? null;
  const at = input.attribution ?? null;

  if (input.mechanism === "retry_storm") {
    add({
      level: "circuit_break",
      title: `Shed load on ${input.route ?? "the affected route"}`,
      description: `Lower the retry budget and enable load shedding on ${input.route ?? "the route"} until the upstream drains`,
      target: { kind: "VirtualService", name: `${input.failingService}-route`, field: "retries.attempts" },
      args: { route: input.route ?? "*", retries: 0, shed: true },
      idempotency: "idempotent",
      reversible: true,
      reversibility: "restore the previous retry policy",
      blastRadius: { scope: "single_route", objects: [input.route ?? "route"], services: [input.failingService], description: `one route on ${input.failingService}` },
      channel: "mesh_runtime",
      allowlisted: true,
      rationale: "The cause is removed but retries keep the upstream overloaded; reverting again would loop.",
    });
  }

  if (input.mechanism === "canary" && input.canaryRollout) {
    add({
      level: "fallback",
      title: `Route canary traffic back to stable (${input.canaryRollout})`,
      description: "Set the canary weight to 0 so all users hit the stable version",
      target: { kind: "Rollout", name: input.canaryRollout, field: "canary.weight" },
      args: { rollout: input.canaryRollout, weight: 0 },
      idempotency: "idempotent",
      reversible: true,
      reversibility: "resume the rollout step",
      blastRadius: { scope: "single_route", objects: [`Rollout/${input.canaryRollout}`], services: [input.failingService], description: "the canary subset only" },
      channel: "mesh_runtime",
      allowlisted: true,
      rationale: "Only the canary subset fails; stable users are healthy.",
    });
  }

  if (input.mechanism === "upstream_error" && input.constrainedService) {
    add({
      level: "circuit_break",
      title: `Circuit-break calls to ${input.constrainedService}`,
      description: `Fail fast on ${input.route ?? "the dependent route"} instead of queueing on a failing upstream`,
      target: { kind: "DestinationRule", name: input.constrainedService, field: "outlierDetection" },
      args: { upstream: input.constrainedService, mode: "fail_fast" },
      idempotency: "idempotent",
      reversible: true,
      reversibility: "remove the temporary breaker",
      blastRadius: { scope: "single_route", objects: [`DestinationRule/${input.constrainedService}`], services: [input.failingService], description: "one upstream route" },
      channel: "mesh_runtime",
      allowlisted: true,
      rationale: "The upstream genuinely fails at both reporters; protect the caller while the owning team fixes it.",
    });
  }

  if (rev && at) {
    const objectRef = `${rev.objectKind}/${rev.objectName}`;
    const common = {
      target: { kind: rev.objectKind, name: rev.objectName, field: rev.field, repository: rev.repository, path: rev.path },
      args: { object: objectRef, field: rev.field, from: rev.currentValue, to: rev.previousValue, revert_of: rev.commitSha },
      idempotency: "idempotent" as const,
      reversible: true,
      blastRadius: { scope: "single_object" as const, objects: [objectRef], services: [input.constrainedService ?? rev.objectName], description: `one field of ${objectRef}` },
      revertsRevisionId: rev.id,
    };
    add({
      ...common,
      level: "roll_back",
      title: `Revert ${rev.commitSha} through Git`,
      description: `Open a pull request in ${rev.repository} setting ${rev.field} back from ${rev.currentValue} to ${rev.previousValue}`,
      reversibility: "revert the revert; Git keeps the full history",
      channel: "git_pr",
      allowlisted: false,
      rationale: `${objectRef} ${rev.field} changed ${rev.previousValue} → ${rev.currentValue} in ${rev.commitSha}; the mesh enforces it at ${input.failingService}'s sidecar.`,
    });
    add({
      ...common,
      level: "roll_back",
      title: `Patch live ${objectRef} back to ${rev.previousValue}`,
      description: `Apply ${rev.field}=${rev.previousValue} directly to the running cluster (out of band)`,
      reversibility: `re-apply ${rev.currentValue}; Git still holds ${rev.currentValue}`,
      channel: "live_cluster",
      allowlisted: true,
      rationale: "Fastest path, but Git still declares the bad value: a self-healing controller would undo it.",
    });
  }

  if (input.mechanism === "pod_crash" && input.pod) {
    add({
      level: "quarantine",
      title: `Quarantine pod ${input.pod}`,
      description: "Remove the crashing replica from load balancing; the other replicas carry the traffic",
      target: { kind: "Pod", name: input.pod },
      args: { pod: input.pod, action: "remove_from_endpoints" },
      idempotency: "idempotent",
      reversible: true,
      reversibility: "re-add the pod to the endpoints",
      blastRadius: { scope: "single_pod", objects: [`Pod/${input.pod}`], services: [input.failingService], description: "one replica" },
      channel: "mesh_runtime",
      allowlisted: true,
      rationale: "One replica crashes; the service as a whole is healthy.",
    });
  }

  add({
    level: "escalate",
    title: "Escalate to a human with the evidence bundle",
    description: "Hand ownership to the on-call engineer with the attribution, evidence and plan history",
    args: { to: "sre-on-call" },
    idempotency: "idempotent",
    reversible: true,
    reversibility: "a human may hand back at any time",
    blastRadius: { scope: "none", objects: [], services: [], description: "no system change" },
    channel: "none",
    allowlisted: true,
    rationale: at ? "Always available as the last step." : "No supported cause: a human must decide.",
  });

  notes.push(`Not proposed: restarting or scaling ${input.failingService}; it shows the symptom but is not the cause.`);
  if (input.mechanism === "pool_overflow") notes.push("Not proposed: more retries; they add load to a saturated connection pool.");

  actions.sort((a, b) => a.ladderIndex - b.ladderIndex);
  return {
    id: input.planId,
    incidentId: input.incidentId,
    actions,
    digest: digestOf(actions.map(actionDigest)),
    notes: notes.concat(actions.map((a, i) => `${i + 1}. ${LADDER_LABEL[a.level]}: ${a.title}`)),
  };
}

/** Guard used by tests and the API: the first step is never a restart of the symptomatic service. */
export function firstStepIsNotRestart(plan: RemediationPlan, failingService: string): boolean {
  const first = plan.actions[0];
  if (!first) return true;
  const restartish = /restart|rollout restart|scale/i.test(first.title + " " + first.description);
  return !(restartish && first.blastRadius.services.includes(failingService));
}
