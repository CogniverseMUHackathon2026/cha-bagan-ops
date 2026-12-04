// Anti-corruption layer for R10's four change sources. Each source speaks its own vendor format; these types model
// the parts of each format the platform reads, and the normalisers translate them into the core's ConfigRevision
// at the boundary (and reject malformed records with a clear error, never guessing):
//   git          — a commit (GitHub/GitLab style) with the manifest fields it changed and its trailers
//   gitops       — a GitOps controller sync operation (Argo CD style) with the revision's metadata
//   k8s_audit    — a Kubernetes audit.k8s.io/v1 Event (ResponseComplete) for a patch/update, with the field diff
//   feature_flag — a feature-flag service audit-log entry (LaunchDarkly style) for one flag attribute
// `eventId` is the id the platform's ingestion assigned to each change (the ConfigRevision id).

import type { ChangeSource, ConfigRevision, PrincipalKind } from "@ops/core";

export class ChangeFormatError extends Error {
  constructor(
    readonly source: ChangeSource,
    message: string,
  ) {
    super(`${source}: ${message}`);
  }
}

export interface FieldChange {
  field: string;
  before: string;
  after: string;
}

// ---------- vendor shapes ----------

export interface GitCommitRecord {
  sha: string;
  repository: string;
  message: string;
  author: { name: string; type: "User" | "Bot" | "ServiceAccount" };
  committedAt: string;
  mergedBy?: string;
  mergedAt?: string;
  /** When the GitOps controller applied the commit to the cluster, when known. */
  deployedAt?: string;
  /** Commit trailers, e.g. "Change-Record: CHG-2291", "Emergency: true". */
  trailers: Record<string, string>;
  changes: (FieldChange & { eventId: string; path: string; objectKind: string; objectName: string })[];
}

export interface GitOpsSyncRecord {
  controller: string;
  application?: string;
  phase: "Succeeded" | "Failed" | "Running";
  syncResult: { revision: string; source: { repoURL: string; path: string } };
  revisionMetadata: {
    author: string;
    authorType: "User" | "Bot" | "ServiceAccount";
    date: string;
    message: string;
    mergedBy?: string;
    mergedAt?: string;
    changeRecord?: string;
    emergency?: boolean;
  };
  finishedAt?: string;
  resources: (FieldChange & { eventId: string; kind: string; name: string })[];
}

export interface K8sAuditRecord {
  kind: "Event";
  apiVersion: "audit.k8s.io/v1";
  auditID: string;
  stage: "ResponseComplete";
  verb: string;
  user: { username: string; groups?: string[] };
  userAgent?: string;
  objectRef: { resource: string; namespace?: string; name: string; apiGroup?: string };
  requestReceivedTimestamp: string;
  stageTimestamp: string;
  annotations?: Record<string, string>;
  /** The field the request changed (from the request/response objects at RequestResponse level). */
  diff: FieldChange;
  eventId: string;
}

export interface FlagChangeRecord {
  eventId: string;
  /** The flag service host, e.g. flags.kolapata.example. */
  service: string;
  changeId: string;
  project: string;
  flagKey: string;
  environment: string;
  /** The flag attribute changed: "on", "fallthrough", "rules" ... */
  attribute: string;
  before: string;
  after: string;
  member: { email: string; kind: "member" | "token" | "service" };
  date: string;
  appliedAt?: string;
  comment: string;
  changeRecord?: string;
  emergency?: boolean;
}

// ---------- helpers ----------

function time(source: ChangeSource, value: unknown, field: string): number {
  if (typeof value !== "string") throw new ChangeFormatError(source, `${field}: expected an ISO 8601 timestamp, got ${JSON.stringify(value)}`);
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new ChangeFormatError(source, `${field}: unparseable timestamp ${value}`);
  return ms;
}
const optTime = (source: ChangeSource, v: unknown, field: string) => (v == null ? undefined : time(source, v, field));

