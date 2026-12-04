// Exclusion rules (Strategy + Specification). Each rule explains itself so the UI can show
// "removed 4,242 requests: rollout = canary". New rules are added here and enabled by config.

import type { RequestObservation, ServiceInfo } from "../types";

export interface ExclusionContext {
  services: Map<string, ServiceInfo>;
}

export interface DropRule {
  kind: "drop";
  id: string;
  label: string;
  reason: string;
  matches(r: RequestObservation, ctx: ExclusionContext): boolean;
}

/** Collapses retry attempts so one user request counts once, with its final outcome. */
export interface CollapseRule {
  kind: "collapse";
  id: string;
  label: string;
  reason: string;
}

export type ExclusionRule = DropRule | CollapseRule;

export const EXCLUSION_RULES: Record<string, ExclusionRule> = {
  off_edge_path: {
    kind: "drop",
    id: "off_edge_path",
    label: "Off the edge request path",
    reason: "service is not on the edge request path (edgePath: false in the platform config)",
    matches: (r, ctx) => {
      const svc = ctx.services.get(r.service);
      // Unknown services are NOT silently treated as edge traffic (Section 8): they are excluded and surfaced.
      return !svc || !svc.edgePath;
    },
  },
  canary: {
    kind: "drop",
    id: "canary",
    label: "Active canary route",
    reason: "rollout = canary",
    matches: (r) => r.isCanary,
  },
  rate_limited: {
    kind: "drop",
    id: "rate_limited",
    label: "Shed by mesh local rate limiter",
    reason: "mesh_rejected = true (429, response flag RL)",
    matches: (r) => r.meshRejected,
  },
  retry_attempt: {
    kind: "collapse",
    id: "retry_attempt",
    label: "Retried attempts of one user request",
    reason: "attempt_number > 1 of the same request; the user sees one outcome",
  },
};

export class UnknownExclusionRuleError extends Error {
  constructor(public readonly ruleId: string) {
    super(`Unknown exclusion rule "${ruleId}" in configuration`);
  }
}

export function resolveRules(ids: string[]): ExclusionRule[] {
  return ids.map((id) => {
    // Own keys only: "constructor", "__proto__", "toString" … are not rules.
    if (!Object.hasOwn(EXCLUSION_RULES, id)) throw new UnknownExclusionRuleError(id);
    return EXCLUSION_RULES[id];
  });
}
