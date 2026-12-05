// GitHubProvider (reports/gitops-design.md §2c): the GitProvider port over the GitHub REST API, with an injected
// fetch (no CLI, no webhooks; state is polled). Enabled only when GITOPS_GITHUB_ENABLED=1 and an enabled connection
// names the repository (see factory.ts). It acts on exactly one repository (`owner/name` from the connection) with the
// permissions listed in githubAuth.ts. Every call goes through a circuit breaker and a retry budget; tokens are only
// ever placed in the Authorization header and never appear in errors or logs.
//
// Commits are made with the git data API (blobs → tree → commit → ref) so a multi-file change is one atomic commit.
// Merge uses `sha: expectedHeadSha`, so GitHub itself refuses (409) when the head moved after the human approved.

import type {
  CheckResult,
  CommitInfo,
  ConnectionValidation,
  GitFile,
  GitProvider,
  MergeResult,
  OpenPullRequestInput,
  PullRequestRef,
  PullRequestState,
  RepoRef,
} from "@ops/core";
import { Breaker, RetryBudget } from "../resilience";
import { assertBranchName, assertOpsBranch, assertRef, assertRelPath, assertSha } from "./gitCli";
import { GitProviderError } from "./errors";
import { redactSecrets, type GitHubTokenSource } from "./githubAuth";

export interface GitHubProviderOptions {
  repo: RepoRef;
  tokens: GitHubTokenSource;
  fetch: typeof fetch;
  apiBase?: string;
  clock?: () => number;
  breaker?: Breaker;
  retryBudget?: RetryBudget;
  timeoutMs?: number;
}

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

interface ApiResult {
  status: number;
  body: Json;
  headers: Headers;
}

const encPath = (p: string) => p.split("/").map(encodeURIComponent).join("/");
const trailerValue = (v: string) => v.replace(/[\r\n]+/g, " ").trim().slice(0, 300);
const keyMarker = (key: string) => `<!-- ops-idempotency-key: ${key} -->`;

export class GitHubProvider implements GitProvider {
  readonly kind = "github" as const;
  readonly repo: RepoRef;
  private readonly owner: string;
  private readonly name: string;
  private readonly base: string;
  private readonly now: () => number;
  readonly breaker: Breaker;
  private readonly budget: RetryBudget;
  private readonly timeoutMs: number;

