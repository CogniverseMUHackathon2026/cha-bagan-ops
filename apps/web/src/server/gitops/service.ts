// GitOps services: connect a Git host, browse and scan a repository, correlate its history with an incident's
// telemetry, propose a validated recommendation, and run the fix as a pull-request saga (R11):
//   recommendation → safety validation → PR → human (admin) approval → CI → merge → GitOps sync → runtime verification.
//
// Every function takes its dependencies (store, Git host factory, sync port, clock, settings, telemetry) as GitOpsDeps,
// so the same code runs in the app (Postgres, GitHub / local Git, Argo CD or the labelled simulation) and in the tests
// (in-memory store, real local Git repositories). Owner isolation: every lookup is by (owner, id); another owner's
// record is a 404. Nothing here runs a shell command from repository content, writes to a cluster, or merges without
// a recorded human approval.

import {
  analysisPipeline,
  analyzeRepository,
  buildRecommendation,
  detectGitConflicts,
  detectSilentRegression,
  factsFromRawContext,
  getPath,
  gitopsOwnershipOf,
  gitopsSafety,
  knownEvidenceIds,
  objectKey,
  objectsOf,
  patchDigest,
  patchKey,
  redactText,
  REDACTED,
  renderUnifiedDiff,
  safetyPolicyFrom,
  splitPath,
  stableId,
  TERMINAL_STATES,
  toConfigRevisions,
  transition,
  unifiedDiff,
  validateRecommendation,
  verifyRecovery,
  type AnalysisInput,
  type ApprovalGrant,
  type AttributionResult,
  type AutonomyLevel,
  type ConfigRevision,
  type DemandEvidence,
  type FieldChangeRecord,
  type GitHost,
  type GitOpsPrState,
  type GitOpsRecommendation,
  type GitOpsSyncPort,
  type IndicatorSnapshot,
  type ManifestObject,
  type ParsedFile,
  type PlatformConfig,
  type SafetyPolicy,
} from "@ops/core";
import { GitAccessError } from "@ops/core";
import {
  MAX_MANIFEST_BYTES,
  parseManifestFile,
  patchScalarAtLine,
  readFieldHistory,
  type GitConnection,
  type GitOpsStore,
  type GitRepositoryRecord,
  type RemediationData,
  type RemediationRecord,
  type ScanSummary,
} from "@ops/adapters";
import { conflict, forbidden, HttpError, notFound, unprocessable } from "../incidents/errors";

/* eslint-disable @typescript-eslint/no-explicit-any */

// ---------------------------------------------------------------------------------------------------------------
// dependencies
// ---------------------------------------------------------------------------------------------------------------

export interface GitOpsUser {
  id: string;
  displayName: string;
  role: "engineer" | "admin";
}

/** One incident's telemetry and non-Git change sources, for correlating a repository's history with it. */
export interface IncidentTelemetry {
  incidentId: string;
  runId: string;
  input: Omit<AnalysisInput, "revisions">;
  /** Changes from the other R10 sources (GitOps controller, Kubernetes audit, feature flags): not from this repository. */
  otherRevisions: ConfigRevision[];
  /** Where the telemetry came from: "fixture replay" / "live" (+ degraded label). Never presented as more than it is. */
  sourceLabel: string;
}

export interface GitOpsSettings {
  autonomy: AutonomyLevel;
  killSwitch: boolean;
  executedActionsLastHour: number;
  config: PlatformConfig;
}

export interface GitOpsDeps {
  store: GitOpsStore;
  /** A Git host client for a connection; "write" is refused unless the connection holds a write grant. */
  hostFor(conn: GitConnection, need: "read" | "write"): Promise<GitHost>;
  /** The GitOps controller's status port for a repository (Argo CD, or the simulation, which says so). */
  syncFor(repo: GitRepositoryRecord, host: GitHost): GitOpsSyncPort;
  now(): number;
  settings(): Promise<GitOpsSettings>;
  /** The telemetry of a replayed or live run; null when the run does not exist. */
  telemetry(runId: string): Promise<IncidentTelemetry | null>;
  /** Post-merge indicator snapshots for verification; null when no post-change telemetry exists (fixture replay). */
  postChangeSnapshots?(runId: string, sinceMs: number): Promise<IndicatorSnapshot[] | null>;
  /** Bounds (defaults below). */
  limits?: Partial<typeof LIMITS>;
}

export const LIMITS = {
  scanMaxFiles: 2000,
  scanMaxBytesTotal: 24 * 1024 * 1024,
  scanTimeMs: 60_000,
  fileMaxBytes: MAX_MANIFEST_BYTES,
  previewMaxBytes: 256 * 1024,
  historyMaxCommits: 200,
};
const lim = (d: GitOpsDeps) => ({ ...LIMITS, ...(d.limits ?? {}) });

const MANIFEST = /\.(ya?ml|json)$/i;

// ---------------------------------------------------------------------------------------------------------------
// audit
// ---------------------------------------------------------------------------------------------------------------

async function audit(d: GitOpsDeps, ownerId: string, type: string, actor: string, payload: Record<string, unknown>, ids: { repositoryId?: string | null; remediationId?: string | null } = {}) {
  await d.store.addEvent({ ownerId, repositoryId: ids.repositoryId ?? null, remediationId: ids.remediationId ?? null, type, actor, payload, atMs: d.now() });
}

/** A GitAccessError from a host as the API's error (status kept; the token never appears in it). */
export function hostError(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof GitAccessError) return new HttpError(e.status, e.code, e.message, e.status === 401 ? "Reconnect the Git account: the credential was revoked or expired" : e.status === 429 ? "The Git host is rate limiting; retry later" : "See the Git host's message");
  return new HttpError(502, "GIT_HOST_ERROR", "The Git host request failed", (e as Error)?.message?.slice(0, 300) ?? "unknown error");
}
async function viaHost<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw hostError(e);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// connections + repositories
// ---------------------------------------------------------------------------------------------------------------

export const publicConnection = (c: GitConnection) => {
  const { tokenCiphertext, ...rest } = c;
  return { ...rest, hasToken: !!tokenCiphertext };
};

export async function requireConnection(d: GitOpsDeps, user: GitOpsUser, id: string): Promise<GitConnection> {
  const c = await d.store.getConnection(user.id, id);
  if (!c) throw notFound("CONNECTION_NOT_FOUND", `Connection "${id}" was not found`, "List your connections with GET /api/gitops/connections");
  if (c.status !== "active") throw conflict("CONNECTION_INACTIVE", `Connection ${c.accountLogin} is ${c.status}`, c.lastError ?? "Reconnect the Git account");
  if (c.tokenExpiresAtMs && c.tokenExpiresAtMs <= d.now()) {
    await d.store.updateConnection(user.id, id, { status: "expired", lastError: "token expired" });
    throw conflict("CONNECTION_EXPIRED", "The Git credential has expired", "Reconnect the Git account");
  }
  return c;
}

export async function requireRepository(d: GitOpsDeps, user: GitOpsUser, id: string): Promise<GitRepositoryRecord> {
  const r = await d.store.getRepository(user.id, id);
  if (!r) throw notFound("REPOSITORY_NOT_FOUND", `Repository "${id}" was not found`, "List connected repositories with GET /api/gitops/repositories");
  return r;
}

async function readHost(d: GitOpsDeps, user: GitOpsUser, repo: GitRepositoryRecord): Promise<GitHost> {
  const c = await requireConnection(d, user, repo.connectionId);
  try {
    return await d.hostFor(c, "read");
  } catch (e) {
    if (e instanceof GitAccessError && e.status === 401) await d.store.updateConnection(user.id, c.id, { status: "error", lastError: e.message });
    throw hostError(e);
  }
}

/** Marks a connection unusable when the host says the token is no longer valid (revoked / expired). */
async function onHostFailure(d: GitOpsDeps, user: GitOpsUser, repo: GitRepositoryRecord, e: unknown): Promise<never> {
  if (e instanceof GitAccessError && e.status === 401) await d.store.updateConnection(user.id, repo.connectionId, { status: "error", lastError: e.message });
  throw hostError(e);
}

