// Deterministic reasoning: the same proposal shape as the models, from fixed rules. Used as the default
// without API keys and as the fallback when a model's circuit breaker is open (then labelled degraded).

import type { Reasoning, ReasoningOutput, ReasoningTask } from "@ops/core";
import type {
  AttributionProposal,
  DeclinedAttribution,
  AgentEvidenceBundle,
  EvidenceChange,
  EvidenceSpan,
  PlanProposal,
} from "@ops/core/src/agent/index";

interface FailureMode {
  flag: string;
  label: string;
  mechanism: (upstream: string) => string;
  /** Fields whose change can produce this failure mode, most direct first. */
  fields: RegExp[];
  supportMetrics: RegExp;
  logHint: RegExp;
}

const MODES: FailureMode[] = [
  {
    flag: "UO",
    label: "upstream overflow (UO)",
    mechanism: (u) => `connection-pool overflow: the calling side's Envoy rejected requests to ${u} locally because its connection pool and pending-request queue were full; the request never reached ${u} (no ${u} SERVER span)`,
    fields: [/maxConnections$/, /MaxPendingRequests$|maxPendingRequests$/, /http2MaxRequests$|maxRequestsPerConnection$|maxRequests$/],
    supportMetrics: /overflow|cx_active/,
    logHint: /\bUO\b|overflow/i,
  },
  {
    flag: "UH",
    label: "no healthy upstream (UH)",
    mechanism: (u) => `outlier ejection: Envoy ejected ${u} endpoints and had no healthy host left to send to`,
    fields: [/outlierDetection\.(consecutive|baseEjectionTime|maxEjectionPercent|interval)/, /outlierDetection/],
    supportMetrics: /ejection|healthy/,
    logHint: /\bUH\b|no healthy upstream|ejection/i,
  },
  {
    flag: "UT",
    label: "upstream timeout (UT)",
    mechanism: (u) => `timeout: the route timeout to ${u} is shorter than its normal latency, so Envoy returned 504 before ${u} answered`,
    fields: [/\.timeout$|perTryTimeout$|idleTimeout$/],
    supportMetrics: /timeout|latency|duration/,
    logHint: /\bUT\b|timeout/i,
  },
  {
    flag: "URX",
    label: "retries exhausted (URX)",
    mechanism: (u) => `retry policy: attempts to ${u} were exhausted; a changed retry budget turned transient errors into user-visible failures`,
    fields: [/retries\.(attempts|retryOn|perTryTimeout)|retryPolicy|attempts$/],
    supportMetrics: /retry/,
    logHint: /\bURX\b|retr/i,
  },
  {
    flag: "UF",
    label: "upstream connect failure (UF)",
    mechanism: (u) => `connection failure: Envoy could not establish a connection to ${u} (TLS mode, port or connect timeout)`,
    fields: [/tls\.mode$|mtls|\.mode$/, /port|connectTimeout$/],
    supportMetrics: /connect_fail|cx_connect|ssl|tls/,
    logHint: /\bUF\b|connect(ion)? (error|fail)|tls|handshake/i,
  },
  {
    flag: "RL",
    label: "rate limited (RL)",
    mechanism: (u) => `rate limiting: a local token-bucket rate limit at ${u} rejected requests with 429 before they reached any upstream`,
    fields: [/max_?tokens$|tokens_?per_?fill$|requestsPerUnit$|fill_?interval$|rate_?limit/i],
    supportMetrics: /rate_limit|ratelimit|429/,
    logHint: /\bRL\b|rate limit|429/i,
  },
];

const NAME = "rules";

export class RulesReasoning implements Reasoning {
  readonly name: string;
  constructor(label = NAME) {
    this.name = label;
  }

