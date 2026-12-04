// GitOps persistence: one interface, a Postgres implementation (migration 009) and an in-memory one for tests.
// Every read and write is scoped to an owner (the signed-in user who connected the repository); a record of another
// owner is "not found", never "forbidden", so its existence does not leak. The only cross-owner query is the admin
// approval queue, which returns remediation metadata (no repository content).

import type { ConfigFinding, FieldChangeRecord, GitOpsPrState, GitOpsRecommendation, PatchLine, RecommendationCheck, GateDecision, CommitSummary, GitConflict, CheckSummary, SyncStatus } from "@ops/core";
import type { Sql } from "./client";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface GitConnection {
  id: string;
  ownerId: string;
  provider: "github" | "local";
  accountLogin: string;
  access: "read" | "write";
  scopes: string[];
  tokenCiphertext: string | null;
  tokenExpiresAtMs: number | null;
  status: "active" | "revoked" | "expired" | "error";
  lastError: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface RepositorySettings {
  /** GitOps application roots (from Argo CD Applications / Flux Kustomizations found in the repo, or set by hand). */
  appRoots: string[];
  /** Argo CD application whose sync status confirms a merge; null = simulated controller. */
  argoApplication: string | null;
  /** Names the organisation knows as service accounts (author classification). */
  serviceAccounts: string[];
  /** Scenario run whose telemetry this repository is correlated with by default (fixture demos). */
  scenarioId?: string | null;
}

export interface GitRepositoryRecord {
  id: string;
  ownerId: string;
  connectionId: string;
  provider: "github" | "local";
  fullName: string;
  defaultBranch: string;
  branch: string;
  private: boolean;
  url: string;
  settings: RepositorySettings;
  lastSyncAtMs: number | null;
  lastScanId: string | null;
  createdAtMs: number;
}

export interface ScanSummary {
  filesScanned: number;
  filesListed: number;
  objects: number;
  truncated: boolean;
  skipped: { path: string; reason: string }[];
  bySeverity: Record<string, number>;
  byRole: Record<string, number>;
  notJudged: string[];
  durationMs: number;
}

export interface ScanRecord {
  id: string;
  repositoryId: string;
  ownerId: string;
  branch: string;
  commitSha: string | null;
  status: "running" | "done" | "failed";
  summary: ScanSummary | null;
  error: string | null;
  startedAtMs: number;
  finishedAtMs: number | null;
}

export interface CommitRecord {
  repositoryId: string;
  sha: string;
  committedAtMs: number;
  commit: CommitSummary & { mergedBy?: string | null; mergedAtMs?: number | null; prNumber?: number | null; principal?: string };
  fieldChanges: FieldChangeRecord[];
}

export interface AnalysisRecord {
  id: string;
  repositoryId: string;
  ownerId: string;
  incidentId: string;
  status: "done" | "failed";
  result: any;
  error: string | null;
  createdBy: string;
  createdAtMs: number;
}

export interface RecommendationRecord {
  id: string;
  analysisId: string;
  repositoryId: string;
  ownerId: string;
  incidentId: string;
  data: GitOpsRecommendation;
  validation: RecommendationCheck["errors"];
  decision: "proposed" | "accepted" | "rejected" | "changes_requested";
  decidedBy: string | null;
  decidedAtMs: number | null;
  decisionReason: string | null;
  createdAtMs: number;
}

export interface RemediationData {
  provider: "github" | "local";
  repository: string;
  baseBranch: string;
  baseSha: string;
  branch: string | null;
  prNumber: number | null;
  prUrl: string | null;
  headSha: string | null;
  mergeSha: string | null;
  mergedAtMs: number | null;
  patch: PatchLine[];
  argsDigest: string;
  approverRole: string;
  gate: GateDecision | null;
  conflicts: GitConflict[];
  ci: { state: "pending" | "success" | "failure" | "none"; host: CheckSummary | null; platform: { name: string; ok: boolean; detail: string; ran: boolean }[]; checkedAtMs: number } | null;
  sync: (SyncStatus & { checkedAtMs: number }) | null;
  verification: { causeRemoved: boolean | null; symptomResolved: boolean | null; recovered: boolean; reason: string; measured: boolean; checkedAtMs: number } | null;
  /** The saga's step log, in order (R11). */
  steps: { step: string; ok: boolean; atMs: number; detail: string }[];
  stopReason: string | null;
}

export interface RemediationRecord {
  id: string;
  recommendationId: string;
  repositoryId: string;
  ownerId: string;
  incidentId: string;
  idempotencyKey: string;
  state: GitOpsPrState;
  version: number;
  data: RemediationData;
  createdBy: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ApprovalRecord {
  id: number;
  remediationId: string;
  decision: "approve" | "reject" | "request_changes";
  actorId: string;
  actorRole: string;
  approverRole: string;
  reason: string;
  argsDigest: string;
  atMs: number;
}

export interface GitOpsEvent {
  id: number;
  ownerId: string;
  repositoryId: string | null;
  remediationId: string | null;
  type: string;
  actor: string;
  payload: Record<string, unknown>;
  atMs: number;
}

export class StaleRemediationError extends Error {
  constructor(id: string) {
    super(`remediation ${id} changed meanwhile; reload and retry`);
  }
}

export interface GitOpsStore {
  // connections
  createConnection(c: Omit<GitConnection, "createdAtMs" | "updatedAtMs">): Promise<GitConnection>;
  getConnection(ownerId: string, id: string): Promise<GitConnection | null>;
  listConnections(ownerId: string): Promise<GitConnection[]>;
  updateConnection(ownerId: string, id: string, patch: Partial<Pick<GitConnection, "access" | "status" | "lastError" | "tokenCiphertext" | "tokenExpiresAtMs" | "scopes">>): Promise<GitConnection | null>;
  deleteConnection(ownerId: string, id: string): Promise<boolean>;
  // repositories
  upsertRepository(r: Omit<GitRepositoryRecord, "createdAtMs" | "lastSyncAtMs" | "lastScanId">): Promise<GitRepositoryRecord>;
  getRepository(ownerId: string, id: string): Promise<GitRepositoryRecord | null>;
  listRepositories(ownerId: string): Promise<GitRepositoryRecord[]>;
  updateRepository(ownerId: string, id: string, patch: Partial<Pick<GitRepositoryRecord, "branch" | "settings" | "lastSyncAtMs" | "lastScanId" | "defaultBranch">>): Promise<GitRepositoryRecord | null>;
  deleteRepository(ownerId: string, id: string): Promise<boolean>;
  /** Webhook routing only: every owner's record of one repository (no content is read through this). */
  repositoriesByFullName(provider: string, fullName: string): Promise<GitRepositoryRecord[]>;
  // scans
  createScan(s: Omit<ScanRecord, "finishedAtMs" | "summary" | "error">): Promise<ScanRecord>;
  finishScan(ownerId: string, id: string, r: { status: "done" | "failed"; commitSha?: string | null; summary?: ScanSummary; error?: string; findings?: ConfigFinding[] }): Promise<void>;
  getScan(ownerId: string, id: string): Promise<ScanRecord | null>;
  listScans(ownerId: string, repositoryId: string, limit: number): Promise<ScanRecord[]>;
  findings(ownerId: string, scanId: string, filter?: { severity?: string; category?: string; path?: string }): Promise<ConfigFinding[]>;
  // commit cache
  getCommits(repositoryId: string, shas: string[]): Promise<Map<string, CommitRecord>>;
  putCommits(records: CommitRecord[]): Promise<void>;
  // analyses + recommendations
  createAnalysis(a: AnalysisRecord): Promise<AnalysisRecord>;
  getAnalysis(ownerId: string, id: string): Promise<AnalysisRecord | null>;
  listAnalyses(ownerId: string, limit: number): Promise<AnalysisRecord[]>;
  createRecommendation(r: RecommendationRecord): Promise<RecommendationRecord>;
  getRecommendation(ownerId: string, id: string): Promise<RecommendationRecord | null>;
  listRecommendations(ownerId: string, limit: number): Promise<RecommendationRecord[]>;
  decideRecommendation(ownerId: string, id: string, d: { decision: RecommendationRecord["decision"]; by: string; reason: string; atMs: number }): Promise<RecommendationRecord | null>;
  // remediations
  /** Idempotent on idempotencyKey: an existing remediation with the same key is returned, never duplicated. */
  createRemediation(r: Omit<RemediationRecord, "version" | "updatedAtMs">): Promise<{ record: RemediationRecord; created: boolean }>;
  getRemediation(ownerId: string | null, id: string): Promise<RemediationRecord | null>;
  listRemediations(ownerId: string, limit: number): Promise<RemediationRecord[]>;
  /** For admins: remediations waiting for a decision, across owners (metadata only). */
  listAwaitingApproval(limit: number): Promise<RemediationRecord[]>;
  openRemediationsForRepository(repositoryId: string): Promise<RemediationRecord[]>;
  /** Optimistic: fails with StaleRemediationError when `expectedVersion` is not current. */
  updateRemediation(id: string, expectedVersion: number, state: GitOpsPrState, data: RemediationData, atMs: number): Promise<RemediationRecord>;
  addApproval(a: Omit<ApprovalRecord, "id">): Promise<ApprovalRecord>;
  approvals(remediationId: string): Promise<ApprovalRecord[]>;
  // events
  addEvent(e: Omit<GitOpsEvent, "id">): Promise<void>;
  events(ownerId: string, filter: { remediationId?: string; repositoryId?: string; limit: number }): Promise<GitOpsEvent[]>;
}

const OPEN: GitOpsPrState[] = ["pr_open", "changes_requested", "approved", "ci_passed", "merged", "synced"];

// ---------------------------------------------------------------------------------------------------------------
// In memory (tests, and the zero-dependency local demo when Postgres is down)
// ---------------------------------------------------------------------------------------------------------------

export class MemoryGitOpsStore implements GitOpsStore {
  private conns = new Map<string, GitConnection>();
  private repos = new Map<string, GitRepositoryRecord>();
  private scans = new Map<string, ScanRecord>();
  private finds = new Map<string, ConfigFinding[]>();
  private commits = new Map<string, CommitRecord>();
  private analyses = new Map<string, AnalysisRecord>();
  private recs = new Map<string, RecommendationRecord>();
  private rems = new Map<string, RemediationRecord>();
  private apprs: ApprovalRecord[] = [];
  private evs: GitOpsEvent[] = [];
  constructor(private readonly now: () => number = Date.now) {}

  private own = <T extends { ownerId: string }>(x: T | undefined, ownerId: string | null): T | null => (x && (ownerId === null || x.ownerId === ownerId) ? structuredClone(x) : null);

  async createConnection(c: Omit<GitConnection, "createdAtMs" | "updatedAtMs">) {
    const r = { ...c, createdAtMs: this.now(), updatedAtMs: this.now() };
    this.conns.set(c.id, r);
    return structuredClone(r);
  }
  async getConnection(ownerId: string, id: string) {
    return this.own(this.conns.get(id), ownerId);
  }
  async listConnections(ownerId: string) {
    return [...this.conns.values()].filter((c) => c.ownerId === ownerId).map((c) => structuredClone(c));
  }
  async updateConnection(ownerId: string, id: string, patch: Partial<GitConnection>) {
    const c = this.conns.get(id);
    if (!c || c.ownerId !== ownerId) return null;
    Object.assign(c, patch, { updatedAtMs: this.now() });
    return structuredClone(c);
  }
  async deleteConnection(ownerId: string, id: string) {
    const c = this.conns.get(id);
    if (!c || c.ownerId !== ownerId) return false;
    this.conns.delete(id);
    for (const [rid, r] of this.repos) if (r.connectionId === id) this.repos.delete(rid);
    return true;
  }
  async upsertRepository(r: Omit<GitRepositoryRecord, "createdAtMs" | "lastSyncAtMs" | "lastScanId">) {
    const existing = [...this.repos.values()].find((x) => x.ownerId === r.ownerId && x.provider === r.provider && x.fullName === r.fullName);
    const rec: GitRepositoryRecord = existing ? { ...existing, ...r, id: existing.id } : { ...r, createdAtMs: this.now(), lastSyncAtMs: null, lastScanId: null };
    this.repos.set(rec.id, rec);
    return structuredClone(rec);
  }
  async getRepository(ownerId: string, id: string) {
    return this.own(this.repos.get(id), ownerId);
  }
  async listRepositories(ownerId: string) {
    return [...this.repos.values()].filter((r) => r.ownerId === ownerId).map((r) => structuredClone(r));
  }
  async updateRepository(ownerId: string, id: string, patch: Partial<GitRepositoryRecord>) {
    const r = this.repos.get(id);
    if (!r || r.ownerId !== ownerId) return null;
    Object.assign(r, patch);
    return structuredClone(r);
  }
  async deleteRepository(ownerId: string, id: string) {
    const r = this.repos.get(id);
    if (!r || r.ownerId !== ownerId) return false;
    return this.repos.delete(id);
  }
  async repositoriesByFullName(provider: string, fullName: string) {
    return [...this.repos.values()].filter((r) => r.provider === provider && r.fullName.toLowerCase() === fullName.toLowerCase()).map((r) => structuredClone(r));
  }
  async createScan(s: Omit<ScanRecord, "finishedAtMs" | "summary" | "error">) {
    const r: ScanRecord = { ...s, finishedAtMs: null, summary: null, error: null };
    this.scans.set(s.id, r);
    return structuredClone(r);
  }
  async finishScan(ownerId: string, id: string, r: { status: "done" | "failed"; commitSha?: string | null; summary?: ScanSummary; error?: string; findings?: ConfigFinding[] }) {
    const s = this.scans.get(id);
    if (!s || s.ownerId !== ownerId) return;
    Object.assign(s, { status: r.status, commitSha: r.commitSha ?? s.commitSha, summary: r.summary ?? null, error: r.error ?? null, finishedAtMs: this.now() });
    if (r.findings) this.finds.set(id, structuredClone(r.findings));
  }
  async getScan(ownerId: string, id: string) {
    return this.own(this.scans.get(id), ownerId);
  }
  async listScans(ownerId: string, repositoryId: string, limit: number) {
    return [...this.scans.values()].filter((s) => s.ownerId === ownerId && s.repositoryId === repositoryId).sort((a, b) => b.startedAtMs - a.startedAtMs).slice(0, limit).map((s) => structuredClone(s));
  }
  async findings(ownerId: string, scanId: string, filter: { severity?: string; category?: string; path?: string } = {}) {
    const s = this.scans.get(scanId);
    if (!s || s.ownerId !== ownerId) return [];
    return (this.finds.get(scanId) ?? []).filter((f) => (!filter.severity || f.severity === filter.severity) && (!filter.category || f.category === filter.category) && (!filter.path || f.path.startsWith(filter.path))).map((f) => structuredClone(f));
  }
  async getCommits(repositoryId: string, shas: string[]) {
    const m = new Map<string, CommitRecord>();
    for (const s of shas) {
      const c = this.commits.get(`${repositoryId}|${s}`);
      if (c) m.set(s, structuredClone(c));
    }
    return m;
  }
  async putCommits(records: CommitRecord[]) {
    for (const r of records) this.commits.set(`${r.repositoryId}|${r.sha}`, structuredClone(r));
  }
  async createAnalysis(a: AnalysisRecord) {
    this.analyses.set(a.id, structuredClone(a));
    return a;
  }
  async getAnalysis(ownerId: string, id: string) {
    return this.own(this.analyses.get(id), ownerId);
  }
  async listAnalyses(ownerId: string, limit: number) {
    return [...this.analyses.values()].filter((a) => a.ownerId === ownerId).sort((a, b) => b.createdAtMs - a.createdAtMs).slice(0, limit).map((a) => structuredClone(a));
  }
  async createRecommendation(r: RecommendationRecord) {
    this.recs.set(r.id, structuredClone(r));
    return r;
  }
  async getRecommendation(ownerId: string, id: string) {
    return this.own(this.recs.get(id), ownerId);
  }
  async listRecommendations(ownerId: string, limit: number) {
    return [...this.recs.values()].filter((r) => r.ownerId === ownerId).sort((a, b) => b.createdAtMs - a.createdAtMs).slice(0, limit).map((r) => structuredClone(r));
  }
  async decideRecommendation(ownerId: string, id: string, d: { decision: RecommendationRecord["decision"]; by: string; reason: string; atMs: number }) {
    const r = this.recs.get(id);
    if (!r || r.ownerId !== ownerId) return null;
    Object.assign(r, { decision: d.decision, decidedBy: d.by, decisionReason: d.reason, decidedAtMs: d.atMs });
    return structuredClone(r);
  }
  async createRemediation(r: Omit<RemediationRecord, "version" | "updatedAtMs">) {
    const existing = [...this.rems.values()].find((x) => x.idempotencyKey === r.idempotencyKey);
    if (existing) return { record: structuredClone(existing), created: false };
    const rec: RemediationRecord = { ...r, version: 1, updatedAtMs: r.createdAtMs };
    this.rems.set(r.id, rec);
    return { record: structuredClone(rec), created: true };
  }
  async getRemediation(ownerId: string | null, id: string) {
    return this.own(this.rems.get(id), ownerId);
  }
  async listRemediations(ownerId: string, limit: number) {
    return [...this.rems.values()].filter((r) => r.ownerId === ownerId).sort((a, b) => b.createdAtMs - a.createdAtMs).slice(0, limit).map((r) => structuredClone(r));
  }
  async listAwaitingApproval(limit: number) {
    return [...this.rems.values()].filter((r) => r.state === "pr_open").sort((a, b) => a.createdAtMs - b.createdAtMs).slice(0, limit).map((r) => structuredClone(r));
  }
  async openRemediationsForRepository(repositoryId: string) {
    return [...this.rems.values()].filter((r) => r.repositoryId === repositoryId && OPEN.includes(r.state)).map((r) => structuredClone(r));
  }
  async updateRemediation(id: string, expectedVersion: number, state: GitOpsPrState, data: RemediationData, atMs: number) {
    const r = this.rems.get(id);
    if (!r || r.version !== expectedVersion) throw new StaleRemediationError(id);
    Object.assign(r, { state, data: structuredClone(data), version: r.version + 1, updatedAtMs: atMs });
    return structuredClone(r);
  }
  async addApproval(a: Omit<ApprovalRecord, "id">) {
    const r = { ...a, id: this.apprs.length + 1 };
    this.apprs.push(r);
    return structuredClone(r);
  }
  async approvals(remediationId: string) {
    return this.apprs.filter((a) => a.remediationId === remediationId).map((a) => structuredClone(a));
  }
  async addEvent(e: Omit<GitOpsEvent, "id">) {
    this.evs.push({ ...structuredClone(e), id: this.evs.length + 1 });
  }
  async events(ownerId: string, f: { remediationId?: string; repositoryId?: string; limit: number }) {
    return this.evs
      .filter((e) => e.ownerId === ownerId && (!f.remediationId || e.remediationId === f.remediationId) && (!f.repositoryId || e.repositoryId === f.repositoryId))
      .sort((a, b) => b.id - a.id)
      .slice(0, f.limit)
      .map((e) => structuredClone(e));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Postgres
// ---------------------------------------------------------------------------------------------------------------

const t = (d: any): number | null => (d ? new Date(d).getTime() : null);
const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

const conn = (r: any): GitConnection => ({
  id: r.id,
  ownerId: r.owner_id,
  provider: r.provider,
  accountLogin: r.account_login,
  access: r.access,
  scopes: r.scopes ?? [],
  tokenCiphertext: r.token_ciphertext,
  tokenExpiresAtMs: t(r.token_expires_at),
  status: r.status,
  lastError: r.last_error,
  createdAtMs: t(r.created_at)!,
  updatedAtMs: t(r.updated_at)!,
});
const repo = (r: any): GitRepositoryRecord => ({
  id: r.id,
  ownerId: r.owner_id,
  connectionId: r.connection_id,
  provider: r.provider,
  fullName: r.full_name,
  defaultBranch: r.default_branch,
  branch: r.branch,
  private: r.private,
  url: r.url,
  settings: r.settings,
  lastSyncAtMs: t(r.last_sync_at),
  lastScanId: r.last_scan_id,
  createdAtMs: t(r.created_at)!,
});
const scan = (r: any): ScanRecord => ({ id: r.id, repositoryId: r.repository_id, ownerId: r.owner_id, branch: r.branch, commitSha: r.commit_sha, status: r.status, summary: r.status === "running" ? null : r.summary, error: r.error, startedAtMs: t(r.started_at)!, finishedAtMs: t(r.finished_at) });
const analysis = (r: any): AnalysisRecord => ({ id: r.id, repositoryId: r.repository_id, ownerId: r.owner_id, incidentId: r.incident_id, status: r.status, result: r.result, error: r.error, createdBy: r.created_by, createdAtMs: t(r.created_at)! });
const rec = (r: any): RecommendationRecord => ({
  id: r.id,
  analysisId: r.analysis_id,
  repositoryId: r.repository_id,
  ownerId: r.owner_id,
  incidentId: r.incident_id,
  data: r.data,
  validation: r.validation,
  decision: r.decision,
  decidedBy: r.decided_by,
  decidedAtMs: t(r.decided_at),
  decisionReason: r.decision_reason,
  createdAtMs: t(r.created_at)!,
});
const rem = (r: any): RemediationRecord => ({
  id: r.id,
  recommendationId: r.recommendation_id,
  repositoryId: r.repository_id,
  ownerId: r.owner_id,
  incidentId: r.incident_id,
  idempotencyKey: r.idempotency_key,
  state: r.state,
  version: r.version,
  data: r.data,
  createdBy: r.created_by,
  createdAtMs: t(r.created_at)!,
  updatedAtMs: t(r.updated_at)!,
});

export class PgGitOpsStore implements GitOpsStore {
  constructor(private readonly sql: Sql) {}
  private j = (v: unknown) => this.sql.json(v as any);

  async createConnection(c: Omit<GitConnection, "createdAtMs" | "updatedAtMs">) {
    const [r] = await this.sql`
      INSERT INTO gitops_connections (id, owner_id, provider, account_login, access, scopes, token_ciphertext, token_expires_at, status, last_error)
      VALUES (${c.id}, ${c.ownerId}, ${c.provider}, ${c.accountLogin}, ${c.access}, ${this.j(c.scopes)}, ${c.tokenCiphertext}, ${iso(c.tokenExpiresAtMs)}, ${c.status}, ${c.lastError})
      RETURNING *`;
    return conn(r);
  }
  async getConnection(ownerId: string, id: string) {
    const [r] = await this.sql`SELECT * FROM gitops_connections WHERE id = ${id} AND owner_id = ${ownerId}`;
    return r ? conn(r) : null;
  }
  async listConnections(ownerId: string) {
    return (await this.sql`SELECT * FROM gitops_connections WHERE owner_id = ${ownerId} ORDER BY created_at`).map(conn);
  }
  async updateConnection(ownerId: string, id: string, p: Partial<GitConnection>) {
    const [r] = await this.sql`
      UPDATE gitops_connections SET
        access = COALESCE(${p.access ?? null}, access),
        status = COALESCE(${p.status ?? null}, status),
        last_error = ${p.lastError === undefined ? this.sql`last_error` : p.lastError},
        token_ciphertext = ${p.tokenCiphertext === undefined ? this.sql`token_ciphertext` : p.tokenCiphertext},
        token_expires_at = ${p.tokenExpiresAtMs === undefined ? this.sql`token_expires_at` : iso(p.tokenExpiresAtMs)},
        scopes = ${p.scopes === undefined ? this.sql`scopes` : this.j(p.scopes)},
        updated_at = now()
      WHERE id = ${id} AND owner_id = ${ownerId} RETURNING *`;
    return r ? conn(r) : null;
  }
  async deleteConnection(ownerId: string, id: string) {
    return (await this.sql`DELETE FROM gitops_connections WHERE id = ${id} AND owner_id = ${ownerId}`).count > 0;
  }
  async upsertRepository(r: Omit<GitRepositoryRecord, "createdAtMs" | "lastSyncAtMs" | "lastScanId">) {
    const [x] = await this.sql`
      INSERT INTO gitops_repositories (id, owner_id, connection_id, provider, full_name, default_branch, branch, private, url, settings)
      VALUES (${r.id}, ${r.ownerId}, ${r.connectionId}, ${r.provider}, ${r.fullName}, ${r.defaultBranch}, ${r.branch}, ${r.private}, ${r.url}, ${this.j(r.settings)})
      ON CONFLICT (owner_id, provider, full_name) DO UPDATE SET connection_id = EXCLUDED.connection_id, default_branch = EXCLUDED.default_branch,
        branch = EXCLUDED.branch, private = EXCLUDED.private, url = EXCLUDED.url, settings = EXCLUDED.settings
      RETURNING *`;
    return repo(x);
  }
  async getRepository(ownerId: string, id: string) {
    const [r] = await this.sql`SELECT * FROM gitops_repositories WHERE id = ${id} AND owner_id = ${ownerId}`;
    return r ? repo(r) : null;
  }
  async listRepositories(ownerId: string) {
    return (await this.sql`SELECT * FROM gitops_repositories WHERE owner_id = ${ownerId} ORDER BY full_name`).map(repo);
  }
  async updateRepository(ownerId: string, id: string, p: Partial<GitRepositoryRecord>) {
    const [r] = await this.sql`
      UPDATE gitops_repositories SET
        branch = COALESCE(${p.branch ?? null}, branch),
        default_branch = COALESCE(${p.defaultBranch ?? null}, default_branch),
        settings = ${p.settings === undefined ? this.sql`settings` : this.j(p.settings)},
        last_sync_at = ${p.lastSyncAtMs === undefined ? this.sql`last_sync_at` : iso(p.lastSyncAtMs)},
        last_scan_id = ${p.lastScanId === undefined ? this.sql`last_scan_id` : p.lastScanId}
      WHERE id = ${id} AND owner_id = ${ownerId} RETURNING *`;
    return r ? repo(r) : null;
  }
  async deleteRepository(ownerId: string, id: string) {
    return (await this.sql`DELETE FROM gitops_repositories WHERE id = ${id} AND owner_id = ${ownerId}`).count > 0;
  }
  async repositoriesByFullName(provider: string, fullName: string) {
    return (await this.sql`SELECT * FROM gitops_repositories WHERE provider = ${provider} AND lower(full_name) = lower(${fullName})`).map(repo);
  }
  async createScan(s: Omit<ScanRecord, "finishedAtMs" | "summary" | "error">) {
    const [r] = await this.sql`
      INSERT INTO gitops_scans (id, repository_id, owner_id, branch, commit_sha, status, started_at)
      VALUES (${s.id}, ${s.repositoryId}, ${s.ownerId}, ${s.branch}, ${s.commitSha}, ${s.status}, ${iso(s.startedAtMs)}) RETURNING *`;
    return scan(r);
  }
  async finishScan(ownerId: string, id: string, r: { status: "done" | "failed"; commitSha?: string | null; summary?: ScanSummary; error?: string; findings?: ConfigFinding[] }) {
    await this.sql.begin(async (tx: any) => {
      await tx`UPDATE gitops_scans SET status = ${r.status}, commit_sha = COALESCE(${r.commitSha ?? null}, commit_sha), summary = ${tx.json(r.summary ?? {})},
               error = ${r.error ?? null}, finished_at = now() WHERE id = ${id} AND owner_id = ${ownerId}`;
      for (const f of r.findings ?? []) {
        await tx`INSERT INTO gitops_findings (scan_id, id, repository_id, owner_id, severity, category, path, data)
                 SELECT ${id}, ${f.id}, repository_id, owner_id, ${f.severity}, ${f.category}, ${f.path}, ${tx.json(f)} FROM gitops_scans WHERE id = ${id} AND owner_id = ${ownerId}
                 ON CONFLICT DO NOTHING`;
      }
    });
  }
  async getScan(ownerId: string, id: string) {
    const [r] = await this.sql`SELECT * FROM gitops_scans WHERE id = ${id} AND owner_id = ${ownerId}`;
    return r ? scan(r) : null;
  }
  async listScans(ownerId: string, repositoryId: string, limit: number) {
    return (await this.sql`SELECT * FROM gitops_scans WHERE owner_id = ${ownerId} AND repository_id = ${repositoryId} ORDER BY started_at DESC LIMIT ${limit}`).map(scan);
  }
  async findings(ownerId: string, scanId: string, f: { severity?: string; category?: string; path?: string } = {}) {
    const rows = await this.sql`
      SELECT data FROM gitops_findings WHERE scan_id = ${scanId} AND owner_id = ${ownerId}
        AND (${f.severity ?? null}::text IS NULL OR severity = ${f.severity ?? null})
        AND (${f.category ?? null}::text IS NULL OR category = ${f.category ?? null})
        AND (${f.path ?? null}::text IS NULL OR path LIKE ${(f.path ?? "") + "%"})`;
    const order: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
    return rows.map((r: any) => r.data as ConfigFinding).sort((a: ConfigFinding, b: ConfigFinding) => order[a.severity] - order[b.severity] || a.path.localeCompare(b.path) || a.line - b.line);
  }
  async getCommits(repositoryId: string, shas: string[]) {
    const m = new Map<string, CommitRecord>();
    if (!shas.length) return m;
    for (const r of await this.sql`SELECT * FROM gitops_commits WHERE repository_id = ${repositoryId} AND sha = ANY(${shas})`) {
      m.set(r.sha, { repositoryId, sha: r.sha, committedAtMs: t(r.committed_at)!, commit: r.data, fieldChanges: r.field_changes });
    }
    return m;
  }
  async putCommits(records: CommitRecord[]) {
    for (const r of records) {
      await this.sql`INSERT INTO gitops_commits (repository_id, sha, committed_at, data, field_changes)
        VALUES (${r.repositoryId}, ${r.sha}, ${iso(r.committedAtMs)}, ${this.j(r.commit)}, ${this.j(r.fieldChanges)})
        ON CONFLICT (repository_id, sha) DO UPDATE SET data = EXCLUDED.data, field_changes = EXCLUDED.field_changes`;
    }
  }
  async createAnalysis(a: AnalysisRecord) {
    await this.sql`INSERT INTO gitops_analyses (id, repository_id, owner_id, incident_id, status, result, error, created_by, created_at)
      VALUES (${a.id}, ${a.repositoryId}, ${a.ownerId}, ${a.incidentId}, ${a.status}, ${this.j(a.result)}, ${a.error}, ${a.createdBy}, ${iso(a.createdAtMs)})`;
    return a;
  }
  async getAnalysis(ownerId: string, id: string) {
    const [r] = await this.sql`SELECT * FROM gitops_analyses WHERE id = ${id} AND owner_id = ${ownerId}`;
    return r ? analysis(r) : null;
  }
  async listAnalyses(ownerId: string, limit: number) {
    return (await this.sql`SELECT * FROM gitops_analyses WHERE owner_id = ${ownerId} ORDER BY created_at DESC LIMIT ${limit}`).map(analysis);
  }
  async createRecommendation(r: RecommendationRecord) {
    await this.sql`INSERT INTO gitops_recommendations (id, analysis_id, repository_id, owner_id, incident_id, data, validation, decision, created_at)
      VALUES (${r.id}, ${r.analysisId}, ${r.repositoryId}, ${r.ownerId}, ${r.incidentId}, ${this.j(r.data)}, ${this.j(r.validation)}, ${r.decision}, ${iso(r.createdAtMs)})`;
    return r;
  }
  async getRecommendation(ownerId: string, id: string) {
    const [r] = await this.sql`SELECT * FROM gitops_recommendations WHERE id = ${id} AND owner_id = ${ownerId}`;
    return r ? rec(r) : null;
  }
  async listRecommendations(ownerId: string, limit: number) {
    return (await this.sql`SELECT * FROM gitops_recommendations WHERE owner_id = ${ownerId} ORDER BY created_at DESC LIMIT ${limit}`).map(rec);
  }
  async decideRecommendation(ownerId: string, id: string, d: { decision: RecommendationRecord["decision"]; by: string; reason: string; atMs: number }) {
    const [r] = await this.sql`UPDATE gitops_recommendations SET decision = ${d.decision}, decided_by = ${d.by}, decision_reason = ${d.reason}, decided_at = ${iso(d.atMs)}
      WHERE id = ${id} AND owner_id = ${ownerId} RETURNING *`;
    return r ? rec(r) : null;
  }
  async createRemediation(r: Omit<RemediationRecord, "version" | "updatedAtMs">) {
    const rows = await this.sql`
      INSERT INTO gitops_remediations (id, recommendation_id, repository_id, owner_id, incident_id, idempotency_key, state, data, created_by, created_at, updated_at)
      VALUES (${r.id}, ${r.recommendationId}, ${r.repositoryId}, ${r.ownerId}, ${r.incidentId}, ${r.idempotencyKey}, ${r.state}, ${this.j(r.data)}, ${r.createdBy}, ${iso(r.createdAtMs)}, ${iso(r.createdAtMs)})
      ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`;
    if (rows.length) return { record: rem(rows[0]), created: true };
    const [x] = await this.sql`SELECT * FROM gitops_remediations WHERE idempotency_key = ${r.idempotencyKey}`;
    return { record: rem(x), created: false };
  }
  async getRemediation(ownerId: string | null, id: string) {
    const [r] = ownerId === null ? await this.sql`SELECT * FROM gitops_remediations WHERE id = ${id}` : await this.sql`SELECT * FROM gitops_remediations WHERE id = ${id} AND owner_id = ${ownerId}`;
    return r ? rem(r) : null;
  }
  async listRemediations(ownerId: string, limit: number) {
    return (await this.sql`SELECT * FROM gitops_remediations WHERE owner_id = ${ownerId} ORDER BY created_at DESC LIMIT ${limit}`).map(rem);
  }
  async listAwaitingApproval(limit: number) {
    return (await this.sql`SELECT * FROM gitops_remediations WHERE state = 'pr_open' ORDER BY created_at LIMIT ${limit}`).map(rem);
  }
  async openRemediationsForRepository(repositoryId: string) {
    return (await this.sql`SELECT * FROM gitops_remediations WHERE repository_id = ${repositoryId} AND state = ANY(${OPEN})`).map(rem);
  }
  async updateRemediation(id: string, expectedVersion: number, state: GitOpsPrState, data: RemediationData, atMs: number) {
    const [r] = await this.sql`UPDATE gitops_remediations SET state = ${state}, data = ${this.j(data)}, version = version + 1, updated_at = ${iso(atMs)}
      WHERE id = ${id} AND version = ${expectedVersion} RETURNING *`;
    if (!r) throw new StaleRemediationError(id);
    return rem(r);
  }
  async addApproval(a: Omit<ApprovalRecord, "id">) {
    const [r] = await this.sql`INSERT INTO gitops_approvals (remediation_id, decision, actor_id, actor_role, approver_role, reason, args_digest, created_at)
      VALUES (${a.remediationId}, ${a.decision}, ${a.actorId}, ${a.actorRole}, ${a.approverRole}, ${a.reason}, ${a.argsDigest}, ${iso(a.atMs)}) RETURNING id`;
    return { ...a, id: Number(r.id) };
  }
  async approvals(remediationId: string) {
    return (await this.sql`SELECT * FROM gitops_approvals WHERE remediation_id = ${remediationId} ORDER BY id`).map((r: any) => ({
      id: Number(r.id),
      remediationId: r.remediation_id,
      decision: r.decision,
      actorId: r.actor_id,
      actorRole: r.actor_role,
      approverRole: r.approver_role,
      reason: r.reason,
      argsDigest: r.args_digest,
      atMs: t(r.created_at)!,
    }));
  }
  async addEvent(e: Omit<GitOpsEvent, "id">) {
    await this.sql`INSERT INTO gitops_events (owner_id, repository_id, remediation_id, type, actor, payload, created_at)
      VALUES (${e.ownerId}, ${e.repositoryId}, ${e.remediationId}, ${e.type}, ${e.actor}, ${this.j(e.payload)}, ${iso(e.atMs)})`;
  }
  async events(ownerId: string, f: { remediationId?: string; repositoryId?: string; limit: number }) {
    return (
      await this.sql`SELECT * FROM gitops_events WHERE owner_id = ${ownerId}
        AND (${f.remediationId ?? null}::text IS NULL OR remediation_id = ${f.remediationId ?? null})
        AND (${f.repositoryId ?? null}::text IS NULL OR repository_id = ${f.repositoryId ?? null})
        ORDER BY id DESC LIMIT ${f.limit}`
    ).map((r: any) => ({ id: Number(r.id), ownerId: r.owner_id, repositoryId: r.repository_id, remediationId: r.remediation_id, type: r.type, actor: r.actor, payload: r.payload, atMs: t(r.created_at)! }));
  }
}
