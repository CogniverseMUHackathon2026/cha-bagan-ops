// Pull-request records for the local Git provider (reports/gitops-design.md §2b). A bare repository has branches and
// commits but no pull requests, so the "forge" part lives here: number, branch, base, the real head SHA, state, CI
// results per head SHA, comments. The PR number is a per-repository sequence taken under an advisory lock, so two
// API instances never hand out the same number (R17). Postgres in production; the in-memory store is for tests.

import type { CheckResult } from "@ops/core";
import type { Sql } from "../db/client";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface LocalForgePullRequest {
  repoLocator: string;
  number: number;
  branch: string;
  base: string;
  baseSha: string;
  headSha: string;
  title: string;
  body: string;
  state: "open" | "merged" | "closed";
  mergeSha: string | null;
  mergedBy: string | null;
  mergedAtMs: number | null;
  closedBy: string | null;
  checks: CheckResult[];
  comments: { body: string; atMs: number }[];
  idempotencyKey: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export type NewLocalForgePullRequest = Pick<
  LocalForgePullRequest,
  "repoLocator" | "branch" | "base" | "baseSha" | "headSha" | "title" | "body" | "idempotencyKey"
>;

export type LocalForgePatch = Partial<Pick<LocalForgePullRequest, "state" | "headSha" | "mergeSha" | "mergedBy" | "mergedAtMs" | "closedBy">>;

export interface LocalForgeStore {
  /** Creates the PR for `branch`, or returns the one already recorded for it (created=false). */
  create(pr: NewLocalForgePullRequest): Promise<{ pr: LocalForgePullRequest; created: boolean }>;
  get(repoLocator: string, number: number): Promise<LocalForgePullRequest | null>;
  byBranch(repoLocator: string, branch: string): Promise<LocalForgePullRequest | null>;
  update(repoLocator: string, number: number, patch: LocalForgePatch): Promise<LocalForgePullRequest>;
  /** Replaces the check results recorded for `headSha` (results for other heads are kept). */
  recordChecks(repoLocator: string, number: number, headSha: string, checks: CheckResult[]): Promise<void>;
  addComment(repoLocator: string, number: number, body: string): Promise<void>;
  /** Every check result recorded for `headSha`, on any PR of the repository. */
  checksForHead(repoLocator: string, headSha: string): Promise<CheckResult[]>;
}

// ---------------------------------------------------------------- in memory (tests)

export class InMemoryLocalForgeStore implements LocalForgeStore {
  private rows = new Map<string, LocalForgePullRequest[]>();
  constructor(private readonly now: () => number = () => Date.now()) {}

  private list(loc: string) {
    let l = this.rows.get(loc);
    if (!l) this.rows.set(loc, (l = []));
    return l;
  }

  async create(pr: NewLocalForgePullRequest) {
    const l = this.list(pr.repoLocator);
    const existing = l.find((p) => p.branch === pr.branch);
    if (existing) return { pr: structuredClone(existing), created: false };
    const t = this.now();
    const row: LocalForgePullRequest = {
      ...pr,
      number: l.reduce((m, p) => Math.max(m, p.number), 0) + 1,
      state: "open",
      mergeSha: null,
      mergedBy: null,
      mergedAtMs: null,
      closedBy: null,
      checks: [],
      comments: [],
      createdAtMs: t,
      updatedAtMs: t,
    };
    l.push(row);
    return { pr: structuredClone(row), created: true };
  }

  async get(loc: string, n: number) {
    const r = this.list(loc).find((p) => p.number === n);
    return r ? structuredClone(r) : null;
  }

  async byBranch(loc: string, branch: string) {
    const r = this.list(loc).find((p) => p.branch === branch);
    return r ? structuredClone(r) : null;
  }

  async update(loc: string, n: number, patch: LocalForgePatch) {
    const r = this.list(loc).find((p) => p.number === n);
    if (!r) throw new Error(`local forge: PR #${n} not found in ${loc}`);
    Object.assign(r, patch, { updatedAtMs: this.now() });
    return structuredClone(r);
  }

  async recordChecks(loc: string, n: number, headSha: string, checks: CheckResult[]) {
    const r = this.list(loc).find((p) => p.number === n);
    if (!r) throw new Error(`local forge: PR #${n} not found in ${loc}`);
    r.checks = [...r.checks.filter((c) => c.headSha !== headSha), ...structuredClone(checks)];
    r.updatedAtMs = this.now();
  }

  async addComment(loc: string, n: number, body: string) {
    const r = this.list(loc).find((p) => p.number === n);
    if (!r) throw new Error(`local forge: PR #${n} not found in ${loc}`);
    r.comments.push({ body, atMs: this.now() });
  }

  async checksForHead(loc: string, headSha: string) {
    return structuredClone(this.list(loc).flatMap((p) => p.checks.filter((c) => c.headSha === headSha)));
  }
}

// ---------------------------------------------------------------- Postgres

const ms = (v: unknown) => (v ? new Date(v as string).getTime() : null);

function toPr(r: any): LocalForgePullRequest {
  return {
    repoLocator: r.repo_locator,
    number: Number(r.number),
    branch: r.branch,
    base: r.base,
    baseSha: r.base_sha,
    headSha: r.head_sha,
    title: r.title,
    body: r.body,
    state: r.state,
    mergeSha: r.merge_sha ?? null,
    mergedBy: r.merged_by ?? null,
    mergedAtMs: ms(r.merged_at),
    closedBy: r.closed_by ?? null,
    checks: (r.checks ?? []) as CheckResult[],
    comments: (r.comments ?? []) as { body: string; atMs: number }[],
    idempotencyKey: r.idempotency_key,
    createdAtMs: ms(r.created_at)!,
    updatedAtMs: ms(r.updated_at)!,
  };
}

export class PgLocalForgeStore implements LocalForgeStore {
  constructor(private readonly sql: Sql) {}

  async create(pr: NewLocalForgePullRequest) {
    return (await this.sql.begin(async (tx: any) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${"local-forge:" + pr.repoLocator}))`;
      const [existing] = await tx`SELECT * FROM local_forge_pull_requests WHERE repo_locator = ${pr.repoLocator} AND branch = ${pr.branch}`;
      if (existing) return { pr: toPr(existing), created: false };
      const [{ next }] = await tx`SELECT COALESCE(MAX(number), 0) + 1 AS next FROM local_forge_pull_requests WHERE repo_locator = ${pr.repoLocator}`;
      const [row] = await tx`
        INSERT INTO local_forge_pull_requests (repo_locator, number, branch, base, base_sha, head_sha, title, body, state, idempotency_key)
        VALUES (${pr.repoLocator}, ${Number(next)}, ${pr.branch}, ${pr.base}, ${pr.baseSha}, ${pr.headSha}, ${pr.title}, ${pr.body}, 'open', ${pr.idempotencyKey})
        RETURNING *`;
      return { pr: toPr(row), created: true };
    })) as { pr: LocalForgePullRequest; created: boolean };
  }

  async get(loc: string, n: number) {
    const [r] = await this.sql`SELECT * FROM local_forge_pull_requests WHERE repo_locator = ${loc} AND number = ${n}`;
    return r ? toPr(r) : null;
  }

  async byBranch(loc: string, branch: string) {
    const [r] = await this.sql`SELECT * FROM local_forge_pull_requests WHERE repo_locator = ${loc} AND branch = ${branch}`;
    return r ? toPr(r) : null;
  }

  async update(loc: string, n: number, p: LocalForgePatch) {
    const has = (k: keyof LocalForgePatch) => Object.prototype.hasOwnProperty.call(p, k);
    const [r] = await this.sql`
      UPDATE local_forge_pull_requests SET
        state      = ${has("state") ? p.state! : this.sql`state`},
        head_sha   = ${has("headSha") ? p.headSha! : this.sql`head_sha`},
        merge_sha  = ${has("mergeSha") ? p.mergeSha ?? null : this.sql`merge_sha`},
        merged_by  = ${has("mergedBy") ? p.mergedBy ?? null : this.sql`merged_by`},
        merged_at  = ${has("mergedAtMs") ? (p.mergedAtMs != null ? new Date(p.mergedAtMs) : null) : this.sql`merged_at`},
        closed_by  = ${has("closedBy") ? p.closedBy ?? null : this.sql`closed_by`},
        updated_at = now()
      WHERE repo_locator = ${loc} AND number = ${n}
      RETURNING *`;
    if (!r) throw new Error(`local forge: PR #${n} not found`);
    return toPr(r);
  }

  async recordChecks(loc: string, n: number, headSha: string, checks: CheckResult[]) {
    await this.sql`
      UPDATE local_forge_pull_requests SET
        checks = COALESCE((SELECT jsonb_agg(c) FROM jsonb_array_elements(checks) c WHERE c->>'headSha' <> ${headSha}), '[]'::jsonb)
                 || ${this.sql.json(checks as any)}::jsonb,
        updated_at = now()
      WHERE repo_locator = ${loc} AND number = ${n}`;
  }

  async addComment(loc: string, n: number, body: string) {
    await this.sql`
      UPDATE local_forge_pull_requests SET
        comments = comments || ${this.sql.json([{ body, atMs: Date.now() }] as any)}::jsonb, updated_at = now()
      WHERE repo_locator = ${loc} AND number = ${n}`;
  }

  async checksForHead(loc: string, headSha: string) {
    const rows = await this.sql`
      SELECT c FROM local_forge_pull_requests p, jsonb_array_elements(p.checks) c
      WHERE p.repo_locator = ${loc} AND c->>'headSha' = ${headSha}`;
    return rows.map((r: any) => r.c as CheckResult);
  }
}
