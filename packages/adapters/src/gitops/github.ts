// GitHost adapter for GitHub's REST API (fetch, no SDK), plus the OAuth web flow and webhook signature check.
//
// The token is passed in by the server after decryption; it never reaches the browser. Calls are bounded (timeout,
// page sizes, file size). A 401 means the token is invalid, expired or revoked; 403 is a permission (or rate-limit)
// refusal; 404 also covers "private and not visible to this token". Nothing is retried blindly.
//
// Least privilege: GitHub OAuth Apps have no read-only scope for private repositories ("repo" grants read and write),
// so the platform enforces read-only itself: a connection is "read" until its owner grants write, and only PR creation
// and merge check that grant. A GitHub App or a fine-grained PAT (Contents: read, Pull requests: write only when
// needed) gives true least privilege at the source; both are accepted (see README).

import { createHmac, timingSafeEqual } from "node:crypto";
import {
  GitAccessError,
  type BranchSummary,
  type CheckSummary,
  type CommitSummary,
  type FileBlob,
  type GitHost,
  type GitIdentityRef,
  type Paged,
  type PullRequestRef,
  type RepoSummary,
  type TreeEntry,
} from "@ops/core";
import { assertBranch, assertFullName } from "./localGit";

/* eslint-disable @typescript-eslint/no-explicit-any */

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");
const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : null);

export class GitHubHost implements GitHost {
  readonly kind = "github" as const;
  constructor(
    private readonly token: string,
    private readonly opts: { apiUrl?: string; fetch?: FetchLike; timeoutMs?: number } = {},
  ) {}