function text(source: ChangeSource, v: unknown, field: string): string {
  if (typeof v !== "string" || !v) throw new ChangeFormatError(source, `${field} is required`);
  return v;
}

const principalOfType = (t: string): PrincipalKind => (t === "Bot" ? "bot" : t === "ServiceAccount" ? "service_account" : "human");

/** Kubernetes resource (plural, lower case) → kind. Unknown resources are singularised and capitalised. */
const RESOURCE_KIND: Record<string, string> = {
  configmaps: "ConfigMap",
  secrets: "Secret",
  deployments: "Deployment",
  statefulsets: "StatefulSet",
  daemonsets: "DaemonSet",
  services: "Service",
  horizontalpodautoscalers: "HorizontalPodAutoscaler",
  destinationrules: "DestinationRule",
  virtualservices: "VirtualService",
  envoyfilters: "EnvoyFilter",
  rollouts: "Rollout",
  pods: "Pod",
};
export function kindOfResource(resource: string): string {
  return RESOURCE_KIND[resource] ?? resource.replace(/s$/, "").replace(/^./, (c) => c.toUpperCase());
}

export const CHANGE_CAUSE_ANNOTATION = "kubernetes.io/change-cause";
export const CHANGE_RECORD_ANNOTATION = "ops.cha-bagan/change-record";

// ---------- normalisers (vendor → core) ----------

export function normalizeGitCommit(c: GitCommitRecord): ConfigRevision[] {
  const sha = text("git", c.sha, "sha");
  const committedAtMs = time("git", c.committedAt, `${sha}.committedAt`);
  if (!Array.isArray(c.changes) || c.changes.length === 0) throw new ChangeFormatError("git", `${sha}: a commit with no manifest changes`);
  return c.changes.map((x) => ({
    id: text("git", x.eventId, `${sha}.changes[].eventId`),
    source: "git",
    repository: text("git", c.repository, `${sha}.repository`),
    path: text("git", x.path, `${sha}.changes[].path`),
    objectKind: text("git", x.objectKind, `${sha}.changes[].objectKind`),
    objectName: text("git", x.objectName, `${sha}.changes[].objectName`),
    field: text("git", x.field, `${sha}.changes[].field`),
    previousValue: String(x.before),
    currentValue: String(x.after),
    commitSha: sha,
    author: text("git", c.author?.name, `${sha}.author.name`),
    authorKind: principalOfType(c.author.type),
    mergedBy: c.mergedBy,
    committedAtMs,
    mergedAtMs: optTime("git", c.mergedAt, `${sha}.mergedAt`),
    syncedAtMs: optTime("git", c.deployedAt, `${sha}.deployedAt`),
    message: String(c.message ?? ""),
    isEmergency: /^true$/i.test(c.trailers?.Emergency ?? ""),
    changeRecordId: c.trailers?.["Change-Record"],
  }));
}

export function normalizeGitOpsSync(s: GitOpsSyncRecord): ConfigRevision[] {
  const sha = text("gitops", s.syncResult?.revision, "syncResult.revision");
  if (s.phase !== "Succeeded") return []; // a failed or running sync changed nothing yet
  const meta = s.revisionMetadata;
  if (!meta) throw new ChangeFormatError("gitops", `${sha}: revisionMetadata missing`);
  return s.resources.map((r) => ({
    id: text("gitops", r.eventId, `${sha}.resources[].eventId`),
    source: "gitops",
    repository: text("gitops", s.syncResult.source?.repoURL, `${sha}.syncResult.source.repoURL`),
    path: text("gitops", s.syncResult.source?.path, `${sha}.syncResult.source.path`),
    objectKind: text("gitops", r.kind, `${sha}.resources[].kind`),
    objectName: text("gitops", r.name, `${sha}.resources[].name`),
    field: text("gitops", r.field, `${sha}.resources[].field`),
    previousValue: String(r.before),
    currentValue: String(r.after),
    commitSha: sha,
    author: text("gitops", meta.author, `${sha}.revisionMetadata.author`),
    authorKind: principalOfType(meta.authorType),
    mergedBy: meta.mergedBy,
    committedAtMs: time("gitops", meta.date, `${sha}.revisionMetadata.date`),
    mergedAtMs: optTime("gitops", meta.mergedAt, `${sha}.revisionMetadata.mergedAt`),
    syncedAtMs: optTime("gitops", s.finishedAt, `${sha}.finishedAt`),
    message: String(meta.message ?? ""),
    isEmergency: meta.emergency === true,
    changeRecordId: meta.changeRecord,
  }));
}