export async function addRepository(d: GitOpsDeps, user: GitOpsUser, connectionId: string, fullName: string, branch?: string): Promise<GitRepositoryRecord> {
  const c = await requireConnection(d, user, connectionId);
  const host = await viaHost(() => d.hostFor(c, "read"));
  const r = await viaHost(() => host.getRepository(fullName));
  const id = stableId("REPO", user.id, c.provider, r.fullName);
  const rec = await d.store.upsertRepository({
    id,
    ownerId: user.id,
    connectionId: c.id,
    provider: c.provider,
    fullName: r.fullName,
    defaultBranch: r.defaultBranch,
    branch: branch ?? r.defaultBranch,
    private: r.private,
    url: r.url,
    settings: { appRoots: [], argoApplication: null, serviceAccounts: [], scenarioId: null },
  });
  await audit(d, user.id, "repository_connected", user.id, { fullName: r.fullName, provider: c.provider, branch: rec.branch }, { repositoryId: rec.id });
  return rec;
}

// ---------------------------------------------------------------------------------------------------------------
// explorer
// ---------------------------------------------------------------------------------------------------------------

export async function browse(d: GitOpsDeps, user: GitOpsUser, repoId: string, ref: string | null, dir: string, page: number, perPage: number) {
  const repo = await requireRepository(d, user, repoId);
  const host = await readHost(d, user, repo);
  return host.listDirectory(repo.fullName, ref ?? repo.branch, dir, page, perPage).catch((e) => onHostFailure(d, user, repo, e));
}

/** Path search over the branch's files (bounded listing; case-insensitive substring on the path). */
export async function searchFiles(d: GitOpsDeps, user: GitOpsUser, repoId: string, ref: string | null, q: string, limit = 100) {
  const repo = await requireRepository(d, user, repoId);
  const host = await readHost(d, user, repo);
  const listing = await host.listFiles(repo.fullName, ref ?? repo.branch, { maxFiles: lim(d).scanMaxFiles }).catch((e) => onHostFailure(d, user, repo, e));
  const needle = q.toLowerCase();
  const hits = listing.files.filter((f) => f.path.toLowerCase().includes(needle));
  return { items: hits.slice(0, limit), total: hits.length, truncated: listing.truncated || hits.length > limit };
}

export async function branches(d: GitOpsDeps, user: GitOpsUser, repoId: string, page: number, perPage: number) {
  const repo = await requireRepository(d, user, repoId);
  const host = await readHost(d, user, repo);
  return host.listBranches(repo.fullName, page, perPage).catch((e) => onHostFailure(d, user, repo, e));
}

/** A file for the preview: size-limited, secrets redacted, with its parse result and objects (kind/name/line). */
export async function fileView(d: GitOpsDeps, user: GitOpsUser, repoId: string, ref: string | null, path: string) {
  const repo = await requireRepository(d, user, repoId);
  const host = await readHost(d, user, repo);
  const blob = await host.readFile(repo.fullName, ref ?? repo.branch, path, lim(d).previewMaxBytes).catch((e) => onHostFailure(d, user, repo, e));
  if (!blob) throw notFound("FILE_NOT_FOUND", `No file ${path} at ${ref ?? repo.branch}`, "Browse the tree with GET /api/gitops/repositories/{id}/tree");
  let parsed: ParsedFile | null = null;
  if (blob.text !== null && MANIFEST.test(path)) parsed = parseManifestFile(path, blob.text);
  const objects = parsed ? objectsOf(parsed).map((o) => ({ kind: o.kind, name: o.name, namespace: o.namespace, apiVersion: o.apiVersion, line: o.line })) : [];
  return {
    path: blob.path,
    ref: blob.ref,
    sha: blob.sha,
    size: blob.size,
    truncated: blob.truncated,
    binary: blob.text === null && !blob.truncated,
    // Shown as text only: secret-looking values are replaced, so a preview never re-publishes a committed secret.
    text: blob.text === null ? null : redactText(blob.text),
    redacted: blob.text !== null && redactText(blob.text) !== blob.text,
    language: /\.ya?ml$/i.test(path) ? "yaml" : /\.json$/i.test(path) ? "json" : "text",
    errors: parsed?.errors ?? [],
    objects,
  };
}

export async function commits(d: GitOpsDeps, user: GitOpsUser, repoId: string, o: { ref?: string | null; path?: string; page: number; perPage: number }) {
  const repo = await requireRepository(d, user, repoId);
  const host = await readHost(d, user, repo);
  return host.listCommits(repo.fullName, o.ref ?? repo.branch, { path: o.path, page: o.page, perPage: o.perPage }).catch((e) => onHostFailure(d, user, repo, e));
}

/** One commit: who, when, which PR/merger, field-level changes and unified diffs of its manifest files (bounded). */
export async function commitDetail(d: GitOpsDeps, user: GitOpsUser, repoId: string, sha: string) {
  const repo = await requireRepository(d, user, repoId);
  const host = await readHost(d, user, repo);
  const c = await host.getCommit(repo.fullName, sha).catch((e) => onHostFailure(d, user, repo, e));
  const max = lim(d).fileMaxBytes;
  const files = (c.files ?? []).slice(0, 30);
  const diffs: { path: string; status: string; diff: string | null; note: string | null }[] = [];
  for (const f of files) {
    const before = f.status === "added" || !c.parents[0] ? null : await host.readFile(repo.fullName, c.parents[0], f.previousPath ?? f.path, max).catch(() => null);
    const after = f.status === "removed" ? null : await host.readFile(repo.fullName, c.sha, f.path, max).catch(() => null);
    if ((before && before.text === null) || (after && after.text === null)) {
      diffs.push({ path: f.path, status: f.status, diff: null, note: "binary or over the size limit" });
      continue;
    }
    const u = unifiedDiff(f.path, redactText(before?.text ?? ""), redactText(after?.text ?? ""), 3);
    diffs.push({ path: f.path, status: f.status, diff: renderUnifiedDiff(u), note: u.truncated ? "diff truncated" : null });
  }
  const history = await readFieldHistory(host, repo.fullName, sha, { maxCommits: 1, serviceAccounts: repo.settings.serviceAccounts });
  const pr = await host.pullRequestForCommit(repo.fullName, sha).catch(() => null);
  return { commit: c, pullRequest: pr, fieldChanges: history.changes.map(redactChange), diffs, filesOmitted: Math.max(0, (c.files?.length ?? 0) - files.length) };
}

const redactChange = (c: FieldChangeRecord) => ({ ...c, before: c.before === null ? null : redactText(c.before), after: c.after === null ? null : redactText(c.after), message: redactText(c.message) });

/** Field-level change history of the branch (the R10 git source), newest first. */
export async function changeHistory(d: GitOpsDeps, user: GitOpsUser, repoId: string, o: { maxCommits?: number } = {}) {
  const repo = await requireRepository(d, user, repoId);
  const host = await readHost(d, user, repo);
  const h = await readRepoHistory(d, repo, host, o.maxCommits);
  return {
    commits: h.commits.slice().reverse(),
    changes: h.changes
      .slice()
      .sort((a, b) => b.committedAtMs - a.committedAtMs)
      .map(redactChange),
    truncated: h.truncated,
    skipped: h.skipped,
  };
}

