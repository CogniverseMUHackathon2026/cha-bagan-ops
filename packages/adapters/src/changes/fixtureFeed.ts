// Fixture-backed change feeds: serve each run's config_revisions as the vendor records the four real sources would
// return (Git commits grouped by SHA, GitOps sync operations, Kubernetes audit events, flag audit-log entries), so
// the R10 adapters run through their real normalisers. The declared source inventory (context.change_sources,
// scenario K declares all of them) decides which adapter instances exist and which are unreachable.

import type { ChangeEventSource, ChangeSource, ConfigRevision } from "@ops/core";
import { MultiSourceChangeEvent } from "@ops/core";
import type { ScenarioData } from "../fixtures/loadScenario";
import {
  CHANGE_CAUSE_ANNOTATION,
  CHANGE_RECORD_ANNOTATION,
  ChangeFormatError,
  type FlagChangeRecord,
  type GitCommitRecord,
  type GitOpsSyncRecord,
  type K8sAuditRecord,
} from "./native";
import {
  ChangeSourceUnavailableError,
  FeatureFlagSource,
  GitCommitSource,
  GitOpsSyncSource,
  KubernetesAuditSource,
  type FlagChangeReader,
  type GitCommitReader,
  type GitOpsSyncReader,
  type K8sAuditReader,
} from "./sources";

export interface DeclaredChangeSource {
  source: ChangeSource;
  name: string;
  reachable: boolean;
  /** false: not in the run's declared inventory, added because the run holds changes from it. */
  declared: boolean;
}

const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());
const accountType = (r: ConfigRevision) => (r.authorKind === "bot" ? "Bot" : r.authorKind === "service_account" ? "ServiceAccount" : "User") as "User" | "Bot" | "ServiceAccount";

// ---------- core → vendor (the fixture plays the source's API) ----------

export function gitCommitsOf(revisions: ConfigRevision[]): GitCommitRecord[] {
  const out = new Map<string, GitCommitRecord>();
  for (const r of revisions) {
    const key = JSON.stringify([r.repository, r.commitSha, r.committedAtMs, r.author, r.message, r.mergedBy, r.mergedAtMs, r.syncedAtMs, r.isEmergency, r.changeRecordId]);
    let c = out.get(key);
    if (!c) {
      const trailers: Record<string, string> = {};
      if (r.changeRecordId) trailers["Change-Record"] = r.changeRecordId;
      if (r.isEmergency) trailers.Emergency = "true";
      c = {
        sha: r.commitSha,
        repository: r.repository,
        message: r.message,
        author: { name: r.author, type: accountType(r) },
        committedAt: iso(r.committedAtMs)!,
        ...(r.mergedBy ? { mergedBy: r.mergedBy } : {}),
        ...(r.mergedAtMs !== undefined ? { mergedAt: iso(r.mergedAtMs) } : {}),
        ...(r.syncedAtMs !== undefined ? { deployedAt: iso(r.syncedAtMs) } : {}),
        trailers,
        changes: [],
      };
      out.set(key, c);
    }
    c.changes.push({ eventId: r.id, path: r.path, objectKind: r.objectKind, objectName: r.objectName, field: r.field, before: r.previousValue, after: r.currentValue });
  }
  return [...out.values()];
}

export function gitopsSyncsOf(revisions: ConfigRevision[], controller: string): GitOpsSyncRecord[] {
  return revisions.map((r) => ({
    controller,
    phase: "Succeeded",
    syncResult: { revision: r.commitSha, source: { repoURL: r.repository, path: r.path } },
    revisionMetadata: {
      author: r.author,
      authorType: accountType(r),
      date: iso(r.committedAtMs)!,
      message: r.message,
      ...(r.mergedBy ? { mergedBy: r.mergedBy } : {}),
      ...(r.mergedAtMs !== undefined ? { mergedAt: iso(r.mergedAtMs) } : {}),
      ...(r.changeRecordId ? { changeRecord: r.changeRecordId } : {}),
      ...(r.isEmergency ? { emergency: true } : {}),
    },
    ...(r.syncedAtMs !== undefined ? { finishedAt: iso(r.syncedAtMs) } : {}),
    resources: [{ eventId: r.id, kind: r.objectKind, name: r.objectName, field: r.field, before: r.previousValue, after: r.currentValue }],
  }));
}

