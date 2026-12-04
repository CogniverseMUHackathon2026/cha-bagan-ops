// One ChangeEventSource adapter per R10 source, each behind the same core port. An adapter reads its vendor
// records through a small reader interface (fixture-backed here; a live Git/Argo CD/Kubernetes/flag-service client
// implements the same reader), normalises them at the boundary and applies the query. A source that cannot be
// reached throws ChangeSourceUnavailableError: the core then reports it as "unknown, not absent".

import { matchesChangeQuery, type ChangeEventSource, type ChangeQuery, type ChangeSource, type ConfigRevision } from "@ops/core";
import {
  normalizeFlagChange,
  normalizeGitCommit,
  normalizeGitOpsSync,
  normalizeK8sAudit,
  type FlagChangeRecord,
  type GitCommitRecord,
  type GitOpsSyncRecord,
  type K8sAuditRecord,
} from "./native";

export class ChangeSourceUnavailableError extends Error {
  constructor(
    readonly source: ChangeSource,
    readonly sourceName: string,
    reason: string,
  ) {
    super(`${sourceName} (${source}) unavailable: ${reason}`);
  }
}

export interface GitCommitReader {
  commits(runId: string, repository: string): Promise<GitCommitRecord[]>;
}
export interface GitOpsSyncReader {
  syncs(runId: string, controller: string): Promise<GitOpsSyncRecord[]>;
}
export interface K8sAuditReader {
  auditEvents(runId: string, cluster: string): Promise<K8sAuditRecord[]>;
}
export interface FlagChangeReader {
  flagChanges(runId: string, service: string): Promise<FlagChangeRecord[]>;
}

abstract class SourceAdapter<R> implements ChangeEventSource {
  abstract readonly source: ChangeSource;
  constructor(readonly name: string) {}
  protected abstract read(runId: string): Promise<R[]>;
  protected abstract normalize(record: R): ConfigRevision[];

  async listChanges(runId: string, filter: ChangeQuery = {}): Promise<ConfigRevision[]> {
    const records = await this.read(runId);
    return records.flatMap((r) => this.normalize(r)).filter((r) => matchesChangeQuery(r, filter));
  }
}

/** Git commits in one repository (e.g. infra/mesh, infra/services). */
export class GitCommitSource extends SourceAdapter<GitCommitRecord> {
  readonly source = "git" as const;
  constructor(
    private readonly reader: GitCommitReader,
    repository: string,
  ) {
    super(repository);
  }
  protected read(runId: string) {
    return this.reader.commits(runId, this.name);
  }
  protected normalize(r: GitCommitRecord) {
    return normalizeGitCommit(r);
  }
}

/** Syncs applied by one GitOps controller (e.g. argocd-mesh). */
export class GitOpsSyncSource extends SourceAdapter<GitOpsSyncRecord> {
  readonly source = "gitops" as const;
  constructor(
    private readonly reader: GitOpsSyncReader,
    controller: string,
  ) {
    super(controller);
  }
  protected read(runId: string) {
    return this.reader.syncs(runId, this.name);
  }
  protected normalize(r: GitOpsSyncRecord) {
    return normalizeGitOpsSync(r);
  }
}

/** Kubernetes API-server audit events of one cluster (kubectl patch, HPA scale, controller writes). */
export class KubernetesAuditSource extends SourceAdapter<K8sAuditRecord> {
  readonly source = "k8s_audit" as const;
  constructor(
    private readonly reader: K8sAuditReader,
    cluster: string,
  ) {
    super(cluster);
  }
  protected read(runId: string) {
    return this.reader.auditEvents(runId, this.name);
  }
  protected normalize(r: K8sAuditRecord) {
    return normalizeK8sAudit(r);
  }
}

/** Flag flips and targeting changes from one feature-flag service. */
export class FeatureFlagSource extends SourceAdapter<FlagChangeRecord> {
  readonly source = "feature_flag" as const;
  constructor(
    private readonly reader: FlagChangeReader,
    service: string,
  ) {
    super(service);
  }
  protected read(runId: string) {
    return this.reader.flagChanges(runId, this.name);
  }
  protected normalize(r: FlagChangeRecord) {
    return normalizeFlagChange(r);
  }
}
