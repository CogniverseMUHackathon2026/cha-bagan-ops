// R10 change ingestion across the four sources the statement names (Git, GitOps, Kubernetes audit, feature flags).
// Each source is its own ChangeEventSource adapter (vendor format → ConfigRevision at the boundary). This module is
// the core side: it searches every source, validates what comes back, records per source what it returned or that
// it was unreachable (unknown, not absent), and exposes the union through the ChangeEvent port. It also turns a
// revision into the attribution's CauseChangeEvent and the search into PlatformFacts.changeSources.

import type { CauseChangeEvent } from "../attribution/attribute";
import type { ChangeSourceInfo } from "../attribution/facts";
import type { ChangeEvent, ChangeEventSource, ChangeQuery } from "../ports";
import type { ChangeSource, ConfigRevision } from "../types";

/** The four R10 sources, in the order they are searched and reported. */
export const CHANGE_SOURCES: readonly ChangeSource[] = ["git", "gitops", "k8s_audit", "feature_flag"];

export const CHANGE_SOURCE_LABEL: Record<ChangeSource, string> = {
  git: "Git commits",
  gitops: "GitOps controller syncs",
  k8s_audit: "Kubernetes audit events",
  feature_flag: "Feature-flag changes",
};

export interface ChangeSearchEntry {
  source: ChangeSource;
  name: string;
  reachable: boolean;
  returned: number;
  revisionIds: string[];
  /** Records the adapter returned that failed validation (never passed on). */
  rejected: { id: string; problems: string[] }[];
  error?: string;
  note: string;
}

export interface ChangeSearchResult {
  revisions: ConfigRevision[];
  searched: ChangeSearchEntry[];
  /** Ids returned by more than one source (kept once, first source wins). */
  duplicates: string[];
}

const PRINCIPALS = new Set(["human", "bot", "service_account"]);

/** Problems with a normalised revision; empty when it is usable. An adapter bug is caught here, not in attribution. */
export function revisionProblems(r: ConfigRevision, expected?: ChangeSource): string[] {
  const p: string[] = [];
  const need = (k: keyof ConfigRevision) => {
    const v = r[k];
    if (typeof v !== "string" || !v) p.push(`${String(k)} missing`);
  };
  for (const k of ["id", "repository", "path", "objectKind", "objectName", "field", "commitSha", "author", "message"] as const) need(k);
  if (typeof r.previousValue !== "string") p.push("previousValue must be a string");
  if (typeof r.currentValue !== "string") p.push("currentValue must be a string");
  if (!CHANGE_SOURCES.includes(r.source)) p.push(`unknown source "${String(r.source)}"`);
  else if (expected && r.source !== expected) p.push(`source "${r.source}" returned by the ${expected} adapter`);
  if (!PRINCIPALS.has(r.authorKind)) p.push(`unknown authorKind "${String(r.authorKind)}"`);
  if (!Number.isFinite(r.committedAtMs)) p.push("committedAtMs not a timestamp");
  for (const k of ["mergedAtMs", "syncedAtMs"] as const) if (r[k] !== undefined && !Number.isFinite(r[k])) p.push(`${k} not a timestamp`);
  if (typeof r.isEmergency !== "boolean") p.push("isEmergency must be a boolean");
  return p;
}

export function matchesChangeQuery(r: ConfigRevision, f: ChangeQuery = {}): boolean {
  return (
    (!f.objectKind || r.objectKind === f.objectKind) &&
    (!f.objectName || r.objectName === f.objectName) &&
    (f.sinceMs === undefined || r.committedAtMs >= f.sinceMs) &&
    (f.untilMs === undefined || r.committedAtMs <= f.untilMs)
  );
}

/** Search every source concurrently. One failing source never hides another's changes. */
export async function searchChangeSources(sources: readonly ChangeEventSource[], runId: string, filter: ChangeQuery = {}): Promise<ChangeSearchResult> {
  const answers = await Promise.all(
    sources.map(async (src) => {
      try {
        return { src, revisions: await src.listChanges(runId, filter), error: undefined as string | undefined };
      } catch (e) {
        return { src, revisions: [] as ConfigRevision[], error: e instanceof Error ? e.message : String(e) };
      }
    }),
  );
  const seen = new Set<string>();
  const duplicates: string[] = [];
  const revisions: ConfigRevision[] = [];
  const searched: ChangeSearchEntry[] = [];
  const order = (s: ChangeSource) => CHANGE_SOURCES.indexOf(s);
  for (const { src, revisions: got, error } of [...answers].sort((a, b) => order(a.src.source) - order(b.src.source))) {
    const rejected: ChangeSearchEntry["rejected"] = [];
    const kept: ConfigRevision[] = [];
    for (const r of got) {
      const problems = revisionProblems(r, src.source);
      if (problems.length) rejected.push({ id: String(r?.id ?? "?"), problems });
      else if (!matchesChangeQuery(r, filter)) continue;
      else if (seen.has(r.id)) duplicates.push(r.id);
      else {
        seen.add(r.id);
        kept.push(r);
      }
    }
    revisions.push(...kept);
    const label = `${src.name} (${src.source})`;
    searched.push({
      source: src.source,
      name: src.name,
      reachable: error === undefined,
      returned: kept.length,
      revisionIds: kept.map((r) => r.id),
      rejected,
      ...(error !== undefined ? { error } : {}),
      note:
        error !== undefined
          ? `${label} was unreachable (${error}): changes there are unknown, not absent`
          : `searched ${label}: ${kept.length} change(s)${rejected.length ? `, ${rejected.length} malformed record(s) rejected` : ""}`,
    });
  }
  revisions.sort((a, b) => a.committedAtMs - b.committedAtMs || a.id.localeCompare(b.id));
  return { revisions, searched, duplicates };
}

/** The declared source inventory attribution lists as "every source searched" (PlatformFacts.changeSources). */
export function changeSourceInventory(searched: readonly ChangeSearchEntry[]): ChangeSourceInfo[] {
  return searched.map((s) => ({ source: s.source, name: s.name, reachable: s.reachable }));
}

/**
 * The ChangeEvent port over several ChangeEventSource adapters. listChanges returns the union; an unreachable
 * source does not fail the call (its absence is reported by search()). Strict mode throws instead.
 */
export class MultiSourceChangeEvent implements ChangeEvent {
  constructor(
    readonly sources: readonly ChangeEventSource[],
    private readonly opts: { failOnUnreachable?: boolean } = {},
  ) {}

  search(runId: string, filter?: ChangeQuery): Promise<ChangeSearchResult> {
    return searchChangeSources(this.sources, runId, filter);
  }

  async listChanges(runId: string, filter?: ChangeQuery): Promise<ConfigRevision[]> {
    const r = await this.search(runId, filter);
    const down = r.searched.filter((s) => !s.reachable);
    if (down.length && this.opts.failOnUnreachable) throw new Error(`change source(s) unreachable: ${down.map((d) => d.note).join("; ")}`);
    return r.revisions;
  }
}

/** The attribution's CauseChangeEvent for a revision (same fields attribute() records for a revision cause). */
export function causeChangeEventOf(r: ConfigRevision): Extract<CauseChangeEvent, { kind: "revision" }> {
  return {
    kind: "revision",
    revisionId: r.id,
    source: r.source,
    repository: r.repository,
    path: r.path,
    commitSha: r.commitSha,
    message: r.message,
    committedAtMs: r.committedAtMs,
    mergedAtMs: r.mergedAtMs,
    syncedAtMs: r.syncedAtMs,
    changeRecordId: r.changeRecordId,
  };
}
