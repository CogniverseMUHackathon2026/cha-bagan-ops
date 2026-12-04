// Severity (Section 3 / 8): from measured user-visible impact and the burn-rate decision, never from how
// many errors were logged. A loud internal failure ranks below one failing edge request path.
// Attribution never lowers or replaces severity: a page-level burn with no cause named is still SEV-1. When the
// engine declines, the decision is flagged "cause not yet attributed" (UNATTRIBUTED is the attribution label,
// shown beside the severity), so the burn and the blast radius alone decide the level.

import type { SloEvaluation } from "../slo/evaluate";
import type { AttributionResult } from "../attribution/attribute";
import type { BlastRadius } from "./blastRadius";

/** "UNATTRIBUTED" stays in the union for stored rows, filters and manual PATCHes; assignSeverity never returns it. */
export type Severity = "SEV-1" | "SEV-2" | "SEV-3" | "UNATTRIBUTED" | "NONE";

export interface SeverityDecision {
  severity: Severity;
  reason: string;
  /** The page threshold that applied, shown with the decision. */
  threshold: number | null;
  basis: string[];
  /**
   * The anomaly is real but the evidence does not support a specific cause (attribution declined, review requested).
   * A label beside the severity, never the severity itself.
   */
  unattributed: boolean;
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

  const unattributed = attribution?.kind === "declined" && anomaly;
  const flag = unattributed
    ? ` Cause not yet attributed (UNATTRIBUTED): the evidence does not support a specific cause — ${attribution.missingEvidence.join("; ") || "see review request"}.`
    : "";
  const decide = (d: Omit<SeverityDecision, "unattributed" | "basis">): SeverityDecision => ({ ...d, reason: d.reason + flag, basis, unattributed });

  if (slo.firing && slo.decision === "page") {
    const f = slo.firing;
    return decide({
      severity: "SEV-1",
      reason: `User-visible failures burn the ${slo.policy.windowDays}-day budget at ${f.long.burn.toFixed(1)}× over ${f.long.minutes} min and ${f.short.burn.toFixed(1)}× over ${f.short.minutes} min, both above the tier ${f.tier} page threshold of ${f.threshold}×.`,
      threshold: f.threshold,
    });
  }

  if (blast.subset) {
    const s = blast.subset;
    const label =
      s.kind === "pod" ? `one pod, ${s.name} (${s.service})` : s.kind === "canary" ? `the canary ${s.name}` : s.kind === "rate_limited" ? "requests shed at the edge" : `route ${s.name}`;
    return decide({
      severity: "SEV-2",
      reason: `Degradation confined to ${label}: ${s.reason}. Burn ${slo.singleWindow.burn.toFixed(1)}× is below the ${tier1?.threshold ?? 14.4}× page threshold, so nobody is paged.`,
      threshold: tier1?.threshold ?? null,
    });
  }

  // Errata 11: the slow tiers (3-4) open a ticket. That is a measured user-visible burn, just one below every
  // page threshold, so it is recorded at SEV-3 with the tier that fired, never as "no burn".
  if (slo.firing && slo.decision === "ticket") {
    const f = slo.firing;
    return decide({
      severity: "SEV-3",
      reason: `ticket at tier ${f.tier} (long/short burn ${f.long.burn.toFixed(1)}×/${f.short.burn.toFixed(1)}× ≥ threshold ${f.threshold}×): a slow burn worth a ticket, not a page.`,
      threshold: f.threshold,
    });
  }

  if (anomaly) {
    return decide({
      severity: "SEV-3",
      reason: `Anomaly with no measured user-visible budget burn (${slo.singleWindow.burn.toFixed(1)}×, below every tier).`,
      threshold: tier1?.threshold ?? null,
    });
  }

  return { severity: "NONE", reason: "No anomaly: indicator inside objective and no failing attempts.", threshold: tier1?.threshold ?? null, basis, unattributed: false };
}
