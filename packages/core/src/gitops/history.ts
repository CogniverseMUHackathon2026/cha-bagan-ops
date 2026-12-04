// Repository history → field-level change records → R10 ConfigRevisions.
//
// A commit is read as: who wrote it (author), who committed/merged it, when, which files, and which object fields
// changed (diffing the parsed manifests before and after). Principals are classified as human, bot or service account
// from the identity alone (bots by the [bot] suffix and known bot e-mail shapes; service accounts by system:serviceaccount:
// and configured names). The ConfigRevision form feeds the existing attribution engine, which ranks candidates by
// mechanism, not recency.

import type { ConfigRevision, PrincipalKind } from "../types";
import { diffObjects, specRelative, type FieldDiff } from "./diff";
import { stableId, type ManifestObject } from "./model";

export interface GitIdentity {
  name: string;
  email: string;
}

export interface CommitInfo {
  sha: string;
  parents: string[];
  author: GitIdentity;
  committer: GitIdentity;
  authoredAtMs: number;
  committedAtMs: number;
  message: string;
  files: string[];
  /** From the Git host when known: the PR that brought the commit in and who merged it. */
  pullRequest?: { number: number; mergedBy: string | null; mergedAtMs: number | null; url?: string } | null;
}

export interface FieldChangeRecord extends FieldDiff {
  id: string;
  commitSha: string;
  author: string;
  authorKind: PrincipalKind;
  committer: string;
  mergedBy: string | null;
  mergedAtMs: number | null;
  committedAtMs: number;
  message: string;
  trailers: Record<string, string>;
}

const BOT_NAME = /\[bot\]$|(^|[-_.])bot($|[-_.@])|^dependabot|^renovate|^github-actions/i;
const BOT_EMAIL = /\[bot\]@users\.noreply\.github\.com$|^bot[-+.]|[-+.]bot@|noreply@github\.com$/i;
const SERVICE_ACCOUNT = /^system:serviceaccount:|^(svc|sa|ci|cd|deploy|automation)[-_.]/i;

/** Human, bot or service account, from the identity alone; `serviceAccounts` adds names the organisation knows. */
export function classifyGitIdentity(id: GitIdentity, serviceAccounts: readonly string[] = []): PrincipalKind {
  const name = id.name.trim();
  const email = id.email.trim();
  if (serviceAccounts.some((s) => s.toLowerCase() === name.toLowerCase() || s.toLowerCase() === email.toLowerCase())) return "service_account";
  if (SERVICE_ACCOUNT.test(name) || SERVICE_ACCOUNT.test(email)) return "service_account";
  if (BOT_NAME.test(name) || BOT_EMAIL.test(email)) return "bot";
  return "human";
}

/** Git trailers ("Change-Record: CHG-2291", "Emergency: true") from the last paragraph of a commit message. */
export function parseTrailers(message: string): Record<string, string> {
  const paras = message.replace(/\r\n/g, "\n").trim().split(/\n\s*\n/);
  const last = paras.length > 1 ? paras[paras.length - 1] : "";
  const out: Record<string, string> = {};
  for (const line of last.split("\n")) {
    const m = /^([A-Za-z][\w-]*):\s*(.+)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

/** GitHub's web-flow committer is not a merger. */
const isPlatformCommitter = (c: GitIdentity) => /^(GitHub|GitLab|web-flow)$/i.test(c.name) || /noreply@github\.com$/i.test(c.email);

/** Field changes a commit made, from the parsed objects of its changed files before (parent) and after. */
export function fieldChangesOf(commit: CommitInfo, before: ManifestObject[], after: ManifestObject[], serviceAccounts: readonly string[] = []): FieldChangeRecord[] {
  const trailers = parseTrailers(commit.message);
  const authorKind = classifyGitIdentity(commit.author, serviceAccounts);
  const mergedBy = commit.pullRequest?.mergedBy ?? (commit.parents.length > 1 && !isPlatformCommitter(commit.committer) ? commit.committer.email || commit.committer.name : null);
  return diffObjects(before, after).map((d) => ({
    ...d,
    id: stableId("GIT", commit.sha, d.objectKey, d.field),
    commitSha: commit.sha,
    author: commit.author.email || commit.author.name,
    authorKind,
    committer: commit.committer.email || commit.committer.name,
    mergedBy,
    mergedAtMs: commit.pullRequest?.mergedAtMs ?? null,
    committedAtMs: commit.committedAtMs,
    message: commit.message,
    trailers,
  }));
}

const ISTIO_KINDS = new Set(["DestinationRule", "VirtualService", "Gateway", "ServiceEntry", "Sidecar", "PeerAuthentication", "EnvoyFilter"]);

/** The R10 field convention: Istio objects spec-relative (trafficPolicy.…), workloads and ConfigMaps by full path. */
export const revisionField = (objectKind: string, field: string) => (ISTIO_KINDS.has(objectKind) ? specRelative(field) : field);

export interface RevisionMapping {
  /** Full repository name, e.g. "acme/platform-gitops". */
  repository: string;
  /**
   * GitOps application roots inside the repository (e.g. "infra/mesh"). A file under a root is reported with that
   * root as its repository and the remainder as its path, matching how the GitOps controller names its source.
   */
  appRoots: readonly string[];
  /** When the controller applied each revision, when known (sha → ms). */
  syncedAt?: (sha: string) => number | undefined;
}

/** Field changes as ConfigRevisions for the attribution engine. Metadata-only churn (labels/annotations) is kept: it is a candidate the engine rules out. */
export function toConfigRevisions(changes: FieldChangeRecord[], map: RevisionMapping): ConfigRevision[] {
  return changes
    .filter((c) => c.after !== null) // a removed field is not a value the cluster now holds
    .map((c) => {
      const root = map.appRoots.find((r) => c.path === r || c.path.startsWith(`${r.replace(/\/$/, "")}/`));
      return {
        id: c.id,
        source: "git" as const,
        repository: root ? root.replace(/\/$/, "") : map.repository,
        path: root ? c.path.slice(root.replace(/\/$/, "").length + 1) : c.path,
        objectKind: c.objectKind,
        objectName: c.objectName,
        field: revisionField(c.objectKind, c.field),
        previousValue: c.before ?? "",
        currentValue: c.after ?? "",
        commitSha: c.commitSha.slice(0, 7),
        author: c.author,
        authorKind: c.authorKind,
        mergedBy: c.mergedBy ?? undefined,
        committedAtMs: c.committedAtMs,
        mergedAtMs: c.mergedAtMs ?? undefined,
        syncedAtMs: map.syncedAt?.(c.commitSha),
        message: c.message,
        isEmergency: /^true$/i.test(c.trailers.Emergency ?? ""),
        changeRecordId: c.trailers["Change-Record"],
      };
    });
}