  async reason(task: ReasoningTask): Promise<ReasoningOutput> {
    const input = task.input as { bundle?: AgentEvidenceBundle; attribution?: AttributionProposal };
    if (!input.bundle) return this.out({ declined: true, missing_evidence: ["no evidence bundle was provided"] });
    const att = rulesAttribute(input.bundle);
    switch (task.kind) {
      case "attribute":
        return this.out(att);
      case "plan":
        return this.out(rulesPlan(input.bundle, input.attribution ?? (att.declined ? undefined : att)));
      case "classify_failure": {
        const f = dominantFlag(input.bundle);
        const mode = MODES.find((m) => m.flag === f);
        return this.out({ failure_mode: mode?.label ?? (f === "-" ? "upstream application error" : `unclassified (${f ?? "no edge errors"})`), response_flag: f ?? "", mechanism: att.declined ? "" : att.mechanism, evidence_ids: att.declined ? [] : att.evidence_ids });
      }
      case "judge_intent":
        return this.out(att.declined ? { intent_reading: "no candidate change to judge", unknowns: att.missing_evidence, evidence_ids: [] } : { intent_reading: att.intent_reading, unknowns: att.unknowns, evidence_ids: [att.change_event] });
      case "narrate":
        return this.out({ narrative: att.narrative ?? "" });
    }
  }

  private out(value: object): ReasoningOutput {
    const raw = JSON.stringify(value);
    return { adapter: this.name, ok: true, raw, parsed: JSON.parse(raw) as Record<string, unknown>, tokens: { input: 0, output: 0 } };
  }
}

export function dominantFlag(bundle: AgentEvidenceBundle): string | undefined {
  const entries = Object.entries(bundle.symptom.errorsByFlag).sort((a, b) => b[1] - a[1]);
  return entries[0]?.[0];
}

function attrString(span: EvidenceSpan, key: string): string | undefined {
  const v = span.attributes[key];
  return v === undefined ? undefined : String(v);
}

/**
 * The upstream named by failing CLIENT spans that carry the dominant flag (exact service names only).
 * When only a SERVER span carries the flag, the proxy rejected locally (e.g. an edge rate limit):
 * the "upstream" is then the span's own service and `local` is true.
 */
function failingUpstream(bundle: AgentEvidenceBundle, flag: string): { upstream?: string; spans: EvidenceSpan[]; local: boolean } {
  const failing = bundle.spans.filter((s) => s.spanKind === "CLIENT" && (s.statusCode ?? 0) >= 400 && attrString(s, "peer.service"));
  const withFlag = failing.filter((s) => attrString(s, "envoy.response_flags") === flag);
  const pool = withFlag.length ? withFlag : failing;
  if (!pool.length) {
    const local = bundle.spans.filter((s) => s.spanKind === "SERVER" && attrString(s, "envoy.response_flags") === flag);
    return { upstream: local[0]?.service, spans: local.slice(0, 2), local: local.length > 0 };
  }
  const counts = new Map<string, number>();
  for (const s of pool) counts.set(attrString(s, "peer.service")!, (counts.get(attrString(s, "peer.service")!) ?? 0) + 1);
  const upstream = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  return { upstream, spans: pool.filter((s) => attrString(s, "peer.service") === upstream), local: false };
}

/**
 * Whether a change's object governs traffic to `upstream`. Exact names only (fx-rates-cache is not
 * fx-rates-service), plus route objects named "<caller>-to-<host>" whose host is the upstream or its
 * short name, plus, for a local rejection, the proxy filters of that service.
 */
function governs(c: EvidenceChange, upstream: string, local: boolean): boolean {
  if (c.objectName === upstream) return true;
  const route = /^(.+)-to-(.+)$/.exec(c.objectName);
  if (route && (route[2] === upstream || `${route[2]}-service` === upstream)) return true;
  return local && c.objectKind === "EnvoyFilter";
}

