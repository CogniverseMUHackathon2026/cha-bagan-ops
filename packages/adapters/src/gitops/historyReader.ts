// Reads a repository's history through any GitHost into field-level change records (the R10 "git" change source).
//
// Attribution of a change: the commit that WROTE it (its author), not the merge commit that brought it in. The merger
// is recorded separately (mergedBy), from the merge commit on the branch's first-parent line or from the host's PR
// lookup (GitHub squash/rebase merges). Merge commits themselves are not diffed, so a change is never counted twice.
// Bounded: at most `maxCommits` commits, `maxFilesPerCommit` manifest files per commit and `maxBytes` per file.

import { fieldChangesOf, objectsOf, type CommitInfo, type CommitSummary, type FieldChangeRecord, type GitHost, type ManifestObject } from "@ops/core";
import { MAX_MANIFEST_BYTES, parseManifestFile } from "./yaml";

export interface HistoryReadOptions {
  maxCommits?: number;
  maxFilesPerCommit?: number;
  maxBytes?: number;
  sinceMs?: number;
  untilMs?: number;
  serviceAccounts?: readonly string[];
  /** Only these path prefixes (e.g. the app roots); default every manifest file. */
  prefixes?: readonly string[];
  /** Computed field changes per sha (commits are immutable); filled by the reader for new ones. */
  cache?: {
    get(shas: string[]): Promise<Map<string, { commit: CommitInfo; fieldChanges: FieldChangeRecord[] }>>;
    put(entries: { commit: CommitInfo; fieldChanges: FieldChangeRecord[] }[]): Promise<void>;
  };
}

export interface HistoryReadResult {
  commits: CommitInfo[];
  changes: FieldChangeRecord[];
  truncated: boolean;
  /** Files skipped (too large, unparsable) with the reason, so the gap is visible. */
  skipped: { sha: string; path: string; reason: string }[];
}

const MANIFEST = /\.(ya?ml|json)$/i;

async function objectsAt(host: GitHost, repo: string, ref: string, path: string, maxBytes: number, skipped: HistoryReadResult["skipped"], sha: string): Promise<ManifestObject[]> {
  const blob = await host.readFile(repo, ref, path, maxBytes).catch(() => null);
  if (!blob) return [];
  if (blob.text === null || blob.truncated) {
    skipped.push({ sha, path, reason: blob.truncated ? `over ${maxBytes} bytes` : "binary" });
    return [];
  }
  const parsed = parseManifestFile(path, blob.text);
  if (parsed.errors.length) skipped.push({ sha, path, reason: `parse: ${parsed.errors[0].message}` });
  return objectsOf(parsed);
}

export async function readFieldHistory(host: GitHost, repo: string, ref: string, o: HistoryReadOptions = {}): Promise<HistoryReadResult> {
  const maxCommits = Math.min(o.maxCommits ?? 200, 1000);
  const maxFiles = o.maxFilesPerCommit ?? 50;
  const maxBytes = Math.min(o.maxBytes ?? MAX_MANIFEST_BYTES, MAX_MANIFEST_BYTES);
  const listed: CommitSummary[] = [];
  let truncated = false;
  for (let page = 1; listed.length < maxCommits; page++) {
    const r = await host.listCommits(repo, ref, { page, perPage: Math.min(100, maxCommits), sinceMs: o.sinceMs, untilMs: o.untilMs });
    listed.push(...r.items);
    if (!r.hasMore) break;
    if (listed.length >= maxCommits) truncated = true;
  }
  const commits = listed.slice(0, maxCommits);
  const bySha = new Map(commits.map((c) => [c.sha, c]));

  // First-parent line of the branch, and who merged each commit brought in by a merge on that line.
  const mainLine = new Set<string>();
  for (let c = commits[0]; c; c = bySha.get(c.parents[0] ?? "")!) mainLine.add(c.sha);
  const mergedInto = new Map<string, CommitSummary>();
  for (const sha of mainLine) {
    const m = bySha.get(sha)!;
    if (m.parents.length < 2) continue;
    for (let c = bySha.get(m.parents[1]); c && !mainLine.has(c.sha) && !mergedInto.has(c.sha); c = bySha.get(c.parents[0] ?? "")) mergedInto.set(c.sha, m);
  }

  const cached = o.cache ? await o.cache.get(commits.map((c) => c.sha)) : new Map();
  const fresh: { commit: CommitInfo; fieldChanges: FieldChangeRecord[] }[] = [];
  const skipped: HistoryReadResult["skipped"] = [];
  const infos: CommitInfo[] = [];
  const changes: FieldChangeRecord[] = [];

  for (const c of [...commits].reverse()) {
    if (c.parents.length > 1) continue; // merges carry no authorship of their own
    const hit = cached.get(c.sha);
    if (hit) {
      infos.push(hit.commit);
      changes.push(...hit.fieldChanges);
      continue;
    }
    const full = await host.getCommit(repo, c.sha);
    const files = (full.files ?? []).filter((f) => MANIFEST.test(f.path) && (!o.prefixes?.length || o.prefixes.some((p) => f.path.startsWith(p))));
    const merge = mergedInto.get(c.sha);
    let pullRequest: CommitInfo["pullRequest"] = null;
    if (merge) {
      const pr = await host.pullRequestForCommit(repo, merge.sha).catch(() => null);
      pullRequest = { number: pr?.number ?? 0, mergedBy: pr?.mergedBy ?? (merge.committer.email || merge.committer.name), mergedAtMs: pr?.mergedAtMs ?? merge.committedAtMs, url: pr?.url };
    } else if (mainLine.has(c.sha) && host.kind === "github") {
      const pr = await host.pullRequestForCommit(repo, c.sha).catch(() => null); // squash / rebase merges
      if (pr?.mergedBy) pullRequest = { number: pr.number, mergedBy: pr.mergedBy, mergedAtMs: pr.mergedAtMs, url: pr.url };
    }
    const info: CommitInfo = {
      sha: c.sha,
      parents: c.parents,
      author: c.author,
      committer: c.committer,
      authoredAtMs: c.authoredAtMs,
      committedAtMs: c.committedAtMs,
      message: c.message,
      files: files.map((f) => f.path),
      pullRequest,
    };
    const fc: FieldChangeRecord[] = [];
    for (const f of files.slice(0, maxFiles)) {
      const before = f.status === "added" || !c.parents[0] ? [] : await objectsAt(host, repo, c.parents[0], f.previousPath ?? f.path, maxBytes, skipped, c.sha);
      const after = f.status === "removed" ? [] : await objectsAt(host, repo, c.sha, f.path, maxBytes, skipped, c.sha);
      fc.push(...fieldChangesOf(info, before, after, o.serviceAccounts ?? []));
    }
    if (files.length > maxFiles) skipped.push({ sha: c.sha, path: "*", reason: `${files.length - maxFiles} more manifest files not read (limit ${maxFiles})` });
    infos.push(info);
    changes.push(...fc);
    fresh.push({ commit: info, fieldChanges: fc });
  }
  if (o.cache && fresh.length) await o.cache.put(fresh);
  return { commits: infos, changes, truncated, skipped };
}
