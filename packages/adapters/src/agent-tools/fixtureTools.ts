// The agent's tools over a loaded scenario: reads are filtered views of the fixture, proposals are kept in
// memory keyed by idempotency key, and open_revert_pr only ever produces a dry-run preview here.
// Authorization (allowlist, autonomy, kill switch, argument schema) happens in core before any call lands here.

import type { AgentToolExecutor, EvidenceChange, EvidenceLog, EvidenceMetric, EvidenceSpan } from "@ops/core/src/agent/index";
import type { ScenarioData } from "../fixtures/loadScenario";

export interface RevertPrPreview {
  dry_run: true;
  idempotency_key: string;
  change_id: string;
  repository: string;
  path: string;
  branch: string;
  title: string;
  body: string;
  diff: string[];
  duplicate: boolean;
}

export interface FixtureToolExecutor extends AgentToolExecutor {
  readonly calls: { tool: string; args: Record<string, unknown> }[];
  readonly proposals: Map<string, Record<string, unknown>>;
  readonly plans: Map<string, Record<string, unknown>>;
  readonly prs: Map<string, RevertPrPreview>;
}

export function evidenceFromScenario(data: ScenarioData) {
  const metrics: EvidenceMetric[] = data.metrics.map((m) => ({ id: m.id, name: m.name, labels: m.labels, value: m.value }));
  const logs: EvidenceLog[] = data.logs.map((l) => ({ id: l.id, service: l.service, level: l.level, message: l.message, traceId: l.traceId, tsMs: l.tsMs }));
  const spans: EvidenceSpan[] = data.spans.map((s) => ({
    id: s.id, traceId: s.traceId, spanId: s.spanId, parentSpanId: s.parentSpanId ?? null, service: s.service,
    spanKind: s.spanKind, statusCode: s.statusCode, attributes: s.attributes,
  }));
  const changes: EvidenceChange[] = data.revisions.map((r) => ({ ...r }));
  return { metrics, logs, spans, changes };
}

export function createFixtureTools(data: ScenarioData): FixtureToolExecutor {
  const ev = evidenceFromScenario(data);
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const proposals = new Map<string, Record<string, unknown>>();
  const plans = new Map<string, Record<string, unknown>>();
  const prs = new Map<string, RevertPrPreview>();

  const handlers: Record<string, (a: Record<string, unknown>) => unknown> = {
    query_metrics: (a) => {
      const labels = (a.labels ?? {}) as Record<string, string>;
      return ev.metrics.filter((m) => (!a.name || m.name === a.name) && Object.entries(labels).every(([k, v]) => m.labels[k] === v));
    },
    query_logs: (a) =>
      ev.logs.filter((l) =>
        (!a.service || l.service === a.service) && (!a.trace_id || l.traceId === a.trace_id) &&
        (!a.contains || l.message.includes(String(a.contains)))),
    get_trace: (a) => ev.spans.filter((s) => s.traceId === a.trace_id),
    list_changes: (a) =>
      ev.changes.filter((c) =>
        (!a.object_kind || c.objectKind === a.object_kind) && (!a.object_name || c.objectName === a.object_name) &&
        (a.since_ms === undefined || (c.syncedAtMs ?? c.committedAtMs) >= Number(a.since_ms)) &&
        (c.syncedAtMs ?? c.mergedAtMs ?? c.committedAtMs) <= data.evaluationMs),
    propose_attribution: (a) => record(proposals, a, "proposal"),
    propose_plan: (a) => record(plans, a, "plan"),
    open_revert_pr: (a) => {
      if (a.dry_run !== true) throw new Error("open_revert_pr: the fixture executor only supports dry_run; real PRs go through the safety gate");
      const key = String(a.idempotency_key);
      const existing = prs.get(key);
      if (existing) return { ...existing, duplicate: true };
      const change = ev.changes.find((c) => c.id === a.change_id || c.commitSha === a.change_id);
      if (!change) throw new Error(`open_revert_pr: unknown change ${String(a.change_id)}`);
      // A revert restores every field the commit changed in that file, not just the attributed one.
      const sameCommit = ev.changes.filter((c) => c.commitSha === change.commitSha && c.path === change.path);
      const preview: RevertPrPreview = {
        dry_run: true,
        idempotency_key: key,
        change_id: change.id,
        repository: change.repository,
        path: change.path,
        branch: `revert/${change.commitSha}-${String(a.incident_id).toLowerCase()}`,
        title: `Revert ${change.commitSha}: restore ${change.objectKind}/${change.objectName} (${String(a.incident_id)})`,
        body: `Reverts ${change.commitSha} for incident ${String(a.incident_id)}. Proposed by the agent; a human must review and merge.`,
        diff: sameCommit.flatMap((c) => [`- ${c.field}: ${c.currentValue}`, `+ ${c.field}: ${c.previousValue}`]),
        duplicate: false,
      };
      prs.set(key, preview);
      return preview;
    },
  };

  return {
    calls,
    proposals,
    plans,
    prs,
    async call(tool, args) {
      calls.push({ tool, args });
      const h = handlers[tool];
      if (!h) throw new Error(`fixture executor has no tool "${tool}"`);
      return h(args);
    },
  };
}

function record(store: Map<string, Record<string, unknown>>, a: Record<string, unknown>, field: string) {
  const key = String(a.idempotency_key);
  const existing = store.get(key);
  if (existing) return { ...existing, duplicate: true };
  const rec = { idempotency_key: key, incident_id: a.incident_id, [field]: a[field], status: "awaiting_human", duplicate: false };
  store.set(key, rec);
  return rec;
}