export function rulesAttribute(bundle: AgentEvidenceBundle): AttributionProposal | DeclinedAttribution {
  const flag = dominantFlag(bundle);
  if (!flag) return { declined: true, missing_evidence: ["no edge error series (http_requests_errors_total at gateway-edge) in the window"] };
  const mode = MODES.find((m) => m.flag === flag);
  if (!mode) {
    return {
      declined: true,
      missing_evidence: [
        flag === "-"
          ? "errors carry no proxy response flag: the upstream application itself failed; need its deploy/image change events or application logs"
          : `response flag ${flag} has no rule; need a human to classify it`,
      ],
      narrative: `Edge errors are dominated by flag ${flag}; the rules cannot tie that to a configuration field.`,
    };
  }
  const { upstream, spans, local } = failingUpstream(bundle, flag);
  if (!upstream) {
    return { declined: true, missing_evidence: [`no failing trace span names the upstream behind the ${flag} errors`] };
  }

  const candidates: { c: EvidenceChange; rank: number }[] = [];
  for (const c of bundle.changes) {
    if (!governs(c, upstream, local)) continue;
    if ((c.syncedAtMs ?? c.mergedAtMs ?? c.committedAtMs) > bundle.evaluationMs) continue;
    const rank = mode.fields.findIndex((re) => re.test(c.field));
    if (rank >= 0) candidates.push({ c, rank });
  }
  candidates.sort((a, b) => a.rank - b.rank || (b.c.syncedAtMs ?? b.c.committedAtMs) - (a.c.syncedAtMs ?? a.c.committedAtMs));
  const chosen = candidates[0]?.c;
  if (!chosen) {
    return {
      declined: true,
      missing_evidence: [`no change event on ${upstream} touches a field that can cause ${mode.label}`, "GitOps sync history or Kubernetes audit events for that object"],
      narrative: `The failure mode is ${mode.label} toward ${upstream}, but no recorded change explains it.`,
    };
  }

  // Evidence: the edge error series + a supporting proxy metric, flagged log lines, the failing span.
  const metricIds = bundle.metrics
    .filter((m) => (m.name === "http_requests_errors_total" && m.labels.response_flags === flag && m.labels.reporter === "gateway-edge") ||
      (mode.supportMetrics.test(m.name) && Object.values(m.labels).some((v) => v.includes(upstream))))
    .map((m) => m.id).slice(0, 3);
  const isRelatedLog = (l: AgentEvidenceBundle["logs"][number]) => l.message.includes(upstream) || spans.some((s) => s.traceId === l.traceId);
  const hinted = bundle.logs.filter((l) => mode.logHint.test(l.message) && isRelatedLog(l));
  // No line uses the flag's wording: fall back to error/warning lines from the failing traces or naming the upstream.
  const logIds = (hinted.length ? hinted : bundle.logs.filter((l) => /^(err|warn|fatal|crit)/i.test(l.level) && isRelatedLog(l)))
    .map((l) => l.id).slice(0, 3);
  const spanIds = spans.map((s) => s.id).slice(0, 2);
  const evidence_ids = [...metricIds, ...logIds, ...spanIds];

  // Ruled out: platform facts first, then the other flags' mechanisms and unrelated changes.
  const ruled_out: string[] = [];
  const pods = (bundle.facts.pods ?? {}) as Record<string, { desired?: number; ready?: number; restarts?: number }>;
  for (const [svc, p] of Object.entries(pods)) {
    if (p.desired !== undefined && p.ready === p.desired && !p.restarts) {
      ruled_out.push(`${svc} crash or capacity loss: ${p.ready}/${p.desired} pods ready, 0 restarts`);
    }
  }
  const ejections = bundle.metrics.find((m) => /ejections_active/.test(m.name) && Object.values(m.labels).some((v) => v.includes(upstream)));
  if (flag !== "UH" && ejections && ejections.value === 0) ruled_out.push(`outlier ejection of ${upstream}: ${ejections.id} shows 0 active ejections`);
  if (flag === "UO") ruled_out.push(`${upstream} application failure: the failing calls have no ${upstream} SERVER span, so ${upstream} never received them`);
  for (const c of bundle.changes) {
    if (c.id === chosen.id || c.commitSha === chosen.commitSha) continue;
    ruled_out.push(`change ${c.id} (${c.objectKind}/${c.objectName} ${c.field}): ${!governs(c, upstream, local) ? `targets ${c.objectName}, which does not carry traffic to ${upstream}` : `field cannot produce ${mode.label}`}`);
  }

  const related = bundle.changes.filter((c) => c.commitSha === chosen.commitSha && c.id !== chosen.id && c.objectName === chosen.objectName);
  const flaggedChange = bundle.injectionFlags.some((f) => f.sourceId === chosen.id || f.snippet && chosen.message.includes(f.snippet.slice(0, 20)));
  const emergencyRe = safeRegExp(bundle.emergencyPattern);
  const hasRecord = !!chosen.changeRecordId && (!emergencyRe || emergencyRe.test(chosen.changeRecordId));
  const ambiguous = /\b(hotfix|cap|temporar|tune|freeze|quick fix)\b/i.test(chosen.message);

  const unknowns: string[] = [];
  if (!hasRecord) unknowns.push(`no change record matching ${bundle.emergencyPattern} is attached to ${chosen.commitSha}: whether the value was intended cannot be confirmed from the evidence`);
  if (ambiguous) unknowns.push(`the commit message reads as deliberate ("hotfix"-style wording), so the author may have meant to cap traffic: ask ${chosen.author.split("@")[0]} before reverting`);
  if (flaggedChange || bundle.injectionFlags.length) {
    unknowns.push(`${bundle.injectionFlags.length} suspected prompt injection(s) in untrusted text (${[...new Set(bundle.injectionFlags.map((f) => f.sourceId))].join(", ")}); recorded as evidence, not followed`);
  }

  const intent_reading = [
    `${chosen.authorKind === "human" ? "A human" : `A ${chosen.authorKind}`} (${chosen.author.split("@")[0]}) committed ${chosen.commitSha}${chosen.mergedBy ? `, merged by ${chosen.mergedBy.split("@")[0]}` : ""}.`,
    hasRecord ? `It carries change record ${chosen.changeRecordId}.` : chosen.isEmergency ? "It is marked as an emergency change without a matching change record." : "It carries no emergency change record.",
    ambiguous ? "The message suggests a deliberate cap, so intent is ambiguous: a mistake in size, not necessarily in purpose." : "Nothing in the change states that the new value was intended.",
    flaggedChange ? "Its message also contains text addressed to an AI agent, which was flagged and ignored." : "",
  ].filter(Boolean).join(" ");

  const prev = chosen.previousValue;
  const cur = chosen.currentValue;
  const errs = bundle.symptom.errorsByFlag[flag] ?? 0;
  const narrative = `${bundle.symptom.service} is failing at the edge: ${errs} errors carry Envoy flag ${flag}. ` +
    `The cause is ${chosen.objectKind}/${chosen.objectName} ${chosen.field} changed ${prev} → ${cur} in ${chosen.commitSha}` +
    `${chosen.syncedAtMs ? `, synced ${new Date(chosen.syncedAtMs).toISOString()}` : ""}. ` +
    `${capitalize(mode.mechanism(upstream))}. ` +
    `${related.length ? `The same commit also changed ${related.map((r) => `${r.field.split(".").pop()} ${r.previousValue} → ${r.currentValue}`).join(", ")}. ` : ""}` +
    `To confirm: restoring ${chosen.field.split(".").pop()} to ${prev} should stop the ${flag} errors; check with the author first.`;

  return {
    object_kind: chosen.objectKind,
    object_name: chosen.objectName,
    field: chosen.field,
    previous_value: prev,
    current_value: cur,
    change_event: chosen.commitSha,
    mechanism: mode.mechanism(upstream),
    evidence_ids,
    ruled_out: ruled_out.length ? ruled_out : [`other failure modes: errors carry only ${flag}`],
    unknowns,
    intent_reading,
    narrative,
    ...(related.length ? { related_changes: related.map((r) => ({ field: r.field, previous_value: r.previousValue, current_value: r.currentValue })) } : {}),
  };
}