  constructor(private readonly o: GitHubProviderOptions) {
    if (o.repo.provider !== "github") throw new GitProviderError("invalid", "GitHubProvider needs a github repo ref");
    const m = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/.exec(o.repo.locator);
    if (!m || m[2] === "." || m[2] === "..") throw new GitProviderError("invalid", 'github locator must be "owner/name"');
    this.repo = o.repo;
    this.owner = m[1];
    this.name = m[2];
    this.base = (o.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
    this.now = o.clock ?? (() => Date.now());
    const clock = { now: this.now };
    this.breaker = o.breaker ?? new Breaker(`github:${o.repo.locator}`, clock, 5, 30_000);
    this.budget = o.retryBudget ?? new RetryBudget(clock);
    this.timeoutMs = o.timeoutMs ?? 15_000;
  }

  private get r() {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.name)}`;
  }

  // ---------------------------------------------------------------- HTTP

  /** One REST call. `ok` lists non-2xx statuses the caller handles itself (returned, not thrown). */
  private async api(method: string, path: string, body?: unknown, ok: number[] = []): Promise<ApiResult> {
    const idempotent = method === "GET" || method === "PUT" || method === "DELETE" || method === "PATCH";
    this.budget.recordAttempt();
    for (let attempt = 0; ; attempt++) {
      if (!this.breaker.allow())
        throw new GitProviderError("unavailable", `GitHub API circuit open (retry in ${Math.ceil(this.breaker.retryInMs() / 1000)} s)`, true);
      let res: Response;
      try {
        const { token } = await this.o.tokens.token();
        res = await this.o.fetch(`${this.base}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "cha-bagan-ops-gitops",
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (e) {
        if (e instanceof GitProviderError) {
          this.breaker.release();
          throw e;
        }
        this.breaker.failure("network");
        if (idempotent && attempt === 0 && this.budget.tryRetry()) continue;
        throw new GitProviderError("unavailable", `GitHub API unreachable: ${redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 200)}`, true);
      }
      const text = await res.text();
      let parsed: Json = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = { message: text.slice(0, 200) };
      }
      if (res.status >= 500) {
        this.breaker.failure(`HTTP ${res.status}`);
        if (idempotent && attempt === 0 && this.budget.tryRetry()) continue;
        throw new GitProviderError("unavailable", `GitHub API ${method} ${path} failed with ${res.status}`, true, res.status);
      }
      this.breaker.success();
      if ((res.status >= 200 && res.status < 300) || ok.includes(res.status)) return { status: res.status, body: parsed, headers: res.headers };
      const msg = redactSecrets(String(parsed?.message ?? "")).slice(0, 300);
      const limited = res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0");
      if (limited) throw new GitProviderError("rate_limited", `GitHub rate limit reached: ${msg}`, true, res.status);
      if (res.status === 401) throw new GitProviderError("auth", `GitHub rejected the credential: ${msg}`, false, 401);
      if (res.status === 403) throw new GitProviderError("forbidden", `GitHub refused ${method} ${path}: ${msg}`, false, 403);
      if (res.status === 404) throw new GitProviderError("not_found", `GitHub: ${method} ${path} not found`, false, 404);
      if (res.status === 409) throw new GitProviderError("conflict", `GitHub conflict: ${msg}`, false, 409);
      throw new GitProviderError("invalid", `GitHub ${method} ${path} failed (${res.status}): ${msg}`, false, res.status);
    }
  }

  // ---------------------------------------------------------------- reads

  async validate(o: { branch: string; managedPaths: string[]; probeWrite?: boolean }): Promise<ConnectionValidation> {
    const checks: ConnectionValidation["checks"] = [];
    const add = (id: ConnectionValidation["checks"][number]["id"], ok: boolean, detail: string, severity: "error" | "warning" | "info" = "error") =>
      checks.push({ id, ok, severity, detail });
    const extra: Partial<ConnectionValidation> = {};
    const done = (): ConnectionValidation => ({ ok: checks.every((c) => c.ok || c.severity !== "error"), checkedAtMs: this.now(), checks, ...extra });
    const fail = (e: unknown) => (e instanceof Error ? e.message : String(e));

    add("git_cli", true, "not used: GitHub is reached through its REST API only", "info");
    add("path_allowlist", true, `acts only on ${this.owner}/${this.name}`, "info");
    let repoBody: Json;
    try {
      const res = await this.api("GET", this.r);
      repoBody = res.body;
      add("reachable", true, `api reachable; ${repoBody.private ? "private" : "public"} repository`);
      add("auth", true, `authenticated (${this.o.tokens.kind})`);
      const scopes = res.headers.get("x-oauth-scopes");
      if (scopes !== null && scopes !== "")
        add("least_privilege", false, `classic token with scopes [${scopes}]; use a fine-grained token or the GitHub App limited to this repository`, "warning");
      extra.defaultBranch = repoBody.default_branch;
      if (repoBody.permissions) extra.permissions = Object.fromEntries(Object.entries(repoBody.permissions).map(([k, v]) => [k, String(v)]));
      const sameRepo = String(repoBody.full_name ?? "").toLowerCase() === `${this.owner}/${this.name}`.toLowerCase();
      add("repo_scope", sameRepo, sameRepo ? `repository ${repoBody.full_name}` : `token resolved a different repository (${repoBody.full_name})`);
    } catch (e) {
      const code = e instanceof GitProviderError ? e.code : "unavailable";
      add(code === "auth" ? "auth" : "reachable", false, fail(e));
      return done();
    }

    try {
      if (this.o.tokens.kind === "github_app") {
        const r = await this.api("GET", "/installation/repositories?per_page=1");
        extra.accessibleRepositories = Number(r.body?.total_count ?? 0);
      } else {
        const r = await this.api("GET", "/user/repos?per_page=2", undefined, [403]);
        if (r.status === 200 && Array.isArray(r.body)) extra.accessibleRepositories = r.body.length;
      }
      if ((extra.accessibleRepositories ?? 1) > 1)
        add("least_privilege", false, "the credential can reach more than one repository; restrict it to this repository", "warning");
    } catch {
      /* counting is advisory */
    }
    if (!checks.some((c) => c.id === "least_privilege")) add("least_privilege", true, "credential limited to this repository", "info");

    let head: string | null = null;
    try {
      head = await this.headOf(o.branch);
      extra.headSha = head;
      add("branch_exists", true, `${o.branch} at ${head.slice(0, 12)}`);
    } catch (e) {
      add("branch_exists", false, fail(e));
      return done();
    }
    const missing: string[] = [];
    let readOk = true;
    for (const p of o.managedPaths) {
      try {
        await this.api("GET", `${this.r}/contents/${encPath(assertRelPath(p.replace(/\/+$/, "")))}?ref=${head}`);
      } catch (e) {
        if (e instanceof GitProviderError && e.code === "forbidden") readOk = false;
        missing.push(p);
      }
    }
    add("read_contents", readOk, readOk ? "contents readable" : "Contents: read permission missing");
    add("managed_paths_exist", missing.length === 0, missing.length ? `missing at ${o.branch}: ${missing.join(", ")}` : `${o.managedPaths.length} managed path(s) present`);
    try {
      await this.api("GET", `${this.r}/pulls?state=open&per_page=1`);
      add("pull_requests", true, "pull requests readable");
    } catch (e) {
      add("pull_requests", false, `Pull requests permission missing: ${fail(e)}`);
    }
    try {
      await this.api("GET", `${this.r}/commits/${head}/check-runs?per_page=1`);
      add("checks_read", true, "check runs readable");
    } catch (e) {
      add("checks_read", false, `Checks: read permission missing: ${fail(e)}`);
    }
    try {
      await this.api("GET", `${this.r}/commits/${head}/status`);
      add("statuses_read", true, "commit statuses readable");
    } catch (e) {
      add("statuses_read", false, `Commit statuses: read permission missing: ${fail(e)}`, "warning");
    }
    if (o.probeWrite) {
      const probe = `ops/permission-probe-${Math.random().toString(36).slice(2, 10)}`;
      try {
        await this.api("POST", `${this.r}/git/refs`, { ref: `refs/heads/${probe}`, sha: head });
        await this.api("DELETE", `${this.r}/git/refs/heads/${encPath(probe)}`, undefined, [404, 422]);
        add("write_contents", true, "created and deleted a probe branch under ops/");
      } catch (e) {
        add("write_contents", false, `Contents: write permission missing: ${fail(e)}`);
      }
    } else add("write_contents", true, "not probed (send probe_write: true to test)", "info");
    return done();
  }

  async headOf(branch: string): Promise<string> {
    assertBranchName(branch);
    const r = await this.api("GET", `${this.r}/branches/${encPath(branch)}`);
    return String(r.body.commit.sha);
  }

  async readFile(ref: string, path: string): Promise<GitFile | null> {
    assertRef(ref);
    const p = assertRelPath(path);
    const r = await this.api("GET", `${this.r}/contents/${encPath(p)}?ref=${encodeURIComponent(ref)}`, undefined, [404]);
    if (r.status === 404 || Array.isArray(r.body) || r.body?.type !== "file") return null;
    let b64: string = r.body.content ?? "";
    if (r.body.encoding !== "base64" || !b64) {
      const blob = await this.api("GET", `${this.r}/git/blobs/${assertSha(r.body.sha)}`);
      b64 = blob.body.content ?? "";
    }
    return { path: p, content: Buffer.from(b64.replace(/\s+/g, ""), "base64").toString("utf8"), blobSha: String(r.body.sha) };
  }

  async log(ref: string, o: { path?: string; sinceSha?: string; limit?: number } = {}): Promise<CommitInfo[]> {
    assertRef(ref);
    const limit = Math.min(Math.max(o.limit ?? 50, 1), 100);
    const q = new URLSearchParams({ sha: ref, per_page: String(limit) });
    if (o.path) q.set("path", assertRelPath(o.path));
    const r = await this.api("GET", `${this.r}/commits?${q}`);
    const out: CommitInfo[] = [];
    for (const c of r.body as Json[]) {
      if (o.sinceSha && c.sha === o.sinceSha) break;
      out.push({
        sha: c.sha,
        parents: (c.parents ?? []).map((p: Json) => p.sha),
        author: c.commit?.author?.name ?? "",
        authorEmail: c.commit?.author?.email ?? "",
        committer: c.commit?.committer?.name ?? "",
        committedAtMs: Date.parse(c.commit?.committer?.date ?? c.commit?.author?.date ?? "") || 0,
        message: String(c.commit?.message ?? "").trim(),
      });
    }
    return out;
  }

  async isAncestor(ancestorSha: string, descendantSha: string): Promise<boolean> {
    assertSha(ancestorSha);
    assertSha(descendantSha);
    const r = await this.api("GET", `${this.r}/compare/${ancestorSha}...${descendantSha}`, undefined, [404]);
    return r.status === 200 && (r.body.status === "ahead" || r.body.status === "identical");
  }

  /** Not available over the REST API: the caller falls back to core analyseRevert over real history (history.ts). */
  async revertDryRun(_commit?: string, _onto?: string): Promise<null> {
    return null;
  }

  // ---------------------------------------------------------------- pull requests

  private toRef(pr: Json, baseSha?: string): PullRequestRef {
    return { number: pr.number, url: pr.html_url, branch: pr.head.ref, headSha: pr.head.sha, baseSha: baseSha ?? pr.base.sha };
  }

  private async prForBranch(branch: string): Promise<Json | null> {
    const q = new URLSearchParams({ head: `${this.owner}:${branch}`, state: "all", per_page: "10", sort: "created", direction: "desc" });
    const r = await this.api("GET", `${this.r}/pulls?${q}`);
    return (r.body as Json[]).find((p) => p.head?.ref === branch) ?? null;
  }

  private async branchHead(branch: string): Promise<string | null> {
    const r = await this.api("GET", `${this.r}/git/ref/heads/${encPath(branch)}`, undefined, [404]);
    return r.status === 404 ? null : String(r.body.object.sha);
  }

  async openPullRequest(i: OpenPullRequestInput): Promise<PullRequestRef> {
    assertOpsBranch(i.branch);
    assertBranchName(i.base);
    assertSha(i.baseSha, "baseSha");
    if (!i.files.length) throw new GitProviderError("invalid", "a pull request needs at least one file");
    const files = i.files.map((f) => ({ ...f, path: assertRelPath(f.path) }));
    const key = trailerValue(i.idempotencyKey);
    if (!key) throw new GitProviderError("invalid", "idempotencyKey required");
    const body = `${i.body}\n\n${keyMarker(key)}`;

    const existing = await this.prForBranch(i.branch);
    if (existing) {
      if (!String(existing.body ?? "").includes(keyMarker(key))) throw new GitProviderError("branch_in_use", `branch ${i.branch} belongs to PR #${existing.number} of another remediation`);
      return this.toRef(existing, i.baseSha);
    }

    let head = await this.branchHead(i.branch);
    if (head) await this.assertOurCommit(head, key, i.branch);
    else {
      for (const f of files) {
        const cur = await this.readFile(i.baseSha, f.path);
        const expected = f.expectedBlobSha && !/^0+$/.test(f.expectedBlobSha) ? f.expectedBlobSha : null;
        if ((cur?.blobSha ?? null) !== expected)
          throw new GitProviderError("precondition_failed", `${f.path} changed since the plan (expected blob ${expected?.slice(0, 12) ?? "absent"}, found ${cur?.blobSha.slice(0, 12) ?? "absent"})`);
      }
      const baseCommit = await this.api("GET", `${this.r}/git/commits/${i.baseSha}`);
      const tree: Json[] = [];
      for (const f of files) {
        const blob = await this.api("POST", `${this.r}/git/blobs`, { content: Buffer.from(f.content, "utf8").toString("base64"), encoding: "base64" });
        tree.push({ path: f.path, mode: "100644", type: "blob", sha: blob.body.sha });
      }
      const newTree = await this.api("POST", `${this.r}/git/trees`, { base_tree: baseCommit.body.tree.sha, tree });
      if (newTree.body.sha === baseCommit.body.tree.sha) throw new GitProviderError("no_change", "the change is already in the base revision");
      const message = /^Ops-Idempotency-Key:/im.test(i.commitMessage) ? i.commitMessage : `${i.commitMessage.replace(/\s+$/, "")}\n\nOps-Idempotency-Key: ${key}\n`;
      const commit = await this.api("POST", `${this.r}/git/commits`, {
        message,
        tree: newTree.body.sha,
        parents: [i.baseSha],
        author: { name: trailerValue(i.author.name), email: trailerValue(i.author.email) },
      });
      head = String(commit.body.sha);
      const ref = await this.api("POST", `${this.r}/git/refs`, { ref: `refs/heads/${i.branch}`, sha: head }, [422]);
      if (ref.status === 422) {
        // Lost a race with a concurrent open: adopt the branch if it carries our key.
        head = await this.branchHead(i.branch);
        if (!head) throw new GitProviderError("unavailable", `branch ${i.branch} could not be created`, true);
        await this.assertOurCommit(head, key, i.branch);
      }
    }

    const pr = await this.api(
      "POST",
      `${this.r}/pulls`,
      { title: i.title.slice(0, 250), head: i.branch, base: i.base, body, maintainer_can_modify: false, draft: false },
      [422],
    );
    if (pr.status === 422) {
      const again = await this.prForBranch(i.branch);
      if (!again) throw new GitProviderError("invalid", `pull request could not be created: ${redactSecrets(String(pr.body?.message ?? "")).slice(0, 200)}`);
      if (!String(again.body ?? "").includes(keyMarker(key))) throw new GitProviderError("branch_in_use", `branch ${i.branch} belongs to PR #${again.number}`);
      return this.toRef(again, i.baseSha);
    }
    return this.toRef(pr.body, i.baseSha);
  }

  private async assertOurCommit(sha: string, key: string, branch: string) {
    const c = await this.api("GET", `${this.r}/git/commits/${sha}`);
    const m = /^Ops-Idempotency-Key:\s*(.+)$/im.exec(String(c.body.message ?? ""));
    if (!m || m[1].trim() !== key) throw new GitProviderError("branch_in_use", `branch ${branch} already exists with other content`);
  }

  async findPullRequest(branch: string): Promise<PullRequestRef | null> {
    assertBranchName(branch);
    const pr = await this.prForBranch(branch);
    return pr ? this.toRef(pr) : null;
  }

  async getPullRequest(n: number): Promise<PullRequestState> {
    const r = await this.api("GET", `${this.r}/pulls/${Number(n)}`);
    const pr = r.body;
    const merged = !!pr.merged || !!pr.merged_at;
    let closedBy: string | null = null;
    if (pr.state === "closed" && !merged) {
      try {
        const issue = await this.api("GET", `${this.r}/issues/${Number(n)}`);
        closedBy = issue.body?.closed_by?.login ?? null;
      } catch {
        /* advisory */
      }
    }
    const by = pr.merged_by;
    return {
      number: pr.number,
      url: pr.html_url,
      state: merged ? "merged" : pr.state === "closed" ? "closed" : "open",
      headSha: pr.head.sha,
      mergeable: typeof pr.mergeable === "boolean" ? pr.mergeable : null,
      mergeSha: merged ? pr.merge_commit_sha ?? null : null,
      mergedAtMs: pr.merged_at ? Date.parse(pr.merged_at) : null,
      mergedBy: by?.login ?? null,
      mergedByKind: !merged || !by ? null : by.type === "Bot" || /\[bot\]$/.test(String(by.login)) ? "bot" : "human",
      closedBy,
    };
  }

  /** GitHub runs its own CI (Actions or any app) on push; nothing to trigger. */
  async requestChecks(_pr?: PullRequestRef): Promise<void> {}

  async listChecks(headSha: string): Promise<CheckResult[]> {
    assertSha(headSha, "headSha");
    const out: CheckResult[] = [];
    const runs = await this.api("GET", `${this.r}/commits/${headSha}/check-runs?per_page=100&filter=latest`);
    for (const c of (runs.body?.check_runs ?? []) as Json[]) {
      out.push({
        name: String(c.name),
        status: c.status === "completed" ? "completed" : c.status === "in_progress" ? "in_progress" : "queued",
        conclusion: c.status === "completed" ? (c.conclusion ?? null) : null,
        source: "check_run",
        summary: c.output?.title ?? undefined,
        detailsUrl: c.html_url ?? c.details_url ?? undefined,
        headSha,
      });
    }
    const st = await this.api("GET", `${this.r}/commits/${headSha}/status`, undefined, [404]);
    if (st.status === 200) {
      for (const s of (st.body?.statuses ?? []) as Json[]) {
        if (out.some((c) => c.name === s.context)) continue; // latest first; a check run of the same name wins
        const pending = s.state === "pending";
        out.push({
          name: String(s.context),
          status: pending ? "in_progress" : "completed",
          conclusion: pending ? null : s.state === "success" ? "success" : "failure",
          source: "status",
          summary: s.description ?? undefined,
          detailsUrl: s.target_url ?? undefined,
          headSha,
        });
      }
    }
    return out;
  }

  async merge(n: number, o: { expectedHeadSha: string; method: "merge" | "squash"; commitTitle: string; commitMessage: string }): Promise<MergeResult> {
    assertSha(o.expectedHeadSha, "expectedHeadSha");
    const cur = await this.getPullRequest(n);
    if (cur.state === "merged")
      return cur.headSha === o.expectedHeadSha
        ? { merged: true, mergeSha: cur.mergeSha, reason: "already_merged", detail: `PR #${n} already merged` }
        : { merged: false, mergeSha: cur.mergeSha, reason: "head_changed", detail: `PR #${n} was merged at another head` };
    if (cur.state === "closed") return { merged: false, mergeSha: null, reason: "not_mergeable", detail: `PR #${n} is closed` };
    if (cur.headSha !== o.expectedHeadSha)
      return { merged: false, mergeSha: null, reason: "head_changed", detail: `head is ${cur.headSha.slice(0, 12)}, approved ${o.expectedHeadSha.slice(0, 12)}` };
    const r = await this.api(
      "PUT",
      `${this.r}/pulls/${Number(n)}/merge`,
      { sha: o.expectedHeadSha, merge_method: o.method, commit_title: o.commitTitle.replace(/[\r\n]+/g, " ").slice(0, 250), commit_message: o.commitMessage },
      [405, 409, 422],
    );
    const msg = redactSecrets(String(r.body?.message ?? "")).slice(0, 300);
    if (r.status === 200 && r.body?.merged) return { merged: true, mergeSha: String(r.body.sha), detail: `PR #${n} merged as ${String(r.body.sha).slice(0, 12)}` };
    if (r.status === 409) return { merged: false, mergeSha: null, reason: "head_changed", detail: `GitHub: ${msg || "head branch was modified"}` };
    if (r.status === 405 && /protect|review|status check|required|blocked/i.test(msg)) return { merged: false, mergeSha: null, reason: "blocked", detail: `GitHub: ${msg}` };
    return { merged: false, mergeSha: null, reason: "not_mergeable", detail: `GitHub: ${msg || `HTTP ${r.status}`}` };
  }

  async closePullRequest(n: number, comment: string): Promise<void> {
    const r = await this.api("GET", `${this.r}/pulls/${Number(n)}`);
    if (r.body.state !== "open") return;
    if (comment) await this.comment(n, comment);
    await this.api("PATCH", `${this.r}/pulls/${Number(n)}`, { state: "closed" });
  }

  async deleteBranch(branch: string): Promise<void> {
    assertOpsBranch(branch);
    await this.api("DELETE", `${this.r}/git/refs/heads/${encPath(branch)}`, undefined, [404, 422]);
  }

  async comment(n: number, body: string): Promise<void> {
    await this.api("POST", `${this.r}/issues/${Number(n)}/comments`, { body: body.slice(0, 60_000) });
  }
}
