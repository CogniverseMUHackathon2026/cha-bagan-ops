// R14 post-incident review: a structured object and a markdown document built only from the incident's own
// records — events, attribution, blast radius, severity, verification and any operator corrections reused.
// Blameless: it names changes, mechanisms and decisions, and keeps unknowns as unknowns.

import type { AttributionResult } from "../attribution/attribute";
import type { BlastRadius } from "../impact/blastRadius";
import type { SeverityDecision } from "../impact/severity";
import type { IncidentEvent } from "../lifecycle/types";
import type { VerificationResult } from "../remediation/verification";
import type { CorrectionApplication } from "./corrections";

export interface ReviewEvent {
  atMs: number;
  type: string;
  actor: string;
  summary: string;
}

export interface ReviewSlo {
  decision: string;
  firingTier?: number | null;
  burnLong?: number | null;
  burnShort?: number | null;
  budgetConsumedFraction?: number | null;
  objective?: number;
}

export interface PostIncidentReviewInput {
  incidentId: string;
  title: string;
  service?: string;
  events: ReviewEvent[];
  attribution: AttributionResult;
  slo?: ReviewSlo | null;
  blast?: BlastRadius | null;
  severity?: SeverityDecision | null;
  verification?: (VerificationResult & { explanation?: string[]; metastable?: boolean; heldStep?: { title: string } | null }) | null;
  corrections?: CorrectionApplication[];
  status?: string;
}

export interface ActionItem {
  owner: string;
  action: string;
  why: string;
}

export interface PostIncidentReview {
  incidentId: string;
  title: string;
  status: string;
  severity: string;
  summary: string;
  impact: string[];
  timeline: { at: string; who: string; what: string }[];
  cause: { statement: string; mechanism: string | null; change: string | null; evidence: string[] };
  discriminators: string[];
  ruledOut: string[];
  verification: string[];
  correctionsReused: string[];
  unknowns: string[];
  actionItems: ActionItem[];
  markdown: string;
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.000Z$/, "Z");
const pct = (x: number, d = 2) => `${(x * 100).toFixed(d)}%`;

/** Map lifecycle events (Section 9) to review events: one line each, from the event type and payload. */
export function reviewEventsFrom(events: IncidentEvent[]): ReviewEvent[] {
  return events
    .map((e) => {
      const p = e.payload as Record<string, unknown>;
      const detail = typeof p.reason === "string" ? p.reason : typeof p.summary === "string" ? p.summary : typeof p.to === "string" ? `→ ${p.to}` : "";
      return { atMs: e.ts, type: e.type, actor: `${e.actor.id} (${e.actor.role})`, summary: `${e.type.replace(/_/g, " ")}${detail ? `: ${detail}` : ""}` };
    })
    .sort((a, b) => a.atMs - b.atMs);
}