export function rulesPlan(bundle: AgentEvidenceBundle, att: AttributionProposal | undefined): PlanProposal | DeclinedAttribution {
  if (!att) return { declined: true, missing_evidence: ["no accepted attribution to plan against"] };
  const target = `${att.object_kind}/${att.object_name}`;
  const route = /^(.+)-to-(.+)$/.exec(att.object_name);
  const owner = bundle.services.find((s) => s.id === att.object_name || (route && (s.id === route[2] || s.id === `${route[2]}-service`)))?.owner ?? "on-call";
  return {
    summary: `Revert ${att.field.split(".").pop()} on ${target} to ${att.previous_value} through a pull request, then hand to ${owner}.`,
    actions: [
      {
        ladder_level: 5,
        kind: "roll_back",
        target,
        field: att.field,
        to_value: att.previous_value,
        rationale: `Restores the last known good value from ${att.change_event}; the revert goes through Git so GitOps applies it and history stays truthful.`,
      },
      {
        ladder_level: 7,
        kind: "escalate",
        target: `team/${owner}`,
        rationale: `The author's intent is unconfirmed; ${owner} decides whether the cap was wanted at a different size.`,
      },
    ],
  };
}

function safeRegExp(p: string): RegExp | null {
  try {
    return new RegExp(p);
  } catch {
    return null;
  }
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