export function normalizeK8sAudit(e: K8sAuditRecord): ConfigRevision[] {
  const id = text("k8s_audit", e.auditID, "auditID");
  if (e.apiVersion !== "audit.k8s.io/v1" || e.kind !== "Event") throw new ChangeFormatError("k8s_audit", `${id}: not an audit.k8s.io/v1 Event`);
  if (e.stage !== "ResponseComplete") return []; // only completed requests changed anything
  if (!/^(patch|update|create|delete)$/.test(e.verb)) return []; // reads are not changes
  const ref = e.objectRef;
  const ns = ref?.namespace ?? "cluster";
  const username = text("k8s_audit", e.user?.username, `${id}.user.username`);
  const sa = username.startsWith("system:serviceaccount:") || (e.user.groups ?? []).includes("system:serviceaccounts");
  const resource = text("k8s_audit", ref?.resource, `${id}.objectRef.resource`);
  const name = text("k8s_audit", ref?.name, `${id}.objectRef.name`);
  return [
    {
      id: text("k8s_audit", e.eventId, `${id}.eventId`),
      source: "k8s_audit",
      repository: `k8s-audit/${ns}`,
      path: `namespaces/${ns}/${resource}/${name}`,
      objectKind: kindOfResource(resource),
      objectName: name,
      field: text("k8s_audit", e.diff?.field, `${id}.diff.field`),
      previousValue: String(e.diff.before),
      currentValue: String(e.diff.after),
      commitSha: `audit-${id}`,
      author: username,
      authorKind: sa ? "service_account" : "human",
      committedAtMs: time("k8s_audit", e.requestReceivedTimestamp, `${id}.requestReceivedTimestamp`),
      syncedAtMs: time("k8s_audit", e.stageTimestamp, `${id}.stageTimestamp`),
      message: e.annotations?.[CHANGE_CAUSE_ANNOTATION] ?? `${e.verb} ${resource}/${name}${e.userAgent ? ` (userAgent=${e.userAgent})` : ""}`,
      isEmergency: false,
      changeRecordId: e.annotations?.[CHANGE_RECORD_ANNOTATION],
    },
  ];
}

export function normalizeFlagChange(f: FlagChangeRecord): ConfigRevision[] {
  const key = text("feature_flag", f.flagKey, "flagKey");
  return [
    {
      id: text("feature_flag", f.eventId, `${key}.eventId`),
      source: "feature_flag",
      repository: text("feature_flag", f.service, `${key}.service`),
      path: `projects/${text("feature_flag", f.project, `${key}.project`)}/flags/${key}`,
      objectKind: "FeatureFlag",
      objectName: key,
      field: `environments.${text("feature_flag", f.environment, `${key}.environment`)}.${text("feature_flag", f.attribute, `${key}.attribute`)}`,
      previousValue: String(f.before),
      currentValue: String(f.after),
      commitSha: text("feature_flag", f.changeId, `${key}.changeId`),
      author: text("feature_flag", f.member?.email, `${key}.member.email`),
      authorKind: f.member.kind === "member" ? "human" : f.member.kind === "token" ? "bot" : "service_account",
      committedAtMs: time("feature_flag", f.date, `${key}.date`),
      syncedAtMs: optTime("feature_flag", f.appliedAt, `${key}.appliedAt`),
      message: String(f.comment ?? ""),
      isEmergency: f.emergency === true,
      changeRecordId: f.changeRecord,
    },
  ];
}
