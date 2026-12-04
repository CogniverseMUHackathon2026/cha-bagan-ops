// Severity (Section 3 / 8): from measured user-visible impact and the burn-rate decision, never from how
// many errors were logged. A loud internal failure ranks below one failing edge request path.

import type { SloEvaluation } from "../slo/evaluate";
import type { AttributionResult } from "../attribution/attribute";
import type { BlastRadius } from "./blastRadius";

export type Severity = "SEV-1" | "SEV-2" | "SEV-3" | "UNATTRIBUTED" | "NONE";

export interface SeverityDecision {
  severity: Severity;
  reason: string;
  /** The page threshold that applied, shown with the decision. */
  threshold: number | null;
  basis: string[];
}

const pct = (x: number, d = 2) => `${(x * 100).toFixed(d)}%`;

export function assignSeverity(args: { slo: SloEvaluation; blast: BlastRadius; attribution?: AttributionResult | null }): SeverityDecision {
  const { slo, blast, attribution } = args;
  const tier1 = slo.tiers[0];
  const basis = [
    `user-visible error rate ${pct(blast.userVisible.errorRate, 3)} (${blast.userVisible.bad.toLocaleString("en-US")} of ${blast.userVisible.total.toLocaleString("en-US")})`,
    `internal attempt error rate ${pct(blast.internal.errorRate)}`,
    `burn ${tier1 ? `${tier1.long.burn.toFixed(1)}× (${tier1.long.minutes}m) / ${tier1.short.burn.toFixed(1)}× (${tier1.short.minutes}m)` : "n/a"}`,
  ];
  const anomaly = blast.internal.bad > 0 || blast.userVisible.bad > 0 || blast.subset !== null || blast.pods.some((p) => p.notReady);

  if (attribution?.kind === "declined" && anomaly) {
    return {
      severity: "UNATTRIBUTED",
      reason: `An anomaly was detected but the evidence does not support a specific cause: ${attribution.missingEvidence.join("; ") || "see review request"}.`,
      threshold: slo.firing?.threshold ?? null,
      basis,
    };
  }

  if (slo.firing && slo.decision === "page") {
    const f = slo.firing;
    return {
      severity: "SEV-1",
      reason: `User-visible failures burn the ${slo.policy.windowDays}-day budget at ${f.long.burn.toFixed(1)}× over ${f.long.minutes} min and ${f.short.burn.toFixed(1)}× over ${f.short.minutes} min, both above the tier ${f.tier} page threshold of ${f.threshold}×.`,
      threshold: f.threshold,
      basis,
    };
  }

  if (blast.subset) {
    const s = blast.subset;
    const label =
      s.kind === "pod" ? `one pod, ${s.name} (${s.service})` : s.kind === "canary" ? `the canary ${s.name}` : s.kind === "rate_limited" ? "requests shed at the edge" : `route ${s.name}`;
    return {
      severity: "SEV-2",
      reason: `Degradation confined to ${label}: ${s.reason}. Burn ${slo.singleWindow.burn.toFixed(1)}× is below the ${tier1?.threshold ?? 14.4}× page threshold, so nobody is paged.`,
      threshold: tier1?.threshold ?? null,
      basis,
    };
  }

  if (anomaly) {
    return {
      severity: "SEV-3",
      reason: `Anomaly with no measured user-visible budget burn (${slo.singleWindow.burn.toFixed(1)}×, below every tier).`,
      threshold: tier1?.threshold ?? null,
      basis,
    };
  }

  return { severity: "NONE", reason: "No anomaly: indicator inside objective and no failing attempts.", threshold: tier1?.threshold ?? null, basis };
}
