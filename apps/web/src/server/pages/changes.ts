// Changes page: config revisions of one replay grouped into commits, annotated with what attribution
// concluded about each (cause, related, amplifier, ruled out) and the timing against failure onset.

import type { ConfigRevision } from "@ops/core";
import { runView } from "./data";

export type Verdict = "cause" | "related" | "amplifier" | "ruled_out" | "unranked";

export interface FieldChange {
  revisionId: string;
  objectKind: string;
  objectName: string;
  field: string;
  previousValue: string;
  currentValue: string;
  verdict: Verdict;
  rank: number | null;
  fitReason: string | null;
}

export interface CommitView {
  key: string;
  sha: string;
  source: ConfigRevision["source"];
  repository: string;
  paths: string[];
  message: string;
  author: string;
  authorKind: string;
  mergedBy: string | null;
  mergedByKind: string | null;
  committedAtMs: number;
  mergedAtMs: number | null;
  syncedAtMs: number | null;
  effectiveAtMs: number;
  minutesBeforeOnset: number | null;
  isEmergency: boolean;
  changeRecord: { id: string; type?: string; status?: string; openedBy?: string } | null;
  verdict: Verdict;
  fields: FieldChange[];
}

export interface ChangesView {
  scenarioId: string;
  title: string;
  kind: string;
  status: string;
  summary: string;
  onsetMs: number | null;
  evaluationMs: number;
  commits: CommitView[];
  revisionCount: number;
  ruledOut: { alternative: string; reason: string }[];
  intent: { reading: string; hints: string[]; declaredEmergency: boolean; changeRecordId?: string };
  unknowns: string[];
  missingEvidence: string[];
  mechanism: { label: string; signal: string; caller: string | null; upstream: string | null } | null;
  runtimeCause: { object: string; field: string; from: string; to: string; description: string; observedBy: string[] } | null;
  externalUpstream: string | null;
}

const RANK: Record<Verdict, number> = { cause: 0, related: 1, amplifier: 2, unranked: 3, ruled_out: 4 };

export async function loadChanges(scenarioId: string): Promise<ChangesView | null> {
  const v = await runView(scenarioId);
  if (!v) return null;
  const a = v.attribution;
  const causeRev = a.cause?.changeEvent.kind === "revision" ? a.cause.changeEvent.revisionId : null;
  const related = new Set(
    a.relatedChanges.flatMap((r) => (r.changeEvent.kind === "revision" ? [r.changeEvent.revisionId] : [])),
  );
  const cand = new Map(a.candidates.map((c) => [c.revision.id, c]));
  const records = (((v.context as { change_records?: unknown[] }).change_records ?? []) as Record<string, unknown>[]).map((c) => ({
    id: String(c.id),
    type: c.type as string | undefined,
    status: c.status as string | undefined,
    openedBy: (c.opened_by ?? c.openedBy) as string | undefined,
  }));

  const verdictOf = (r: ConfigRevision): Verdict => {
    if (r.id === causeRev) return "cause";
    if (related.has(r.id)) return "related";
    const c = cand.get(r.id);
    if (!c) return "unranked";
    if (c.fit === "amplifier") return "amplifier";
    if (c.fit === "none") return "ruled_out";
    return a.kind === "attributed" ? "related" : "unranked";
  };

  const groups = new Map<string, CommitView>();
  for (const r of v.revisions) {
    const key = `${r.source}:${r.commitSha}`;
    const c = cand.get(r.id);
    const field: FieldChange = {
      revisionId: r.id,
      objectKind: r.objectKind,
      objectName: r.objectName,
      field: r.field,
      previousValue: r.previousValue,
      currentValue: r.currentValue,
      verdict: verdictOf(r),
      rank: c?.rank ?? null,
      fitReason: c?.fitReason ?? null,
    };
    let g = groups.get(key);
    if (!g) {
      const effective = c?.timing.effectiveAtMs ?? r.syncedAtMs ?? r.mergedAtMs ?? r.committedAtMs;
      g = {
        key,
        sha: r.commitSha,
        source: r.source,
        repository: r.repository,
        paths: [],
        message: r.message,
        author: r.author,
        authorKind: c?.principals.authorKind ?? r.authorKind,
        mergedBy: r.mergedBy ?? null,
        mergedByKind: c?.principals.mergedByKind ?? null,
        committedAtMs: r.committedAtMs,
        mergedAtMs: r.mergedAtMs ?? null,
        syncedAtMs: r.syncedAtMs ?? null,
        effectiveAtMs: effective,
        minutesBeforeOnset: c?.timing.minutesBeforeOnset ?? (a.onsetMs ? (a.onsetMs - effective) / 60_000 : null),
        isEmergency: r.isEmergency,
        changeRecord: r.changeRecordId ? (records.find((x) => x.id === r.changeRecordId) ?? { id: r.changeRecordId }) : null,
        verdict: field.verdict,
        fields: [],
      };
      groups.set(key, g);
    }
    if (!g.paths.includes(r.path)) g.paths.push(r.path);
    g.fields.push(field);
    if (RANK[field.verdict] < RANK[g.verdict]) g.verdict = field.verdict;
  }
  for (const g of groups.values()) g.fields.sort((x, y) => RANK[x.verdict] - RANK[y.verdict] || (x.rank ?? 99) - (y.rank ?? 99));
  const commits = [...groups.values()].sort((x, y) => y.effectiveAtMs - x.effectiveAtMs);

  const runtime =
    a.cause && a.cause.changeEvent.kind === "runtime"
      ? {
          object: `${a.cause.objectKind}/${a.cause.objectName}`,
          field: a.cause.field,
          from: a.cause.previousValue,
          to: a.cause.currentValue,
          description: a.cause.changeEvent.description,
          observedBy: a.cause.changeEvent.observedBy,
        }
      : null;

  return {
    scenarioId,
    title: v.run.title,
    kind: a.kind,
    status: a.status,
    summary: a.summary,
    onsetMs: a.onsetMs,
    evaluationMs: v.run.evaluationMs,
    commits,
    revisionCount: v.revisions.length,
    ruledOut: a.ruledOut,
    intent: { reading: a.intent.reading, hints: a.intent.hints, declaredEmergency: a.intent.declaredEmergency, changeRecordId: a.intent.changeRecordId },
    unknowns: a.unknowns,
    missingEvidence: a.missingEvidence,
    mechanism: a.mechanism ? { label: a.mechanism.label, signal: a.mechanism.signal, caller: a.mechanism.caller, upstream: a.mechanism.upstream } : null,
    runtimeCause: runtime,
    externalUpstream: a.externalUpstream,
  };
}