export function generatePostIncidentReview(input: PostIncidentReviewInput): PostIncidentReview {
  const att = input.attribution;
  const m = att.mechanism;
  const impact: string[] = [];
  if (input.blast) {
    const b = input.blast;
    impact.push(`User-visible: ${b.userVisible.bad.toLocaleString("en-US")} of ${b.userVisible.total.toLocaleString("en-US")} requests failed (${pct(b.userVisible.errorRate, 3)}).`);
    impact.push(`Internal attempts: ${pct(b.internal.errorRate)} failed; load amplification ×${b.amplification.loadAmplification.toFixed(2)}.`);
    if (b.affectedServices.length) impact.push(`Affected: ${b.affectedServices.map((a) => `${a.service} (${a.role}: ${a.reason})`).join("; ")}.`);
    if (b.excludedServices.length) impact.push(`Not affected: ${b.excludedServices.map((e) => `${e.service} — ${e.reason}`).join("; ")}.`);
    if (b.subset) impact.push(`Confined to a subset: ${b.subset.kind} ${b.subset.name}.`);
  }
  if (input.slo) {
    const s = input.slo;
    impact.push(
      `SLO: decision ${s.decision}${s.firingTier ? ` (tier ${s.firingTier})` : ""}${s.burnLong != null ? `, burn ${s.burnLong.toFixed(1)}× long / ${(s.burnShort ?? 0).toFixed(1)}× short` : ""}${s.budgetConsumedFraction != null ? `, ${pct(s.budgetConsumedFraction)} of the error budget consumed` : ""}.`,
    );
  }

  let change: string | null = null;
  if (att.cause) {
    const c = att.cause;
    const ev = c.changeEvent;
    change =
      ev.kind === "revision"
        ? `${c.objectKind}/${c.objectName} ${c.field} ${c.previousValue} → ${c.currentValue} (${ev.source} ${ev.commitSha} in ${ev.repository}, committed ${iso(ev.committedAtMs)}${ev.syncedAtMs ? `, synced ${iso(ev.syncedAtMs)}` : ""})`
        : `${c.objectKind}/${c.objectName}: ${c.previousValue} → ${c.currentValue} (${ev.description})`;
  }
  const statement =
    att.kind === "attributed"
      ? `Caused by ${change}.`
      : att.kind === "external"
        ? `Genuine errors from ${att.externalUpstream}${att.externalDependency ? ` (${att.externalDependency.resource}: ${att.externalDependency.detail})` : ""}; mesh configuration exonerated.`
        : att.kind === "declined"
          ? `No cause named: insufficient evidence (${att.missingEvidence.join("; ") || "see unknowns"}).`
          : "No failure.";
  const evidence = [...att.evidence.metrics, ...att.evidence.logs, ...att.evidence.spans].map((e) => `${e.id} — ${e.why}`);

  const timeline = input.events
    .slice()
    .sort((a, b) => a.atMs - b.atMs)
    .map((e) => ({ at: iso(e.atMs), who: e.actor, what: e.summary }));
  if (att.cause?.changeEvent.kind === "revision") {
    const ev = att.cause.changeEvent;
    timeline.unshift({ at: iso(ev.committedAtMs), who: att.cause.principals?.author ?? "unknown", what: `change committed: ${att.cause.objectKind}/${att.cause.objectName} ${att.cause.field} → ${att.cause.currentValue}` });
  }
  if (att.onsetMs !== null) timeline.push({ at: iso(att.onsetMs), who: "telemetry", what: "first failing request (onset)" });
  timeline.sort((a, b) => a.at.localeCompare(b.at));

  const verification: string[] = [];
  if (input.verification) {
    const v = input.verification;
    verification.push(`Cause removed: ${v.causeRemoved ? "yes" : "no"}. Symptom resolved: ${v.symptomResolved ? "yes" : "no"}. ${v.reason}.`);
    for (const line of v.explanation ?? []) verification.push(line);
    if (v.heldStep) verification.push(`Held for approval: ${v.heldStep.title}.`);
  }

  const actionItems: ActionItem[] = [];
  const owner = (svc: string | null | undefined) => (svc ? input.blast?.affectedServices.find((a) => a.service === svc)?.owner ?? `${svc} owner` : "platform team");
  if (att.kind === "attributed" && att.cause) {
    // Blameless: the item goes to the team that owns the guardrail, never to the person who made the change.
    actionItems.push({ owner: owner(att.mechanism?.upstream ?? att.mechanism?.caller), action: `Review the guardrail for ${att.cause.objectKind}/${att.cause.objectName} ${att.cause.field} (e.g. a policy check on lowering it below observed peak)`, why: "the change reached production and bound at load" });
  }
  if (att.kind === "external" && att.externalUpstream) actionItems.push({ owner: owner(att.externalUpstream), action: `Investigate ${att.externalDependency?.resource ?? "the failing dependency"} in ${att.externalUpstream}`, why: "the root cause is inside the upstream, not in the mesh" });
  if (att.kind === "declined") actionItems.push({ owner: "observability team", action: `Close the blind spots: ${att.missingEvidence.slice(0, 3).join("; ")}`, why: "the platform could not attribute without them" });
  if (input.verification && !input.verification.recovered) actionItems.push({ owner: "incident commander", action: "Keep the incident open until the indicator holds at target", why: input.verification.reason });
  if (att.intent.reading === "ambiguous") actionItems.push({ owner: "change author", action: "Declare emergencies with the EMERGENCY- pattern or a change record", why: "intent of the change was ambiguous to the platform" });

  const correctionsReused = (input.corrections ?? []).filter((c) => c.effect !== "no_effect").map((c) => c.explanation);
  const severity = input.severity?.severity ?? "n/a";
  const summary = `${input.title}: ${statement}${m ? ` Mechanism: ${m.label.toLowerCase()} (${m.attempts.toLocaleString("en-US")} failing attempts${m.caller ? `, reported by ${m.caller}` : ""}).` : ""}`;

  const review: Omit<PostIncidentReview, "markdown"> = {
    incidentId: input.incidentId,
    title: input.title,
    status: input.status ?? (input.verification?.recovered ? "resolved" : "open"),
    severity,
    summary,
    impact,
    timeline,
    cause: { statement, mechanism: m ? `${m.label} — ${m.signal}` : null, change, evidence },
    discriminators: att.discriminators.map((d) => `${d.name}: ${d.observed} → ${d.implies}`),
    ruledOut: att.ruledOut.map((r) => `${r.alternative}: ${r.reason}`),
    verification,
    correctionsReused,
    unknowns: [...att.unknowns, ...att.leads.map((l) => `Lead: ${l}`)],
    actionItems,
  };
  return { ...review, markdown: renderMarkdown(review) };
}

function renderMarkdown(r: Omit<PostIncidentReview, "markdown">): string {
  const list = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : "- none");
  return [
    `# Post-incident review: ${r.title}`,
    "",
    `**Incident:** ${r.incidentId} · **Severity:** ${r.severity} · **Status:** ${r.status}`,
    "",
    "## Summary",
    r.summary,
    "",
    "## Impact",
    list(r.impact),
    "",
    "## Timeline",
    r.timeline.length ? ["| Time (UTC) | Who | What |", "|---|---|---|", ...r.timeline.map((t) => `| ${t.at} | ${t.who} | ${t.what.replace(/\|/g, "\\|")} |`)].join("\n") : "- no events recorded",
    "",
    "## Cause",
    r.cause.statement,
    ...(r.cause.mechanism ? ["", `Mechanism: ${r.cause.mechanism}`] : []),
    "",
    "### Evidence",
    list(r.cause.evidence),
    "",
    "### What told the mechanisms apart",
    list(r.discriminators),
    "",
    "### Ruled out",
    list(r.ruledOut),
    "",
    "## Verification",
    list(r.verification),
    "",
    "## Operator corrections reused",
    list(r.correctionsReused),
    "",
    "## Unknowns",
    list(r.unknowns),
    "",
    "## Action items",
    r.actionItems.length ? r.actionItems.map((a) => `- [ ] **${a.owner}**: ${a.action} — ${a.why}`).join("\n") : "- none",
    "",
  ].join("\n");
}