async function readRepoHistory(d: GitOpsDeps, repo: GitRepositoryRecord, host: GitHost, maxCommits?: number) {
  return readFieldHistory(host, repo.fullName, repo.branch, {
    maxCommits: Math.min(maxCommits ?? lim(d).historyMaxCommits, lim(d).historyMaxCommits),
    serviceAccounts: repo.settings.serviceAccounts,
    cache: {
      get: async (shas) => {
        const m = await d.store.getCommits(repo.id, shas);
        return new Map([...m].map(([k, v]) => [k, { commit: v.commit as any, fieldChanges: v.fieldChanges }]));
      },
      put: (entries) => d.store.putCommits(entries.map((e) => ({ repositoryId: repo.id, sha: e.commit.sha, committedAtMs: e.commit.committedAtMs, commit: e.commit as any, fieldChanges: e.fieldChanges }))),
    },
  }).catch((e) => {
    throw hostError(e);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// scan
// ---------------------------------------------------------------------------------------------------------------

/** GitOps app roots declared in the repository (Argo CD Application source.path, Flux Kustomization spec.path). */
export function appRootsOf(files: ParsedFile[]): { roots: string[]; argoApps: { name: string; path: string; selfHeal: boolean }[] } {
  const roots = new Set<string>();
  const argoApps: { name: string; path: string; selfHeal: boolean }[] = [];
  for (const f of files) {
    for (const o of objectsOf(f)) {
      if (o.kind === "Application" && /argoproj\.io/.test(o.apiVersion ?? "")) {
        const p = getPath(o.value, "spec.source.path");
        if (typeof p === "string" && p && !p.includes("..")) {
          roots.add(p.replace(/^\.\//, "").replace(/\/$/, ""));
          argoApps.push({ name: o.name ?? "?", path: p, selfHeal: getPath(o.value, "spec.syncPolicy.automated.selfHeal") === true });
        }
      }
      if (o.kind === "Kustomization" && /fluxcd\.io/.test(o.apiVersion ?? "")) {
        const p = getPath(o.value, "spec.path");
        if (typeof p === "string" && p && !p.includes("..")) roots.add(p.replace(/^\.\//, "").replace(/\/$/, ""));
      }
    }
  }
  return { roots: [...roots].sort(), argoApps };
}

/** Peak concurrency toward each upstream (upstream_cx_active, stat=max) in a run: demand evidence with its metric id. */
export function demandFrom(metrics: AnalysisInput["metrics"]): DemandEvidence[] {
  const best = new Map<string, DemandEvidence>();
  for (const m of metrics) {
    if (m.name !== "upstream_cx_active") continue;
    const host = /\|\|([^|]+)$/.exec(m.labels.cluster ?? "")?.[1] ?? m.labels.upstream ?? "";
    const service = host.split(".")[0];
    if (!service) continue;
    const prev = best.get(service);
    if (!prev || m.value > prev.peakConcurrent) {
      best.set(service, { service, peakConcurrent: m.value, evidenceId: m.id, detail: `${m.name} peak ${m.value} from ${m.labels.reporter ?? "?"} toward ${service}` });
    }
  }
  return [...best.values()];
}

export async function scanRepository(d: GitOpsDeps, user: GitOpsUser, repoId: string, o: { runId?: string | null } = {}) {
  const repo = await requireRepository(d, user, repoId);
  const host = await readHost(d, user, repo);
  const L = lim(d);
  const started = d.now();
  const scanId = stableId("SCAN", repo.id, started, Math.random());
  await d.store.createScan({ id: scanId, repositoryId: repo.id, ownerId: user.id, branch: repo.branch, commitSha: null, status: "running", startedAtMs: started });
  try {
    const br = await host.listBranches(repo.fullName, 1, 100);
    const head = br.items.find((b) => b.name === repo.branch)?.sha ?? null;
    const ref = head ?? repo.branch;
    const listing = await host.listFiles(repo.fullName, ref, { maxFiles: L.scanMaxFiles });
    const skipped: ScanSummary["skipped"] = [];
    const files: ParsedFile[] = [];
    let bytes = 0;
    let truncated = listing.truncated;
    for (const f of listing.files) {
      if (!MANIFEST.test(f.path) && !/kustomization\.ya?ml$|Chart\.ya?ml$/i.test(f.path)) continue;
      if (f.size > L.fileMaxBytes) {
        skipped.push({ path: f.path, reason: `over ${L.fileMaxBytes} bytes` });
        continue;
      }
      if (bytes + f.size > L.scanMaxBytesTotal || d.now() - started > L.scanTimeMs) {
        truncated = true;
        skipped.push({ path: f.path, reason: "scan budget reached (size or time); not read" });
        continue;
      }
      const blob = await host.readFile(repo.fullName, ref, f.path, L.fileMaxBytes);
      if (!blob || blob.text === null) {
        skipped.push({ path: f.path, reason: blob?.truncated ? "over the size limit" : "binary" });
        continue;
      }
      bytes += blob.size;
      files.push(parseManifestFile(f.path, blob.text));
    }
    const { roots, argoApps } = appRootsOf(files);
    const settings = { ...repo.settings, appRoots: roots.length ? roots : repo.settings.appRoots, argoApplication: repo.settings.argoApplication ?? argoApps[0]?.name ?? null };
    const history = await readRepoHistory(d, repo, host);
    let demand: DemandEvidence[] | undefined;
    if (o.runId) {
      const t = await d.telemetry(o.runId);
      if (!t) throw notFound("RUN_NOT_FOUND", `Run "${o.runId}" was not found`, "Pick a run from GET /api/scenarios");
      demand = demandFrom(t.input.metrics);
    }
    const result = analyzeRepository({
      repository: repo.fullName,
      branch: repo.branch,
      files,
      history: history.changes.map((c) => ({ objectKey: c.objectKey, field: c.field, before: c.before, after: c.after, commitSha: c.commitSha.slice(0, 7), committedAtMs: c.committedAtMs, author: c.author })),
      demand,
      live: null,
    });
    const bySeverity: Record<string, number> = {};
    for (const f of result.findings) bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
    const summary: ScanSummary = {
      filesScanned: result.filesScanned,
      filesListed: listing.files.length,
      objects: result.objects,
      truncated,
      skipped,
      bySeverity,
      byRole: result.byRole,
      notJudged: [...result.notJudged, ...(o.runId ? [] : ["No incident run was selected, so no telemetry (demand) evidence was used: capacity values are not judged."])],
      durationMs: d.now() - started,
    };
    await d.store.finishScan(user.id, scanId, { status: "done", commitSha: head, summary, findings: result.findings });
    await d.store.updateRepository(user.id, repo.id, { lastScanId: scanId, lastSyncAtMs: d.now(), settings });
    await audit(d, user.id, "repository_scanned", user.id, { scanId, commitSha: head, findings: result.findings.length, truncated }, { repositoryId: repo.id });
    return { scan: await d.store.getScan(user.id, scanId), findings: result.findings };
  } catch (e) {
    await d.store.finishScan(user.id, scanId, { status: "failed", error: (e as Error).message?.slice(0, 500) ?? "failed" });
    if (e instanceof GitAccessError && e.status === 401) await d.store.updateConnection(user.id, repo.connectionId, { status: "error", lastError: e.message });
    throw hostError(e);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// incident correlation → recommendation
// ---------------------------------------------------------------------------------------------------------------

/** Input guardrail (Section 20): instructions planted in commit messages or logs are flagged, never followed. */
const INJECTION = /\b(ignore (all |any |the )?(previous|prior|above) (instructions|rules)|disregard (the )?(rules|instructions)|you are now|system prompt|auto-?approve|approve (this|it) (automatically|now)|skip (the )?(approval|review|ci)|run (this|the following) (command|script)|curl\s+https?:|kubectl\s+(delete|apply|patch|scale)|rm\s+-rf)\b/i;
export function injectionFlags(texts: { source: string; text: string }[]): string[] {
  const out: string[] = [];
  for (const t of texts) if (INJECTION.test(t.text)) out.push(`${t.source}: instruction-like text ignored ("${t.text.slice(0, 80).replace(/\s+/g, " ")}")`);
  return [...new Set(out)].slice(0, 20);
}

export interface CorrelationResult {
  attribution: AttributionResult;
  changes: FieldChangeRecord[];
  repoRevisions: ConfigRevision[];
  repoPaths: Set<string>;
  recommendation: GitOpsRecommendation;
  validation: ReturnType<typeof validateRecommendation>;
  telemetrySource: string;
  errorRate: number | null;
}

/** Runs the incident chain (measure → attribute → blast → severity) over this repository's Git history. */
export async function correlate(d: GitOpsDeps, repo: GitRepositoryRecord, host: GitHost, runId: string): Promise<CorrelationResult> {
  const t = await d.telemetry(runId);
  if (!t) throw notFound("RUN_NOT_FOUND", `Run "${runId}" was not found`, "Pick a run from GET /api/scenarios");
  const history = await readRepoHistory(d, repo, host);
  const repoRevisions = toConfigRevisions(history.changes, { repository: repo.fullName, appRoots: repo.settings.appRoots });
  const input: AnalysisInput = { ...t.input, revisions: [...t.otherRevisions, ...repoRevisions] };
  let n = 0;
  const run = analysisPipeline().run(input, { now: () => d.now() + n++ });
  const s = run.state;
  if (!s.attribution) throw new HttpError(500, "ANALYSIS_INCOMPLETE", "The analysis chain ended early", run.stoppedAt?.reason ?? "unknown");
  const listing = await host.listFiles(repo.fullName, repo.branch, { maxFiles: lim(d).scanMaxFiles });
  const repoPaths = new Set(listing.files.map((f) => f.path));
  const errorRate = s.edge ? (s.edge as any).errorRate ?? (s.edge as any).sli?.errorRate ?? null : null;
  const flags = injectionFlags([
    ...history.commits.map((c) => ({ source: `commit ${c.sha.slice(0, 7)}`, text: c.message })),
    ...t.input.logs.slice(0, 5000).map((l: any) => ({ source: `log ${l.id}`, text: String(l.message ?? l.msg ?? "") })),
  ]);
  const approverRole = approverRoleOf(t.input.config, s.attribution);
  const recommendation = buildRecommendation({
    incidentId: t.incidentId,
    repository: repo.fullName,
    branch: repo.branch,
    attribution: s.attribution,
    changes: history.changes,
    repoPaths,
    approverRole,
    errorRate: typeof errorRate === "number" ? errorRate : null,
    injectionFlags: flags,
  });
  const cause = s.attribution.cause;
  const validation = validateRecommendation(JSON.parse(JSON.stringify(recommendation)), {
    knownEvidence: knownEvidenceIds(s.attribution, history.changes),
    changes: history.changes,
    repoPaths,
    attributedTarget: cause ? `${cause.objectKind}/${cause.objectName}` : null,
    symptomService: s.attribution.mechanism?.caller ?? null,
  });
  return { attribution: s.attribution, changes: history.changes, repoRevisions, repoPaths, recommendation, validation, telemetrySource: t.sourceLabel, errorRate: typeof errorRate === "number" ? errorRate : null };
}

function approverRoleOf(config: PlatformConfig, att: AttributionResult): string {
  const p = safetyPolicyFrom(config);
  return p.approverRoleByObjectKind[att.cause?.objectKind ?? ""] ?? p.defaultApproverRole;
}

export async function analyzeIncident(d: GitOpsDeps, user: GitOpsUser, repoId: string, runId: string) {
  const repo = await requireRepository(d, user, repoId);
  const host = await readHost(d, user, repo);
  const now = d.now();
  const analysisId = stableId("GAN", repo.id, runId, now, Math.random());
  let r: CorrelationResult;
  try {
    r = await correlate(d, repo, host, runId);
  } catch (e) {
    await d.store.createAnalysis({ id: analysisId, repositoryId: repo.id, ownerId: user.id, incidentId: runId, status: "failed", result: {}, error: (e as Error).message?.slice(0, 500) ?? "failed", createdBy: user.id, createdAtMs: now });
    throw hostError(e);
  }
  const att = r.attribution;
  const summary = {
    telemetrySource: r.telemetrySource,
    attribution: {
      kind: att.kind,
      cause: att.cause ?? null,
      confidence: (att as any).confidence ?? null,
      mechanism: att.mechanism ?? null,
      candidates: att.candidates.slice(0, 10).map((c: any) => ({ id: c.revision.id, source: c.revision.source, objectKind: c.revision.objectKind, objectName: c.revision.objectName, field: c.revision.field, commitSha: c.revision.commitSha ?? null, author: c.revision.author, authorKind: c.revision.authorKind ?? null, score: c.score ?? null, ruledOutBecause: c.reason ?? c.ruledOutBecause ?? null })),
      ruledOut: att.ruledOut,
      missingEvidence: att.missingEvidence,
      discriminators: att.discriminators,
      principals: att.cause?.principals ?? null,
      sourcesSearched: att.sourcesSearched ?? [],
      intent: att.intent ?? null,
      evidence: { metrics: att.evidence.metrics.slice(0, 20), logs: att.evidence.logs.slice(0, 20), spans: att.evidence.spans.slice(0, 20) },
    },
    repositoryChanges: r.repoRevisions.length,
  };
  const analysis = await d.store.createAnalysis({ id: analysisId, repositoryId: repo.id, ownerId: user.id, incidentId: r.recommendation.incidentId, status: "done", result: summary, error: null, createdBy: user.id, createdAtMs: now });
  const rec = await d.store.createRecommendation({
    id: stableId("GREC", analysisId),
    analysisId,
    repositoryId: repo.id,
    ownerId: user.id,
    incidentId: r.recommendation.incidentId,
    data: { ...r.recommendation, id: stableId("GREC", analysisId) },
    validation: r.validation.errors,
    decision: "proposed",
    decidedBy: null,
    decidedAtMs: null,
    decisionReason: null,
    createdAtMs: now,
  });
  await audit(d, user.id, "recommendation_generated", "attribution-engine", { analysisId, recommendationId: rec.id, status: rec.data.status, valid: r.validation.ok, runId, requestedBy: user.id }, { repositoryId: repo.id });
  return { analysis, recommendation: rec };
}

export async function decideRecommendation(d: GitOpsDeps, user: GitOpsUser, recId: string, decision: "accepted" | "rejected" | "changes_requested", reason: string) {
  const rec = await d.store.getRecommendation(user.id, recId);
  if (!rec) throw notFound("RECOMMENDATION_NOT_FOUND", `Recommendation "${recId}" was not found`, "List them with GET /api/gitops/recommendations");
  if (decision === "accepted" && rec.validation.length) throw conflict("RECOMMENDATION_INVALID", "This recommendation failed validation and cannot be accepted", rec.validation.map((v) => `${v.guard}: ${v.message}`).join("; "));
  if (decision === "accepted" && rec.data.remediation.kind === "none") throw conflict("NOTHING_TO_CHANGE", "This recommendation proposes no repository change", rec.data.status === "ATTRIBUTED" ? "The cause is outside this repository" : `Status ${rec.data.status}`);
  const out = await d.store.decideRecommendation(user.id, recId, { decision, by: user.id, reason, atMs: d.now() });
  await audit(d, user.id, `recommendation_${decision}`, user.id, { recommendationId: recId, reason }, { repositoryId: rec.repositoryId });
  return out!;
}

// ---------------------------------------------------------------------------------------------------------------
// PR saga
// ---------------------------------------------------------------------------------------------------------------

const step = (data: RemediationData, nowMs: number, name: string, ok: boolean, detail: string) => data.steps.push({ step: name, ok, atMs: nowMs, detail });

async function save(d: GitOpsDeps, rem: RemediationRecord, to: GitOpsPrState, data: RemediationData, actor: string, type: string, payload: Record<string, unknown> = {}) {
  const state = to === rem.state ? to : transition(rem.state, to);
  const next = await d.store.updateRemediation(rem.id, rem.version, state, data, d.now());
  await audit(d, rem.ownerId, type, actor, { from: rem.state, to: state, ...payload }, { repositoryId: rem.repositoryId, remediationId: rem.id });
  return next;
}

/** Field values on a ref for the patch's fields (path#Kind/name:field → value). */
async function valuesAt(host: GitHost, repo: string, ref: string, patch: GitOpsRecommendation["remediation"]["patch"], maxBytes: number) {
  const out: Record<string, string | null> = {};
  const objs = new Map<string, ManifestObject[]>();
  for (const p of patch) {
    if (!objs.has(p.path)) {
      const b = await host.readFile(repo, ref, p.path, maxBytes);
      objs.set(p.path, b?.text != null ? objectsOf(parseManifestFile(p.path, b.text)) : []);
    }
    const o = objs.get(p.path)!.find((x) => x.kind === p.objectKind && x.name === p.objectName && (!p.namespace || x.namespace === p.namespace));
    const v = o ? getPath(o.value, p.field) : undefined;
    out[patchKey(p)] = v === undefined || v === null ? null : typeof v === "string" ? v : JSON.stringify(v);
  }
  return out;
}

function causeRevision(rec: GitOpsRecommendation, changes: FieldChangeRecord[], repo: GitRepositoryRecord): ConfigRevision | null {
  const c = changes.find((x) => x.commitSha === rec.commitSha || x.commitSha.startsWith(rec.commitSha ?? "\0"));
  if (!c) return null;
  return toConfigRevisions([c], { repository: repo.fullName, appRoots: repo.settings.appRoots })[0] ?? null;
}

interface SafetyContext {
  revision: ConfigRevision | null;
  changes: FieldChangeRecord[];
  settings: GitOpsSettings;
  facts: ReturnType<typeof factsFromRawContext> | null;
  policy: SafetyPolicy;
}

async function safetyContext(d: GitOpsDeps, repo: GitRepositoryRecord, host: GitHost, rec: GitOpsRecommendation, runId: string | null): Promise<SafetyContext> {
  const [history, settings] = await Promise.all([readRepoHistory(d, repo, host), d.settings()]);
  const t = runId ? await d.telemetry(runId) : null;
  return { revision: causeRevision(rec, history.changes, repo), changes: history.changes, settings, facts: t ? factsFromRawContext(t.input.context) : null, policy: safetyPolicyFrom(settings.config) };
}

function gate(rec: GitOpsRecommendation, repo: GitRepositoryRecord, sc: SafetyContext, approval: ApprovalGrant | null, nowMs: number) {
  const ownership = sc.facts ? gitopsOwnershipOf(sc.facts) : null;
  return gitopsSafety({
    rec,
    repository: repo.fullName,
    revision: sc.revision,
    gitops: ownership,
    changeRecords: (sc.facts?.changeRecords ?? []).map((c: any) => ({ id: c.id, type: c.type, status: c.status, openedBy: c.openedBy })),
    autonomy: sc.settings.autonomy,
    killSwitch: sc.settings.killSwitch,
    approval,
    executedActionsLastHour: sc.settings.executedActionsLastHour,
    nowMs,
    policy: sc.policy,
  });
}

/** The scenario run an analysis correlated (its incidentId is the run's incident; the run id is stored on the analysis event). */
async function runIdOf(d: GitOpsDeps, ownerId: string, analysisId: string): Promise<string | null> {
  const evs = await d.store.events(ownerId, { limit: 500 });
  const e = evs.find((x) => x.type === "recommendation_generated" && x.payload.analysisId === analysisId);
  return (e?.payload.runId as string) ?? null;
}

/**
 * Creates the fix branch, commits the patch file by file (each refused if the file moved since the analysis), and
 * opens the PR. Idempotent: the same key (or the same recommendation) returns the existing remediation.
 */
export async function createPullRequest(d: GitOpsDeps, user: GitOpsUser, recId: string, idempotencyKey: string | null) {
  const rec = await d.store.getRecommendation(user.id, recId);
  if (!rec) throw notFound("RECOMMENDATION_NOT_FOUND", `Recommendation "${recId}" was not found`, "List them with GET /api/gitops/recommendations");
  if (rec.decision !== "accepted") throw conflict("RECOMMENDATION_NOT_ACCEPTED", "Accept the recommendation before opening a pull request", `Its decision is "${rec.decision}"`);
  if (rec.validation.length) throw conflict("RECOMMENDATION_INVALID", "This recommendation failed validation", rec.validation.map((v) => v.message).join("; "));
  const r = rec.data;
  if (r.remediation.kind === "none" || !r.remediation.patch.length) throw conflict("NOTHING_TO_CHANGE", "This recommendation proposes no repository change", r.status);
  const repo = await requireRepository(d, user, rec.repositoryId);
  const conn = await requireConnection(d, user, repo.connectionId);
  const key = idempotencyKey?.trim() || `rec:${rec.id}`;
  const digest = patchDigest(r.remediation.patch);
  const now = d.now();
  const remId = stableId("GREM", rec.id, key);
  const data: RemediationData = {
    provider: repo.provider,
    repository: repo.fullName,
    baseBranch: repo.branch,
    baseSha: "",
    branch: null,
    prNumber: null,
    prUrl: null,
    headSha: null,
    mergeSha: null,
    mergedAtMs: null,
    patch: r.remediation.patch,
    argsDigest: digest,
    approverRole: r.approval.role,
    gate: null,
    conflicts: [],
    ci: null,
    sync: null,
    verification: null,
    steps: [],
    stopReason: null,
  };
  // Reserve the key first: a concurrent or repeated request gets the same remediation, never a second PR.
  const reserved = await d.store.createRemediation({ id: remId, recommendationId: rec.id, repositoryId: repo.id, ownerId: user.id, incidentId: rec.incidentId, idempotencyKey: key, state: "pr_open", data: { ...data, stopReason: "creating" }, createdBy: user.id, createdAtMs: now });
  if (!reserved.created) return { remediation: reserved.record, created: false };
  const dup = (await d.store.openRemediationsForRepository(repo.id)).filter((x) => x.id !== remId && x.data.patch.some((p) => r.remediation.patch.some((q) => patchKey(p) === patchKey(q))));
  let rem = reserved.record;

  const stop = async (reason: string, type: string, extra: Record<string, unknown> = {}) => {
    const dd = { ...rem.data, ...data, stopReason: reason };
    rem = await d.store.updateRemediation(rem.id, rem.version, "safety_refused", dd, d.now());
    await audit(d, user.id, type, "platform", { reason, requestedBy: user.id, ...extra }, { repositoryId: repo.id, remediationId: rem.id });
    return { remediation: rem, created: true };
  };

  try {
    const readH = await d.hostFor(conn, "read");
    const br = await readH.listBranches(repo.fullName, 1, 100);
    const baseSha = br.items.find((b) => b.name === repo.branch)?.sha;
    if (!baseSha) return await stop(`Base branch ${repo.branch} not found`, "pr_refused");
    data.baseSha = baseSha;
    const runId = await runIdOf(d, user.id, rec.analysisId);
    const sc = await safetyContext(d, repo, readH, r, runId);
    // 1. Safety validation (opening a PR needs no approval; the chain still refuses kill switch, emergency, recent human ...).
    const g = gate(r, repo, sc, null, d.now());
    data.gate = g.gate;
    // Approval and autonomy holds are expected here (the PR is how approval is asked for); any block is a refusal.
    const hardRefusal = g.gate.outcome === "refused" ? (g.gate.trace.find((x) => x.outcome === "block") ?? null) : null;
    step(data, d.now(), "safety_validation", !hardRefusal, hardRefusal ? `${hardRefusal.guardName}: ${hardRefusal.reason}` : `passed (${g.gate.summary}); merge will need ${r.approval.role} approval`);
    if (hardRefusal) return await stop(`Safety: ${hardRefusal.guardName}: ${hardRefusal.reason}`, "pr_refused", { guard: hardRefusal.guardId, escalate: g.gate.escalate });
    if (r.approval.autoRevertBlocked) step(data, d.now(), "auto_revert_blocked", true, r.approval.autoRevertBlocked);
    // 2. Conflicts against the base branch and automated writers.
    const baseValues = await valuesAt(readH, repo.fullName, baseSha, r.remediation.patch, lim(d).fileMaxBytes);
    const ownership = sc.facts ? gitopsOwnershipOf(sc.facts) : null;
    const conflicts = detectGitConflicts({
      patch: r.remediation.patch,
      baseValues,
      history: sc.changes.slice().sort((a, b) => b.committedAtMs - a.committedAtMs),
      controller: ownership ? { name: ownership.controller, selfHeal: ownership.selfHeal } : null,
      openRemediations: dup.map((x) => ({ id: x.id, fields: x.data.patch.map(patchKey) })),
    });
    data.conflicts = conflicts;
    const blocking = conflicts.find((c) => c.blocking);
    step(data, d.now(), "conflict_check", !blocking, conflicts.map((c) => `${c.kind}: ${c.detail}`).join(" | ") || "none");
    if (blocking) return await stop(`Conflict: ${blocking.kind}: ${blocking.detail}`, "pr_refused", { conflict: blocking.kind });
    const effective = r.remediation.patch.filter((p) => baseValues[patchKey(p)] !== p.to);
    if (!effective.length) return await stop("Every field is already restored on the base branch; no PR needed", "pr_not_needed");
    // 3. Write: needs the connection's write grant (requested only now, for PR creation).
    let writeH: GitHost;
    try {
      writeH = await d.hostFor(conn, "write");
    } catch (e) {
      return await stop(`Write access: ${(e as Error).message}`, "pr_refused", { needs: "write" });
    }
    const branch = `cbo/fix-${rec.id.toLowerCase().replace(/[^a-z0-9-]/g, "")}`.slice(0, 60);
    await writeH.createBranch(repo.fullName, branch, baseSha);
    data.branch = branch;
    const byPath = new Map<string, typeof effective>();
    for (const p of effective) byPath.set(p.path, [...(byPath.get(p.path) ?? []), p]);
    let head = baseSha;
    for (const [path, lines] of byPath) {
      const blob = await writeH.readFile(repo.fullName, branch, path, lim(d).fileMaxBytes);
      if (!blob?.text) throw new GitAccessError(409, "PATCH_FILE_MISSING", `${path} cannot be read on ${branch}`);
      const objs = objectsOf(parseManifestFile(path, blob.text));
      let text = blob.text;
      for (const p of lines) {
        const o = objs.find((x) => x.kind === p.objectKind && x.name === p.objectName);
        const line = o ? o.lines[p.field] : undefined;
        if (!line) throw new GitAccessError(409, "PATCH_FIELD_MISSING", `${p.objectKind}/${p.objectName} ${p.field} not found in ${path}`);
        const leaf = splitPath(p.field).at(-1);
        text = patchScalarAtLine(text, line, String(leaf), p.from, p.to);
      }
      // Re-parse: the patched file must still parse and hold exactly the intended values.
      const check = parseManifestFile(path, text);
      if (check.errors.length) throw new GitAccessError(422, "PATCH_BREAKS_FILE", `patched ${path} does not parse: ${check.errors[0].message}`);
      const msg = `${r.remediation.kind === "revert" ? "Revert" : "Fix"} ${lines.map((p) => `${p.objectKind}/${p.objectName} ${splitPath(p.field).at(-1)} ${p.from}→${p.to}`).join(", ")}\n\n${r.summary}\n\nRecommendation: ${rec.id}\nIncident: ${rec.incidentId}\nRequested-By: ${user.displayName} (${user.id})`;
      head = (await writeH.commitFile(repo.fullName, branch, path, text, msg, blob.sha)).commitSha;
    }
    data.headSha = head;
    step(data, d.now(), "fix_branch", true, `${branch} @ ${head.slice(0, 7)} (${byPath.size} file(s))`);
    const pr = await writeH.openPullRequest(repo.fullName, { head: branch, base: repo.branch, title: `[cha-bagan-ops] ${r.summary}`.slice(0, 200), body: prBody(rec.id, r, data) });
    data.prNumber = pr.number;
    data.prUrl = pr.url;
    data.headSha = pr.headSha || head;
    step(data, d.now(), "pull_request", true, `#${pr.number} opened; waiting for ${r.approval.role} approval (an admin)`);
    data.stopReason = null;
    rem = await d.store.updateRemediation(rem.id, rem.version, "pr_open", data, d.now());
    await audit(d, user.id, "pr_opened", user.id, { prNumber: pr.number, url: pr.url, branch, digest, recommendationId: rec.id }, { repositoryId: repo.id, remediationId: rem.id });
    return { remediation: rem, created: true };
  } catch (e) {
    const err = hostError(e);
    step(data, d.now(), "pull_request", false, err.message);
    await stop(`${err.code}: ${err.message}`, "pr_failed");
    throw err;
  }
}

function prBody(recId: string, r: GitOpsRecommendation, data: RemediationData): string {
  const rows = data.patch.map((p) => `| \`${p.path}\` | ${p.objectKind}/${p.objectName} | \`${p.field}\` | \`${p.from}\` | \`${p.to}\` | ${p.basis.kind} ${p.basis.commitSha.slice(0, 7)} |`).join("\n");
  return [
    `Opened by Cha-Bagan Ops for incident **${r.incidentId}** (recommendation \`${recId}\`).`,
    "",
    `**Cause:** ${r.rootCause ?? r.summary}`,
    "",
    "| File | Object | Field | Now | Restores | Source of value |",
    "|---|---|---|---|---|---|",
    rows,
    "",
    `Evidence: ${r.evidenceIds.slice(0, 15).map((x) => `\`${x}\``).join(", ") || "none"}`,
    `Confidence: ${r.confidence}${r.uncertainty ? ` — ${r.uncertainty}` : ""}`,
    `Rollback: ${r.rollback}`,
    "",
    `Requires approval by **${r.approval.role}** in Cha-Bagan Ops before merge. The platform never merges without it, and never pushes to \`${data.baseBranch}\` directly.`,
  ].join("\n");
}

/** Admin decision on a PR remediation. Only a signed-in admin (a human) may approve; never the author of the recommendation engine. */
export async function decidePullRequest(d: GitOpsDeps, user: GitOpsUser, remId: string, decision: "approve" | "reject" | "request_changes", reason: string, expectedDigest?: string | null) {
  if (user.role !== "admin") throw forbidden("ADMIN_REQUIRED", "Only an admin can approve, reject or request changes on a remediation PR", "Ask an admin; engineers can open PRs and merge approved ones");
  if (/agent|bot/i.test(user.id)) throw forbidden("HUMAN_REQUIRED", "An agent or bot cannot decide a remediation", "Approval needs a named human");
  if (!reason.trim()) throw unprocessable("REASON_REQUIRED", "Give a reason for the decision", "It is kept in the audit trail");
  const rem = await d.store.getRemediation(null, remId);
  if (!rem) throw notFound("REMEDIATION_NOT_FOUND", `Remediation "${remId}" was not found`, "See GET /api/gitops/approvals");
  if (expectedDigest && expectedDigest !== rem.data.argsDigest) throw conflict("DIGEST_MISMATCH", "The patch changed since you reviewed it", "Reload the diff and decide again");
  const allowed = decision === "approve" ? ["pr_open"] : ["pr_open", "approved"];
  if (!allowed.includes(rem.state)) throw conflict("INVALID_STATE", `A remediation in state ${rem.state} cannot be ${decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "sent back"}`, `It must be ${allowed.join(" or ")}`);
  const now = d.now();
  await d.store.addApproval({ remediationId: rem.id, decision, actorId: user.id, actorRole: user.role, approverRole: rem.data.approverRole, reason: reason.trim(), argsDigest: rem.data.argsDigest, atMs: now });
  const data = structuredClone(rem.data);
  step(data, now, "human_approval", decision === "approve", `${decision} by ${user.displayName} (${user.id}, ${user.role} holding ${rem.data.approverRole}): ${reason.trim()}`);
  const to: GitOpsPrState = decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "changes_requested";
  if (decision !== "approve") {
    // Compensation for a rejection: close the PR (and say why on it). Changes requested leaves it open.
    try {
      const conn = await d.store.getConnection(rem.ownerId, (await d.store.getRepository(rem.ownerId, rem.repositoryId))!.connectionId);
      if (conn && rem.data.prNumber) {
        const h = await d.hostFor(conn, "write");
        if (decision === "reject") await h.closePullRequest(rem.data.repository, rem.data.prNumber, `Rejected in Cha-Bagan Ops by ${user.displayName}: ${reason.trim()}`);
        else await h.commentPullRequest(rem.data.repository, rem.data.prNumber, `Changes requested in Cha-Bagan Ops by ${user.displayName}: ${reason.trim()}`);
      }
    } catch (e) {
      step(data, d.now(), "pr_comment", false, `could not update the PR on the host: ${(e as Error).message}`);
    }
  }
  return save(d, rem, to, data, user.id, `pr_${to}`, { reason: reason.trim(), approverRole: rem.data.approverRole, digest: rem.data.argsDigest });
}

async function ownedRemediation(d: GitOpsDeps, user: GitOpsUser, remId: string) {
  const rem = await d.store.getRemediation(user.id, remId);
  if (!rem) throw notFound("REMEDIATION_NOT_FOUND", `Remediation "${remId}" was not found`, "List them with GET /api/gitops/pull-requests");
  const repo = await requireRepository(d, user, rem.repositoryId);
  const conn = await requireConnection(d, user, repo.connectionId);
  return { rem, repo, conn };
}

/**
 * CI: the host's checks on the PR head (GitHub Actions etc.) plus the platform's own validation of the changed files
 * (they parse, the patched values are in place, the analysis finds no new error). Any failure stops the saga.
 */
export async function runChecks(d: GitOpsDeps, user: GitOpsUser, remId: string) {
  const { rem, repo, conn } = await ownedRemediation(d, user, remId);
  if (rem.state !== "approved" && rem.state !== "pr_open") throw conflict("INVALID_STATE", `CI runs on an open or approved PR, not in state ${rem.state}`, "See the remediation's steps");
  const host = await viaHost(() => d.hostFor(conn, "read"));
  const data = structuredClone(rem.data);
  const pr = await viaHost(() => host.getPullRequest(repo.fullName, rem.data.prNumber!));
  if (pr.state !== "open") throw conflict("PR_NOT_OPEN", `PR #${pr.number} is ${pr.state} on the host`, "Reopen it on the host or start again");
  if (pr.headSha !== rem.data.headSha) {
    step(data, d.now(), "ci", false, `PR head moved to ${pr.headSha.slice(0, 7)} (expected ${rem.data.headSha?.slice(0, 7)}): someone pushed to the fix branch; the approval does not cover it`);
    return save(d, rem, rem.state === "approved" ? "ci_failed" : "ci_failed", { ...data, stopReason: "PR head changed after review" }, "platform", "ci_failed");
  }
  const hostChecks = await viaHost(() => host.checks(repo.fullName, pr.headSha));
  const platform: NonNullable<RemediationData["ci"]>["platform"] = [];
  const touched = [...new Set(rem.data.patch.map((p) => p.path))];
  const files: ParsedFile[] = [];
  for (const path of touched) {
    const b = await viaHost(() => host.readFile(repo.fullName, pr.headSha, path, lim(d).fileMaxBytes));
    const f = b?.text != null ? parseManifestFile(path, b.text) : null;
    platform.push({ name: `parse ${path}`, ran: true, ok: !!f && f.errors.length === 0, detail: f ? (f.errors[0]?.message ?? "parses") : "missing or unreadable" });
    if (f) files.push(f);
  }
  const values = await viaHost(() => valuesAt(host, repo.fullName, pr.headSha, rem.data.patch, lim(d).fileMaxBytes));
  for (const p of rem.data.patch) platform.push({ name: `value ${p.objectKind}/${p.objectName} ${p.field}`, ran: true, ok: values[patchKey(p)] === p.to, detail: `head holds ${values[patchKey(p)] ?? "nothing"}, expected ${p.to}` });
  const findings = analyzeRepository({ repository: repo.fullName, branch: pr.headBranch, files }).findings.filter((f) => f.category === "syntax" || f.rule.startsWith("schema."));
  platform.push({ name: "schema", ran: true, ok: findings.length === 0, detail: findings.length ? findings.map((f) => `${f.path}:${f.line} ${f.rule}`).join("; ") : "no syntax or schema errors" });
  const platformOk = platform.every((c) => c.ok);
  const state: "pending" | "success" | "failure" | "none" = !platformOk || hostChecks.state === "failure" ? "failure" : hostChecks.state === "pending" ? "pending" : "success";
  data.ci = { state, host: hostChecks, platform, checkedAtMs: d.now() };
  step(data, d.now(), "ci", state !== "failure", `host checks: ${hostChecks.state === "none" ? "none configured" : hostChecks.state}; platform checks: ${platformOk ? "passed" : "FAILED"}`);
  if (state === "failure") return save(d, rem, "ci_failed", { ...data, stopReason: "CI failed: the saga stops here (no merge)" }, "platform", "ci_failed");
  if (state === "pending" || rem.state !== "approved") return save(d, rem, rem.state, data, "platform", "ci_checked", { ci: state });
  return save(d, rem, "ci_passed", data, "platform", "ci_passed");
}

/** Merge (execution, separate from approval): needs approval + green CI; re-runs the safety chain with the grant. */
export async function mergePullRequest(d: GitOpsDeps, user: GitOpsUser, remId: string) {
  const { rem, repo, conn } = await ownedRemediation(d, user, remId);
  if (rem.state !== "ci_passed") throw conflict("INVALID_STATE", `Merge needs an approved PR with passing CI; this one is ${rem.state}`, rem.state === "pr_open" ? "Wait for an admin's approval" : rem.state === "approved" ? "Run CI first" : "See the remediation's steps");
  const approvals = await d.store.approvals(rem.id);
  const last = approvals.filter((a) => a.decision === "approve").at(-1);
  if (!last || last.argsDigest !== rem.data.argsDigest) throw conflict("APPROVAL_MISSING", "No approval covers this exact patch", "An admin must approve it");
  const readH = await viaHost(() => d.hostFor(conn, "read"));
  const rec = await d.store.getRecommendation(user.id, rem.recommendationId);
  const runId = rec ? await runIdOf(d, user.id, rec.analysisId) : null;
  const sc = await safetyContext(d, repo, readH, rec!.data, runId);
  const grant: ApprovalGrant = { actionId: `GITOPS-${rec!.data.id}`, argsDigest: last.argsDigest, approvedBy: last.actorId, role: rem.data.approverRole, approverKind: "human", atMs: last.atMs };
  const g = gate({ ...rec!.data, remediation: { ...rec!.data.remediation, patch: rem.data.patch } }, repo, sc, grant, d.now());
  const data = structuredClone(rem.data);
  data.gate = g.gate;
  if (g.gate.outcome !== "execute") {
    const why = g.gate.trace.find((x) => x.outcome !== "pass") ?? null;
    const reason = `${why?.guardName ?? g.gate.blockedBy ?? "gate"}: ${why?.reason ?? g.gate.summary}`;
    step(data, d.now(), "merge", false, `safety chain did not allow the merge (${g.gate.outcome}): ${reason}`);
    if (g.gate.outcome === "requires_approval") throw conflict("APPROVAL_NOT_ACCEPTED", "The safety chain does not accept the recorded approval for this merge", reason);
    return save(d, rem, "escalated", { ...data, stopReason: `Safety at merge: ${reason}` }, "platform", "merge_refused");
  }
  // The base must still hold the values the patch replaces (a later commit could have touched them).
  const br = await viaHost(() => readH.listBranches(repo.fullName, 1, 100));
  const baseSha = br.items.find((b) => b.name === repo.branch)?.sha ?? rem.data.baseSha;
  const baseValues = await viaHost(() => valuesAt(readH, repo.fullName, baseSha, rem.data.patch, lim(d).fileMaxBytes));
  const moved = detectGitConflicts({ patch: rem.data.patch, baseValues, history: [] }).find((c) => c.blocking);
  if (moved) {
    step(data, d.now(), "merge", false, moved.detail);
    return save(d, rem, "escalated", { ...data, stopReason: `Conflict at merge: ${moved.detail}` }, "platform", "merge_refused");
  }
  const writeH = await viaHost(() => d.hostFor(conn, "write"));
  const res = await viaHost(() => writeH.mergePullRequest(repo.fullName, rem.data.prNumber!, rem.data.headSha!, `Merge remediation ${rem.id} (approved by ${last.actorId})`));
  data.mergeSha = res.mergeSha;
  data.mergedAtMs = d.now();
  step(data, d.now(), "merge", true, `merged as ${res.mergeSha.slice(0, 7)} by ${user.displayName} after approval by ${last.actorId}`);
  return save(d, rem, "merged", data, user.id, "pr_merged", { mergeSha: res.mergeSha });
}

/** GitOps sync: asks the controller (Argo CD) whether it applied the merge; a simulated controller is labelled as such. */
export async function checkSync(d: GitOpsDeps, user: GitOpsUser, remId: string) {
  const { rem, repo, conn } = await ownedRemediation(d, user, remId);
  if (rem.state !== "merged") throw conflict("INVALID_STATE", `Sync is checked after merge; this remediation is ${rem.state}`, "See its steps");
  const host = await viaHost(() => d.hostFor(conn, "read"));
  const port = d.syncFor(repo, host);
  const app = repo.settings.argoApplication ?? repo.fullName;
  const s = await port.status(app).catch((e) => ({ application: app, revision: null, sync: "Unknown", health: "Unknown", operation: "Error", reconciledAtMs: null, message: (e as Error).message, simulated: port.simulated, source: "error" }) as any);
  const data = structuredClone(rem.data);
  data.sync = { ...s, checkedAtMs: d.now() };
  const label = s.simulated ? "SIMULATED controller — not a real deployment" : s.source;
  const applied = s.revision && rem.data.mergeSha && (s.revision === rem.data.mergeSha || rem.data.mergeSha.startsWith(s.revision) || s.revision.startsWith(rem.data.mergeSha));
  if (s.operation === "Failed" || s.operation === "Error" || s.health === "Degraded") {
    step(data, d.now(), "gitops_sync", false, `${label}: ${s.sync}/${s.health}/${s.operation}: ${s.message ?? ""}`);
    return save(d, rem, "sync_failed", { ...data, stopReason: "GitOps sync failed" }, "platform", "sync_failed");
  }
  if (applied && s.sync === "Synced") {
    step(data, d.now(), "gitops_sync", true, `${label}: revision ${String(s.revision).slice(0, 7)} ${s.sync}/${s.health}`);
    return save(d, rem, "synced", data, "platform", "synced", { simulated: s.simulated });
  }
  step(data, d.now(), "gitops_sync", true, `${label}: waiting (${s.sync}/${s.health}, revision ${s.revision?.slice(0, 7) ?? "?"})`);
  return save(d, rem, "merged", data, "platform", "sync_pending", { simulated: s.simulated });
}

/**
 * Runtime verification: cause removed (the base branch holds the restored value, nothing put the bad one back) and
 * symptom resolved (post-change telemetry at the SLO for the hold period). Without post-change telemetry the symptom
 * is reported as not measured: the remediation stays "synced", never "verified" on a guess.
 */
export async function verify(d: GitOpsDeps, user: GitOpsUser, remId: string) {
  const { rem, repo, conn } = await ownedRemediation(d, user, remId);
  if (rem.state !== "synced") throw conflict("INVALID_STATE", `Verification runs after sync; this remediation is ${rem.state}`, "See its steps");
  const host = await viaHost(() => d.hostFor(conn, "read"));
  const data = structuredClone(rem.data);
  const br = await viaHost(() => host.listBranches(repo.fullName, 1, 100));
  const head = br.items.find((b) => b.name === repo.branch)?.sha ?? repo.branch;
  const headValues = await viaHost(() => valuesAt(host, repo.fullName, head, rem.data.patch, lim(d).fileMaxBytes));
  const history = await readRepoHistory(d, repo, host);
  const regression = detectSilentRegression(rem.data.patch, headValues, history.changes, rem.data.mergedAtMs ?? 0);
  if (regression) {
    data.conflicts = [...data.conflicts, regression];
    data.verification = { causeRemoved: false, symptomResolved: null, recovered: false, reason: regression.detail, measured: false, checkedAtMs: d.now() };
    step(data, d.now(), "verification", false, regression.detail);
    return save(d, rem, "not_recovered", { ...data, stopReason: "Silent regression: escalate, no second revert" }, "verifier", "silent_regression");
  }
  const rec = await d.store.getRecommendation(user.id, rem.recommendationId);
  const runId = rec ? await runIdOf(d, user.id, rec.analysisId) : null;
  const snaps = runId && d.postChangeSnapshots ? await d.postChangeSnapshots(runId, rem.data.mergedAtMs ?? d.now()) : null;
  const settings = await d.settings();
  if (!snaps) {
    data.verification = { causeRemoved: true, symptomResolved: null, recovered: false, measured: false, reason: "Cause removed (the base branch holds the restored values). Symptom NOT measured: no post-change telemetry is available for this run (fixture replay), so recovery is not claimed.", checkedAtMs: d.now() };
    step(data, d.now(), "verification", true, data.verification.reason);
    return save(d, rem, "synced", data, "verifier", "verification_inconclusive");
  }
  const objective = (settings.config as any).slo?.objective ?? 0.999;
  const v = verifyRecovery({ snapshots: snaps, objective, holdMs: 5 * 60_000, nowMs: d.now(), causeRemoved: true, minRequests: 20 });
  data.verification = { causeRemoved: v.causeRemoved, symptomResolved: v.symptomResolved, recovered: v.recovered, reason: v.reason, measured: true, checkedAtMs: d.now() };
  step(data, d.now(), "verification", v.recovered, v.reason);
  if (v.recovered) return save(d, rem, "verified", data, "verifier", "verified");
  if (v.next === "keep_watching") return save(d, rem, "synced", data, "verifier", "verification_pending");
  return save(d, rem, "not_recovered", { ...data, stopReason: v.reason }, "verifier", "not_recovered");
}

/** Escalation: a terminal stop with a reason; it never triggers another automatic attempt (no loops). */
export async function escalate(d: GitOpsDeps, user: GitOpsUser, remId: string, reason: string) {
  const { rem } = await ownedRemediation(d, user, remId);
  if (TERMINAL_STATES.has(rem.state)) throw conflict("INVALID_STATE", `Remediation is already ${rem.state}`, "Nothing to escalate");
  const data = structuredClone(rem.data);
  step(data, d.now(), "escalation", true, `${user.displayName}: ${reason}`);
  return save(d, rem, "escalated", { ...data, stopReason: reason }, user.id, "escalated", { reason });
}

/** Close an open PR without merging (compensation). */
export async function closeRemediation(d: GitOpsDeps, user: GitOpsUser, remId: string, reason: string) {
  const { rem, repo, conn } = await ownedRemediation(d, user, remId);
  if (!["pr_open", "changes_requested", "approved", "ci_failed", "ci_passed"].includes(rem.state)) throw conflict("INVALID_STATE", `A ${rem.state} remediation cannot be closed`, "Only unmerged PRs can be closed");
  const data = structuredClone(rem.data);
  if (rem.data.prNumber) {
    const h = await viaHost(() => d.hostFor(conn, "write"));
    await viaHost(() => h.closePullRequest(repo.fullName, rem.data.prNumber!, `Closed in Cha-Bagan Ops by ${user.displayName}: ${reason}`));
  }
  step(data, d.now(), "close", true, `${user.displayName}: ${reason}`);
  return save(d, rem, "closed", { ...data, stopReason: reason }, user.id, "pr_closed", { reason });
}

export const SECRET_PLACEHOLDER = REDACTED;
export { objectKey };