export function auditEventsOf(revisions: ConfigRevision[]): K8sAuditRecord[] {
  return revisions.map((r) => {
    const m = /^namespaces\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(r.path);
    if (!m || m[3] !== r.objectName) throw new ChangeFormatError("k8s_audit", `${r.id}: path "${r.path}" is not namespaces/<ns>/<resource>/<name>`);
    const sa = r.authorKind === "service_account";
    return {
      kind: "Event",
      apiVersion: "audit.k8s.io/v1",
      auditID: r.commitSha.replace(/^audit-/, ""),
      stage: "ResponseComplete",
      verb: "patch",
      user: { username: r.author, ...(sa ? { groups: ["system:serviceaccounts"] } : {}) },
      objectRef: { resource: m[2], namespace: m[1], name: m[3] },
      requestReceivedTimestamp: iso(r.committedAtMs)!,
      stageTimestamp: iso(r.syncedAtMs ?? r.committedAtMs)!,
      annotations: { [CHANGE_CAUSE_ANNOTATION]: r.message, ...(r.changeRecordId ? { [CHANGE_RECORD_ANNOTATION]: r.changeRecordId } : {}) },
      diff: { field: r.field, before: r.previousValue, after: r.currentValue },
      eventId: r.id,
    };
  });
}

export function flagChangesOf(revisions: ConfigRevision[]): FlagChangeRecord[] {
  return revisions.map((r) => {
    const p = /^projects\/([^/]+)\/flags\/(.+)$/.exec(r.path);
    const f = /^environments\.([^.]+)\.(.+)$/.exec(r.field);
    if (!p || p[2] !== r.objectName || !f) throw new ChangeFormatError("feature_flag", `${r.id}: expected path projects/<p>/flags/<key> and field environments.<env>.<attribute>`);
    return {
      eventId: r.id,
      service: r.repository,
      changeId: r.commitSha,
      project: p[1],
      flagKey: p[2],
      environment: f[1],
      attribute: f[2],
      before: r.previousValue,
      after: r.currentValue,
      member: { email: r.author, kind: r.authorKind === "human" ? "member" : r.authorKind === "bot" ? "token" : "service" },
      date: iso(r.committedAtMs)!,
      ...(r.syncedAtMs !== undefined ? { appliedAt: iso(r.syncedAtMs) } : {}),
      comment: r.message,
      ...(r.changeRecordId ? { changeRecord: r.changeRecordId } : {}),
      ...(r.isEmergency ? { emergency: true } : {}),
    };
  });
}

// ---------- the feed ----------

const DEFAULT_NAMES: Record<ChangeSource, string> = {
  git: "infra/mesh",
  gitops: "gitops-controller",
  k8s_audit: "kubernetes-audit",
  feature_flag: "feature-flags",
};

/** What the feed reads of a run: its recorded changes and its context (the declared source inventory). */
export type ChangeFeedRun = Pick<ScenarioData, "revisions" | "context">;

/** Serves every registered run's changes through the four vendor readers (a fixture, or a stored replay run). */
export class FixtureChangeFeed implements GitCommitReader, GitOpsSyncReader, K8sAuditReader, FlagChangeReader {
  private readonly runs = new Map<string, ChangeFeedRun>();

  static fromScenario(data: ScenarioData, runId: string = data.id): FixtureChangeFeed {
    return new FixtureChangeFeed().add(runId, data);
  }

  add(runId: string, data: ChangeFeedRun): this {
    this.runs.set(runId, data);
    return this;
  }