  private async call(method: string, path: string, body?: unknown, accept = "application/vnd.github+json"): Promise<{ json: any; res: Response }> {
    const f = this.opts.fetch ?? fetch;
    let res: Response;
    try {
      res = await f(`${this.opts.apiUrl ?? "https://api.github.com"}${path}`, {
        method,
        headers: {
          Accept: accept,
          Authorization: `Bearer ${this.token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "cha-bagan-ops",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
      });
    } catch (e) {
      throw new GitAccessError(502, "GITHUB_UNREACHABLE", `GitHub did not answer: ${(e as Error).message}`);
    }
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (res.ok) return { json, res };
    const msg = String(json?.message ?? res.statusText);
    if (res.status === 401) throw new GitAccessError(401, "TOKEN_INVALID", `GitHub rejected the credential (expired or revoked): ${msg}`);
    if (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0") throw new GitAccessError(429, "RATE_LIMITED", "GitHub rate limit reached; retry later");
    if (res.status === 403) throw new GitAccessError(403, "PERMISSION_DENIED", `GitHub refused: ${msg}`);
    if (res.status === 404) throw new GitAccessError(404, "NOT_FOUND", `Not found on GitHub (or not visible to this credential): ${path.split("?")[0]}`);
    if (res.status === 409) throw new GitAccessError(409, "CONFLICT", `GitHub reported a conflict: ${msg}`);
    if (res.status === 422) throw new GitAccessError(422, "UNPROCESSABLE", `GitHub refused the request: ${msg}`);
    throw new GitAccessError(502, "GITHUB_ERROR", `GitHub answered ${res.status}: ${msg}`);
  }

  private hasNext = (res: Response) => /rel="next"/.test(res.headers.get("link") ?? "");

  /** Who the token belongs to, and the scopes GitHub reports for it (classic OAuth tokens). */
  async whoAmI(): Promise<{ login: string; scopes: string[] }> {
    const { json, res } = await this.call("GET", "/user");
    return { login: String(json.login), scopes: (res.headers.get("x-oauth-scopes") ?? "").split(",").map((s) => s.trim()).filter(Boolean) };
  }

  private repo = (j: any): RepoSummary => ({ fullName: j.full_name, defaultBranch: j.default_branch, private: !!j.private, url: j.html_url, description: j.description ?? null });

  async listRepositories(page: number, perPage: number): Promise<Paged<RepoSummary>> {
    const { json, res } = await this.call("GET", `/user/repos?per_page=${perPage}&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`);
    return { items: (json as any[]).map(this.repo), hasMore: this.hasNext(res) };
  }

  async getRepository(fullName: string): Promise<RepoSummary> {
    assertFullName(fullName);
    return this.repo((await this.call("GET", `/repos/${enc(fullName)}`)).json);
  }

  async listBranches(fullName: string, page: number, perPage: number): Promise<Paged<BranchSummary>> {
    assertFullName(fullName);
    const { json, res } = await this.call("GET", `/repos/${enc(fullName)}/branches?per_page=${perPage}&page=${page}`);
    return { items: (json as any[]).map((b) => ({ name: b.name, sha: b.commit.sha, protected: !!b.protected })), hasMore: this.hasNext(res) };
  }

  async listDirectory(fullName: string, ref: string, dir: string, page: number, perPage: number): Promise<Paged<TreeEntry>> {
    assertFullName(fullName);
    const d = dir.replace(/^\/+|\/+$/g, "");
    const { json } = await this.call("GET", `/repos/${enc(fullName)}/contents/${enc(d)}?ref=${encodeURIComponent(ref)}`);
    if (!Array.isArray(json)) throw new GitAccessError(422, "NOT_A_DIRECTORY", `${d} is a file`);
    const all: TreeEntry[] = json
      .map((e: any) => ({ path: e.path, name: e.name, type: e.type === "dir" ? ("dir" as const) : ("file" as const), size: e.type === "dir" ? null : e.size }))
      .sort((a: TreeEntry, b: TreeEntry) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
    return { items: all.slice((page - 1) * perPage, page * perPage), hasMore: all.length > page * perPage };
  }

  async listFiles(fullName: string, ref: string, opts: { prefix?: string; maxFiles: number }) {
    assertFullName(fullName);
    const { json } = await this.call("GET", `/repos/${enc(fullName)}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
    const prefix = (opts.prefix ?? "").replace(/^\/+|\/+$/g, "");
    const blobs = (json.tree as any[]).filter((e) => e.type === "blob" && (!prefix || e.path.startsWith(`${prefix}/`)));
    return { files: blobs.slice(0, opts.maxFiles).map((e) => ({ path: e.path as string, size: Number(e.size ?? 0) })), truncated: !!json.truncated || blobs.length > opts.maxFiles };
  }

  async readFile(fullName: string, ref: string, path: string, maxBytes: number): Promise<FileBlob | null> {
    assertFullName(fullName);
    let json: any;
    try {
      ({ json } = await this.call("GET", `/repos/${enc(fullName)}/contents/${enc(path)}?ref=${encodeURIComponent(ref)}`));
    } catch (e) {
      if (e instanceof GitAccessError && e.status === 404) return null;
      throw e;
    }
    if (Array.isArray(json) || json.type !== "file") return null;
    if (json.size > maxBytes || !json.content) return { path, ref, sha: json.sha, size: json.size, text: null, truncated: json.size > maxBytes };
    const buf = Buffer.from(String(json.content).replace(/\n/g, ""), "base64");
    return { path, ref, sha: json.sha, size: json.size, text: buf.includes(0) ? null : buf.toString("utf8"), truncated: false };
  }

  private commit = (j: any): CommitSummary => ({
    sha: j.sha,
    parents: (j.parents ?? []).map((p: any) => p.sha),
    author: { name: j.commit.author?.name ?? "", email: j.commit.author?.email ?? "" },
    committer: { name: j.commit.committer?.name ?? "", email: j.commit.committer?.email ?? "" },
    authoredAtMs: ms(j.commit.author?.date) ?? 0,
    committedAtMs: ms(j.commit.committer?.date) ?? 0,
    message: j.commit.message ?? "",
    url: j.html_url,
    files: Array.isArray(j.files)
      ? j.files.map((f: any) => ({ path: f.filename, previousPath: f.previous_filename, status: f.status === "removed" ? "removed" : f.status === "added" ? "added" : f.status === "renamed" ? "renamed" : "modified" }))
      : undefined,
  });

  async listCommits(fullName: string, ref: string, o: { path?: string; sinceMs?: number; untilMs?: number; page: number; perPage: number }): Promise<Paged<CommitSummary>> {
    assertFullName(fullName);
    const q = new URLSearchParams({ sha: ref, per_page: String(o.perPage), page: String(o.page) });
    if (o.path) q.set("path", o.path);
    if (o.sinceMs) q.set("since", new Date(o.sinceMs).toISOString());
    if (o.untilMs) q.set("until", new Date(o.untilMs).toISOString());
    const { json, res } = await this.call("GET", `/repos/${enc(fullName)}/commits?${q}`);
    return { items: (json as any[]).map(this.commit), hasMore: this.hasNext(res) };
  }

  async getCommit(fullName: string, sha: string): Promise<CommitSummary> {
    assertFullName(fullName);
    return this.commit((await this.call("GET", `/repos/${enc(fullName)}/commits/${encodeURIComponent(sha)}`)).json);
  }

  private pr = (j: any): PullRequestRef => ({
    number: j.number,
    url: j.html_url,
    state: j.merged_at ? "merged" : j.state === "open" ? "open" : "closed",
    title: j.title,
    headBranch: j.head?.ref ?? "",
    baseBranch: j.base?.ref ?? "",
    headSha: j.head?.sha ?? "",
    mergedBy: j.merged_by?.login ?? null,
    mergedAtMs: ms(j.merged_at),
    mergeSha: j.merge_commit_sha && j.merged_at ? j.merge_commit_sha : null,
  });

  async pullRequestForCommit(fullName: string, sha: string): Promise<PullRequestRef | null> {
    assertFullName(fullName);
    const { json } = await this.call("GET", `/repos/${enc(fullName)}/commits/${encodeURIComponent(sha)}/pulls`);
    const merged = (json as any[]).find((p) => p.merged_at);
    if (!merged) return null;
    // merged_by is only on the single-PR endpoint
    return this.getPullRequest(fullName, merged.number);
  }

  async createBranch(fullName: string, branch: string, fromSha: string): Promise<void> {
    assertFullName(fullName);
    await this.call("POST", `/repos/${enc(fullName)}/git/refs`, { ref: `refs/heads/${assertBranch(branch)}`, sha: fromSha });
  }

  async commitFile(fullName: string, branch: string, path: string, content: string, message: string, expectedBlobSha: string | null, author?: GitIdentityRef): Promise<{ commitSha: string }> {
    assertFullName(fullName);
    try {
      const { json } = await this.call("PUT", `/repos/${enc(fullName)}/contents/${enc(path)}`, {
        message,
        content: Buffer.from(content, "utf8").toString("base64"),
        branch: assertBranch(branch),
        ...(expectedBlobSha ? { sha: expectedBlobSha } : {}),
        ...(author ? { author } : {}),
      });
      return { commitSha: json.commit.sha };
    } catch (e) {
      if (e instanceof GitAccessError && (e.status === 409 || e.status === 422) && /sha/i.test(e.message)) {
        throw new GitAccessError(409, "FILE_CHANGED", `${path} changed on ${branch} since it was read; re-run the analysis`);
      }
      throw e;
    }
  }

  async openPullRequest(fullName: string, pr: { head: string; base: string; title: string; body: string }): Promise<PullRequestRef> {
    assertFullName(fullName);
    return this.pr((await this.call("POST", `/repos/${enc(fullName)}/pulls`, { head: assertBranch(pr.head), base: assertBranch(pr.base), title: pr.title, body: pr.body, maintainer_can_modify: false })).json);
  }

  async getPullRequest(fullName: string, number: number): Promise<PullRequestRef> {
    assertFullName(fullName);
    return this.pr((await this.call("GET", `/repos/${enc(fullName)}/pulls/${number}`)).json);
  }

  async closePullRequest(fullName: string, number: number, comment?: string): Promise<void> {
    if (comment) await this.commentPullRequest(fullName, number, comment);
    await this.call("PATCH", `/repos/${enc(fullName)}/pulls/${number}`, { state: "closed" });
  }

  async commentPullRequest(fullName: string, number: number, body: string): Promise<void> {
    assertFullName(fullName);
    await this.call("POST", `/repos/${enc(fullName)}/issues/${number}/comments`, { body });
  }

  async mergePullRequest(fullName: string, number: number, expectedHeadSha: string, message: string): Promise<{ mergeSha: string }> {
    assertFullName(fullName);
    try {
      const [title, ...rest] = message.split("\n");
      const { json } = await this.call("PUT", `/repos/${enc(fullName)}/pulls/${number}/merge`, { sha: expectedHeadSha, merge_method: "merge", commit_title: title, commit_message: rest.join("\n").trim() });
      return { mergeSha: json.sha };
    } catch (e) {
      if (e instanceof GitAccessError && e.status === 409) throw new GitAccessError(409, "HEAD_MOVED", "The pull request head moved since approval; approve again");
      if (e instanceof GitAccessError && e.status === 405 as number) throw new GitAccessError(409, "NOT_MERGEABLE", e.message);
      throw e;
    }
  }

  async checks(fullName: string, sha: string): Promise<CheckSummary> {
    assertFullName(fullName);
    const [runs, status] = await Promise.all([
      this.call("GET", `/repos/${enc(fullName)}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`).then((r) => r.json),
      this.call("GET", `/repos/${enc(fullName)}/commits/${encodeURIComponent(sha)}/status`).then((r) => r.json),
    ]);
    const checks: CheckSummary["checks"] = [
      ...((runs?.check_runs ?? []) as any[]).map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion, url: c.html_url })),
      ...((status?.statuses ?? []) as any[]).map((s) => ({ name: s.context, status: s.state === "pending" ? "in_progress" : "completed", conclusion: s.state === "pending" ? null : s.state, url: s.target_url })),
    ];
    if (checks.length === 0) return { state: "none", checks };
    if (checks.some((c) => c.conclusion && !["success", "neutral", "skipped"].includes(c.conclusion))) return { state: "failure", checks };
    if (checks.some((c) => c.status !== "completed")) return { state: "pending", checks };
    return { state: "success", checks };
  }
}

// ---------------- OAuth web flow ----------------

export interface GitHubOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

/** Read access to the user's repositories. GitHub's "repo" is the only OAuth scope that reads private repositories. */
export const GITHUB_READ_SCOPES = ["repo", "read:user"];

export function githubAuthorizeUrl(cfg: GitHubOAuthConfig, state: string, scopes = GITHUB_READ_SCOPES): string {
  const q = new URLSearchParams({ client_id: cfg.clientId, redirect_uri: cfg.redirectUri, scope: scopes.join(" "), state, allow_signup: "false" });
  return `https://github.com/login/oauth/authorize?${q}`;
}

export async function exchangeGitHubCode(cfg: GitHubOAuthConfig, code: string, f: FetchLike = fetch): Promise<{ accessToken: string; scopes: string[]; expiresAtMs: number | null; refreshToken: string | null }> {
  const res = await f("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "cha-bagan-ops" },
    body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code, redirect_uri: cfg.redirectUri }),
    signal: AbortSignal.timeout(15_000),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new GitAccessError(401, "OAUTH_EXCHANGE_FAILED", `GitHub did not issue a token: ${j.error_description ?? j.error ?? res.status}`);
  return {
    accessToken: String(j.access_token),
    scopes: String(j.scope ?? "").split(/[ ,]/).filter(Boolean),
    expiresAtMs: j.expires_in ? Date.now() + Number(j.expires_in) * 1000 : null,
    refreshToken: j.refresh_token ?? null,
  };
}

/** Revokes the OAuth grant (disconnect). Best effort: a failure is reported, the local token is deleted anyway. */
export async function revokeGitHubGrant(cfg: Pick<GitHubOAuthConfig, "clientId" | "clientSecret">, token: string, f: FetchLike = fetch): Promise<boolean> {
  const res = await f(`https://api.github.com/applications/${encodeURIComponent(cfg.clientId)}/grant`, {
    method: "DELETE",
    headers: { Accept: "application/vnd.github+json", Authorization: `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64")}`, "Content-Type": "application/json", "User-Agent": "cha-bagan-ops" },
    body: JSON.stringify({ access_token: token }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  return !!res && (res.status === 204 || res.status === 404);
}

/** X-Hub-Signature-256 check over the raw request body (constant time). */
export function verifyGitHubSignature(secret: string, rawBody: string | Buffer, header: string | null): boolean {
  if (!secret || !header || !header.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`);
  const got = Buffer.from(header);
  return expected.length === got.length && timingSafeEqual(expected, got);
}