  /** The run's source inventory: declared sources (context.change_sources) plus any source the run holds changes from. */
  inventory(runId: string): DeclaredChangeSource[] {
    const d = this.runs.get(runId);
    if (!d) return [];
    const out: DeclaredChangeSource[] = [];
    const ctx = d.context as Record<string, unknown>;
    const declared = Array.isArray(ctx.change_sources) ? (ctx.change_sources as Record<string, unknown>[]) : [];
    for (const x of declared) {
      const source = String(x.source) as ChangeSource;
      const name = String(x.repository ?? x.controller ?? x.cluster ?? x.service ?? x.name ?? source);
      out.push({ source, name, reachable: x.reachable !== false, declared: true });
    }
    const has = (source: ChangeSource, name?: string) => out.some((o) => o.source === source && (name === undefined || o.name === name));
    const gitops = ctx.gitops as Record<string, unknown> | undefined;
    for (const r of d.revisions) {
      if (r.source === "git" && !has("git", r.repository)) out.push({ source: "git", name: r.repository, reachable: true, declared: false });
      if (r.source === "feature_flag" && !has("feature_flag", r.repository)) out.push({ source: "feature_flag", name: r.repository, reachable: true, declared: false });
      if (r.source === "gitops" && !has("gitops")) out.push({ source: "gitops", name: String(gitops?.controller ?? DEFAULT_NAMES.gitops), reachable: true, declared: false });
      if (r.source === "k8s_audit" && !has("k8s_audit")) out.push({ source: "k8s_audit", name: DEFAULT_NAMES.k8s_audit, reachable: true, declared: false });
    }
    if (declared.length === 0) {
      // No declared inventory: still search all four sources, so "every source searched" lists them.
      if (!has("git")) out.push({ source: "git", name: String(gitops?.repository ?? DEFAULT_NAMES.git), reachable: true, declared: false });
      if (!has("gitops")) out.push({ source: "gitops", name: String(gitops?.controller ?? DEFAULT_NAMES.gitops), reachable: true, declared: false });
      if (!has("k8s_audit")) out.push({ source: "k8s_audit", name: DEFAULT_NAMES.k8s_audit, reachable: true, declared: false });
      if (!has("feature_flag")) out.push({ source: "feature_flag", name: DEFAULT_NAMES.feature_flag, reachable: true, declared: false });
    }
    return out;
  }

  /** Revisions of `source` an adapter named `name` serves (unknown run → none; unreachable → throws). */
  private slice(runId: string, source: ChangeSource, name: string): ConfigRevision[] {
    const d = this.runs.get(runId);
    if (!d) return [];
    const inv = this.inventory(runId).filter((i) => i.source === source);
    const me = inv.find((i) => i.name === name);
    if (me && !me.reachable) throw new ChangeSourceUnavailableError(source, name, "declared unreachable for this run");
    const revs = d.revisions.filter((r) => r.source === source);
    if (source === "git" || source === "feature_flag") return revs.filter((r) => r.repository === name);
    // One controller / one cluster per run: the first reachable instance of the source serves its changes.
    const owner = inv.find((i) => i.reachable)?.name;
    return owner === name ? revs : [];
  }

  async commits(runId: string, repository: string) {
    return gitCommitsOf(this.slice(runId, "git", repository));
  }
  async syncs(runId: string, controller: string) {
    return gitopsSyncsOf(this.slice(runId, "gitops", controller), controller);
  }
  async auditEvents(runId: string, cluster: string) {
    return auditEventsOf(this.slice(runId, "k8s_audit", cluster));
  }
  async flagChanges(runId: string, service: string) {
    return flagChangesOf(this.slice(runId, "feature_flag", service));
  }
}

/** One adapter per source instance in the run's inventory (scenario K: 2 Git repositories, 1 GitOps controller, 1 cluster, 1 flag service). */
export function fixtureChangeSources(feed: FixtureChangeFeed, runId: string): ChangeEventSource[] {
  return feed.inventory(runId).map((i) => {
    switch (i.source) {
      case "git":
        return new GitCommitSource(feed, i.name);
      case "gitops":
        return new GitOpsSyncSource(feed, i.name);
      case "k8s_audit":
        return new KubernetesAuditSource(feed, i.name);
      case "feature_flag":
        return new FeatureFlagSource(feed, i.name);
      default:
        throw new Error(`unknown change source "${String(i.source)}"`);
    }
  });
}

/** The ChangeEvent port for one fixture run, over its four kinds of source adapters. */
export function fixtureChangeEvent(data: ScenarioData, runId: string = data.id): MultiSourceChangeEvent {
  return new MultiSourceChangeEvent(fixtureChangeSources(FixtureChangeFeed.fromScenario(data, runId), runId));
}
