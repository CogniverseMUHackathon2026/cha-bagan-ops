// MOCKED GitHub API: contract test of GitHubProvider / githubAuth against an IN-MEMORY FAKE of the GitHub REST
// endpoints, passed in as the provider's `fetch`. This is NOT a test against github.com: no network call is made, and
// the global fetch is replaced by a function that throws, so an accidental real request fails the test. The fake
// implements only what the provider uses (repos, branches, contents, git data API, pulls, checks, statuses, issues
// comments, App installation tokens) with GitHub's documented status codes (422 "already exists", 409 head changed).

import { createHash, createVerify, generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  Breaker,
  EnvTokenSource,
  GitHubAppTokenSource,
  GitHubProvider,
  GitProviderError,
  GitUnsafeInputError,
  createGitProvider,
  decryptSecret,
  encryptSecret,
  parseTokenRef,
  redactSecrets,
  type GitHubTokenSource,
  type GitOpsConnection,
  type Sql,
} from "@ops/adapters";
import { findSecretInBody, type OpenPullRequestInput } from "@ops/core";

const OWNER = "acme";
const NAME = "mesh";
const TOKEN = "github_pat_FAKE0000000000000000000000000000000000000000";
const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");

// ---------------------------------------------------------------- the fake GitHub

interface FakeCommit {
  tree: string;
  parents: string[];
  message: string;
  author: { name: string; email: string; date: string };
}
interface FakePr {
  number: number;
  head: string;
  base: string;
  title: string;
  body: string;
  state: "open" | "closed";
  merged: boolean;
  mergeSha: string | null;
  mergedBy: { login: string; type: string } | null;
  closedBy: string | null;
}

class FakeGitHub {
  blobs = new Map<string, string>();
  trees = new Map<string, Record<string, string>>();
  commits = new Map<string, FakeCommit>();
  refs = new Map<string, string>();
  pulls: FakePr[] = [];
  comments: { n: number; body: string }[] = [];
  checkRuns = new Map<string, unknown[]>();
  statuses = new Map<string, unknown[]>();
  calls: { method: string; path: string; auth: string | null; body: unknown }[] = [];
  // knobs
  scopes: string | null = null;
  userRepos = 1;
  failWith: number | null = null;
  hidePullsOnce = false;
  moveHeadOnMerge = false;
  mergeBlockedMessage: string | null = null;
  mergerType = "User";

  constructor() {
    const files = {
      "destinationrules/ledger-service.json": JSON.stringify({ kind: "DestinationRule", metadata: { name: "ledger-service" }, spec: { trafficPolicy: { connectionPool: { tcp: { maxConnections: 20 } } } } }, null, 2) + "\n",
    };
    const tree = this.mkTree(Object.fromEntries(Object.entries(files).map(([p, c]) => [p, this.mkBlob(c)])));
    const c = this.mkCommit({ tree, parents: [], message: "seed", author: { name: "Dev Human", email: "dev@example.com", date: "2026-12-01T00:00:00Z" } });
    this.refs.set("main", c);
  }
  mkBlob(content: string) {
    const s = sha1("blob:" + content);
    this.blobs.set(s, content);
    return s;
  }
  mkTree(entries: Record<string, string>) {
    const s = sha1("tree:" + JSON.stringify(Object.entries(entries).sort()));
    this.trees.set(s, entries);
    return s;
  }
  mkCommit(c: FakeCommit) {
    const s = sha1("commit:" + JSON.stringify(c) + Math.random());
    this.commits.set(s, c);
    return s;
  }
  ancestors(sha: string): Set<string> {
    const out = new Set<string>();
    const stack = [sha];
    while (stack.length) {
      const x = stack.pop()!;
      if (out.has(x)) continue;
      out.add(x);
      stack.push(...(this.commits.get(x)?.parents ?? []));
    }
    return out;
  }
  resolve(ref: string) {
    return this.commits.has(ref) ? ref : this.refs.get(ref);
  }
  prJson(p: FakePr) {
    return {
      number: p.number,
      html_url: `https://github.com/${OWNER}/${NAME}/pull/${p.number}`,
      state: p.state,
      merged: p.merged,
      merged_at: p.merged ? "2026-12-05T01:00:00Z" : null,
      merge_commit_sha: p.mergeSha,
      merged_by: p.mergedBy,
      mergeable: p.state === "open" ? true : null,
      body: p.body,
      title: p.title,
      head: { ref: p.head, sha: this.refs.get(p.head) ?? "0".repeat(40) },
      base: { ref: p.base, sha: this.refs.get(p.base) },
    };
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const auth = new Headers(init?.headers).get("authorization");
    this.calls.push({ method, path: url.pathname + url.search, auth, body });
    const json = (status: number, b: unknown, headers: Record<string, string> = {}) =>
      new Response(status === 204 ? null : JSON.stringify(b), { status, headers: { "content-type": "application/json", ...headers } });
    if (this.failWith) return json(this.failWith, { message: "Service Unavailable" });

    const m = (re: RegExp) => re.exec(url.pathname);
    let r: RegExpExecArray | null;
    if (method === "POST" && (r = m(/^\/app\/installations\/(\d+)\/access_tokens$/))) return json(201, { token: "ghs_INSTALLATIONFAKE", expires_at: "2099-01-01T00:00:00Z" });
    if (method === "GET" && url.pathname === "/installation/repositories") return json(200, { total_count: 1, repositories: [] });
    if (method === "GET" && url.pathname === "/user/repos") return json(200, Array.from({ length: this.userRepos }, (_, i) => ({ id: i })));
    const base = `/repos/${OWNER}/${NAME}`;
    if (!url.pathname.startsWith(base)) return json(404, { message: "Not Found" });
    const p = url.pathname.slice(base.length);
    const scopeHeader: Record<string, string> = this.scopes !== null ? { "x-oauth-scopes": this.scopes } : {};

    if (method === "GET" && p === "") return json(200, { full_name: `${OWNER}/${NAME}`, default_branch: "main", private: true, permissions: { pull: true, push: true, admin: false } }, scopeHeader);
    if (method === "GET" && (r = m(/\/branches\/(.+)$/))) {
      const s = this.refs.get(decodeURIComponent(r[1]));
      return s ? json(200, { name: r[1], commit: { sha: s }, protected: false }) : json(404, { message: "Branch not found" });
    }
    if (method === "GET" && (r = m(/\/contents\/(.+)$/))) {
      const c = this.commits.get(this.resolve(url.searchParams.get("ref") ?? "main") ?? "");
      const path = r[1].split("/").map(decodeURIComponent).join("/");
      const tree = c ? this.trees.get(c.tree)! : {};
      if (tree[path]) return json(200, { type: "file", sha: tree[path], encoding: "base64", content: Buffer.from(this.blobs.get(tree[path])!).toString("base64") });
      if (Object.keys(tree).some((k) => k.startsWith(path + "/"))) return json(200, [{ type: "file" }]);
      return json(404, { message: "Not Found" });
    }
    if (method === "GET" && (r = m(/\/commits\/([0-9a-f]{40})\/check-runs$/))) {
      const runs = this.checkRuns.get(r[1]) ?? [];
      return json(200, { total_count: runs.length, check_runs: runs });
    }
    if (method === "GET" && (r = m(/\/commits\/([0-9a-f]{40})\/status$/))) return json(200, { state: "pending", statuses: this.statuses.get(r[1]) ?? [] });
    if (method === "GET" && p === "/commits") {
      const start = this.resolve(url.searchParams.get("sha")!);
      const out: unknown[] = [];
      let cur = start;
      while (cur) {
        const c = this.commits.get(cur)!;
        out.push({ sha: cur, parents: c.parents.map((s) => ({ sha: s })), commit: { message: c.message, author: c.author, committer: { name: "GitHub", date: c.author.date } } });
        cur = c.parents[0];
      }
      return json(200, out);
    }
    if (method === "GET" && (r = m(/\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/))) {
      const [a, b] = [r[1], r[2]];
      return json(200, { status: a === b ? "identical" : this.ancestors(b).has(a) ? "ahead" : this.ancestors(a).has(b) ? "behind" : "diverged" });
    }
    if (method === "GET" && (r = m(/\/git\/ref\/heads\/(.+)$/))) {
      const s = this.refs.get(decodeURIComponent(r[1]).split("/").map(decodeURIComponent).join("/"));
      return s ? json(200, { object: { sha: s } }) : json(404, { message: "Not Found" });
    }
    if (method === "GET" && (r = m(/\/git\/commits\/([0-9a-f]{40})$/))) {
      const c = this.commits.get(r[1]);
      return c ? json(200, { sha: r[1], tree: { sha: c.tree }, message: c.message, parents: c.parents.map((s) => ({ sha: s })) }) : json(404, { message: "Not Found" });
    }
    if (method === "POST" && p === "/git/blobs") return json(201, { sha: this.mkBlob(Buffer.from(body.content, "base64").toString("utf8")) });
    if (method === "POST" && p === "/git/trees") {
      const t = { ...this.trees.get(body.base_tree)! };
      for (const e of body.tree) t[e.path] = e.sha;
      return json(201, { sha: this.mkTree(t) });
    }
    if (method === "POST" && p === "/git/commits")
      return json(201, { sha: this.mkCommit({ tree: body.tree, parents: body.parents, message: body.message, author: { ...body.author, date: "2026-12-05T00:00:00Z" } }) });
    if (method === "POST" && p === "/git/refs") {
      const name = String(body.ref).replace(/^refs\/heads\//, "");
      if (this.refs.has(name)) return json(422, { message: "Reference already exists" });
      this.refs.set(name, body.sha);
      return json(201, { ref: body.ref, object: { sha: body.sha } });
    }
    if (method === "DELETE" && (r = m(/\/git\/refs\/heads\/(.+)$/))) {
      const name = r[1].split("/").map(decodeURIComponent).join("/");
      return this.refs.delete(name) ? json(204, null) : json(422, { message: "Reference does not exist" });
    }
    if (method === "GET" && p === "/pulls") {
      if (this.hidePullsOnce) {
        this.hidePullsOnce = false;
        return json(200, []);
      }
      const head = url.searchParams.get("head");
      const list = this.pulls.filter((x) => !head || `${OWNER}:${x.head}` === head).reverse();
      return json(200, list.map((x) => this.prJson(x)));
    }
    if (method === "POST" && p === "/pulls") {
      if (this.pulls.some((x) => x.head === body.head && x.state === "open")) return json(422, { message: "Validation Failed: A pull request already exists for acme:" + body.head });
      const pr: FakePr = { number: this.pulls.length + 1, head: body.head, base: body.base, title: body.title, body: body.body, state: "open", merged: false, mergeSha: null, mergedBy: null, closedBy: null };
      this.pulls.push(pr);
      return json(201, this.prJson(pr));
    }
    if ((r = m(/\/pulls\/(\d+)(\/merge)?$/))) {
      const pr = this.pulls.find((x) => x.number === Number(r![1]));
      if (!pr) return json(404, { message: "Not Found" });
      if (method === "GET" && !r[2]) return json(200, this.prJson(pr));
      if (method === "PATCH") {
        pr.state = body.state;
        pr.closedBy = "acme-ops-bot";
        return json(200, this.prJson(pr));
      }
      if (method === "PUT" && r[2]) {
        if (this.moveHeadOnMerge) {
          const head = this.refs.get(pr.head)!;
          this.refs.set(pr.head, this.mkCommit({ ...this.commits.get(head)!, parents: [head], message: "pushed after approval" }));
        }
        if (this.mergeBlockedMessage) return json(405, { message: this.mergeBlockedMessage });
        if (body.sha !== this.refs.get(pr.head)) return json(409, { message: "Head branch was modified. Review and try the merge again." });
        const baseSha = this.refs.get(pr.base)!;
        const headSha = this.refs.get(pr.head)!;
        const mergeSha = this.mkCommit({ tree: this.commits.get(headSha)!.tree, parents: [baseSha, headSha], message: body.commit_title, author: { name: "GitHub", email: "noreply@github.com", date: "2026-12-05T01:00:00Z" } });
        this.refs.set(pr.base, mergeSha);
        Object.assign(pr, { merged: true, state: "closed", mergeSha, mergedBy: { login: this.mergerType === "Bot" ? "ops-app[bot]" : "alice", type: this.mergerType } });
        return json(200, { merged: true, sha: mergeSha, message: "Pull Request successfully merged" });
      }
    }
    if (method === "GET" && (r = m(/\/issues\/(\d+)$/))) {
      const pr = this.pulls.find((x) => x.number === Number(r![1]));
      return json(200, { closed_by: pr?.closedBy ? { login: pr.closedBy } : null });
    }
    if (method === "POST" && (r = m(/\/issues\/(\d+)\/comments$/))) {
      this.comments.push({ n: Number(r[1]), body: body.body });
      return json(201, { id: this.comments.length });
    }
    return json(404, { message: `fake: no route for ${method} ${p}` });
  };
}

const staticToken = (t = TOKEN): GitHubTokenSource => ({ kind: "token_ref", token: async () => ({ token: t, kind: "token_ref" }) });

function provider(gh: FakeGitHub, o: { tokens?: GitHubTokenSource; breaker?: Breaker } = {}) {
  return new GitHubProvider({
    repo: { provider: "github", repositoryId: "github/acme-mesh", locator: `${OWNER}/${NAME}` },
    tokens: o.tokens ?? staticToken(),
    fetch: gh.fetch as typeof fetch,
    breaker: o.breaker,
  });
}

async function prInput(p: GitHubProvider, maxConnections: number, extra: Partial<OpenPullRequestInput> = {}): Promise<OpenPullRequestInput> {
  const baseSha = await p.headOf("main");
  const f = (await p.readFile(baseSha, "destinationrules/ledger-service.json"))!;
  const o = JSON.parse(f.content);
  o.spec.trafficPolicy.connectionPool.tcp.maxConnections = maxConnections;
  return {
    base: "main",
    baseSha,
    branch: `ops/inc-1-act-${maxConnections}`,
    title: "Restore ledger pool",
    body: "Remediation for INC-1",
    files: [{ path: f.path, content: JSON.stringify(o, null, 2) + "\n", expectedBlobSha: f.blobSha }],
    commitMessage: "ops: restore ledger pool\n\nIncident: INC-1",
    author: { name: "cha-bagan-ops[bot]", email: "ops@cha-bagan.local" },
    idempotencyKey: `INC-1:key-${maxConnections}`,
    ...extra,
  };
}

beforeAll(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("[MOCKED GitHub API] a real network call was attempted");
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
});

describe("[MOCKED GitHub API] GitHubProvider: validation and least privilege", () => {
  it("validate passes for a fine-grained token limited to the repository; every request carries the token only in Authorization", async () => {
    const gh = new FakeGitHub();
    const v = await provider(gh).validate({ branch: "main", managedPaths: ["destinationrules"] });
    expect(v.ok).toBe(true);
    expect(v.defaultBranch).toBe("main");
    expect(v.checks.find((c) => c.id === "least_privilege")).toMatchObject({ ok: true });
    for (const id of ["reachable", "auth", "repo_scope", "branch_exists", "read_contents", "managed_paths_exist", "pull_requests", "checks_read", "statuses_read"] as const)
      expect(v.checks.find((c) => c.id === id), id).toMatchObject({ ok: true });
    expect(gh.calls.every((c) => c.auth === `Bearer ${TOKEN}` && !c.path.includes(TOKEN) && !JSON.stringify(c.body ?? "").includes(TOKEN))).toBe(true);
    expect(gh.calls.every((c) => c.method === "GET")).toBe(true); // validation without probe_write never writes
  });

  it("warns least_privilege for a classic PAT (X-OAuth-Scopes) and for a token that reaches more than one repository", async () => {
    const gh = new FakeGitHub();
    gh.scopes = "repo, workflow";
    gh.userRepos = 2;
    const v = await provider(gh).validate({ branch: "main", managedPaths: ["destinationrules"] });
    const lp = v.checks.filter((c) => c.id === "least_privilege");
    expect(lp.length).toBeGreaterThanOrEqual(2);
    expect(lp.every((c) => !c.ok && c.severity === "warning")).toBe(true);
    expect(v.ok).toBe(true); // warnings do not block
  });

  it("probe_write creates and deletes an ops/ probe branch; a missing branch or path fails validation", async () => {
    const gh = new FakeGitHub();
    const v = await provider(gh).validate({ branch: "main", managedPaths: ["destinationrules", "missing"], probeWrite: true });
    expect(v.checks.find((c) => c.id === "write_contents")).toMatchObject({ ok: true });
    expect([...gh.refs.keys()]).toEqual(["main"]);
    expect(v.checks.find((c) => c.id === "managed_paths_exist")).toMatchObject({ ok: false });
    const nb = await provider(gh).validate({ branch: "nope", managedPaths: ["destinationrules"] });
    expect(nb.checks.find((c) => c.id === "branch_exists")).toMatchObject({ ok: false });
  });

  it("an auth failure never echoes the token", async () => {
    const gh = new FakeGitHub();
    const leaky = async () => new Response(JSON.stringify({ message: `Bad credentials for ${TOKEN}` }), { status: 401 });
    const p = new GitHubProvider({ repo: { provider: "github", repositoryId: "x", locator: `${OWNER}/${NAME}` }, tokens: staticToken(), fetch: leaky as typeof fetch });
    const err = await p.headOf("main").catch((e) => e);
    expect(err).toBeInstanceOf(GitProviderError);
    expect(err.code).toBe("auth");
    expect(String(err.message)).not.toContain(TOKEN);
    expect(redactSecrets(`Authorization: Bearer ${TOKEN}`)).not.toContain(TOKEN);
    void gh;
  });
});

describe("[MOCKED GitHub API] GitHubProvider: pull requests, checks, merge", () => {
  it("openPullRequest makes one atomic commit (blobs → tree → commit → ref) and a PR; replay returns the same PR; precondition and branch rules hold", async () => {
    const gh = new FakeGitHub();
    const p = provider(gh);
    const input = await prInput(p, 200);
    const pr = await p.openPullRequest(input);
    expect(pr).toMatchObject({ number: 1, branch: input.branch, baseSha: input.baseSha, url: `https://github.com/${OWNER}/${NAME}/pull/1` });
    const c = gh.commits.get(pr.headSha)!;
    expect(c.parents).toEqual([input.baseSha]);
    expect(c.message).toContain(`Ops-Idempotency-Key: ${input.idempotencyKey}`);
    expect(JSON.parse((await p.readFile(pr.headSha, "destinationrules/ledger-service.json"))!.content).spec.trafficPolicy.connectionPool.tcp.maxConnections).toBe(200);
    const writes = gh.calls.filter((x) => x.method !== "GET").length;
    expect(await p.openPullRequest(input)).toEqual(pr);
    expect(gh.calls.filter((x) => x.method !== "GET").length).toBe(writes); // replay wrote nothing
    await expect(p.openPullRequest({ ...input, idempotencyKey: "other" })).rejects.toMatchObject({ code: "branch_in_use" });

    const stale = await prInput(p, 300);
    await expect(p.openPullRequest({ ...stale, files: [{ ...stale.files[0], expectedBlobSha: "1".repeat(40) }] })).rejects.toMatchObject({ code: "precondition_failed" });
    await expect(p.openPullRequest({ ...stale, branch: "main" })).rejects.toBeInstanceOf(GitUnsafeInputError);
  });

  it("POST /pulls 422 'already exists' (a concurrent open) → looks the PR up by head and returns it", async () => {
    const gh = new FakeGitHub();
    const p = provider(gh);
    const input = await prInput(p, 201);
    const first = await p.openPullRequest(input);
    gh.hidePullsOnce = true; // the lookup before creating misses the PR (as with two instances racing)
    const again = await p.openPullRequest(input);
    expect(again.number).toBe(first.number);
    expect(gh.calls.some((c) => c.method === "POST" && c.path.endsWith("/pulls"))).toBe(true);
  });

  it("listChecks merges check runs and commit statuses (a check run wins over a status of the same name)", async () => {
    const gh = new FakeGitHub();
    const p = provider(gh);
    const pr = await p.openPullRequest(await prInput(p, 202));
    gh.checkRuns.set(pr.headSha, [
      { name: "validate-mesh", status: "completed", conclusion: "success", html_url: "https://ci/1", output: { title: "14 objects valid" } },
      { name: "lint", status: "in_progress", conclusion: null },
    ]);
    gh.statuses.set(pr.headSha, [
      { context: "validate-mesh", state: "failure" },
      { context: "legacy-ci", state: "error", description: "boom" },
      { context: "pending-ci", state: "pending" },
    ]);
    const checks = await p.listChecks(pr.headSha);
    expect(checks).toEqual([
      { name: "validate-mesh", status: "completed", conclusion: "success", source: "check_run", summary: "14 objects valid", detailsUrl: "https://ci/1", headSha: pr.headSha },
      { name: "lint", status: "in_progress", conclusion: null, source: "check_run", summary: undefined, detailsUrl: undefined, headSha: pr.headSha },
      { name: "legacy-ci", status: "completed", conclusion: "failure", source: "status", summary: "boom", detailsUrl: undefined, headSha: pr.headSha },
      { name: "pending-ci", status: "in_progress", conclusion: null, source: "status", summary: undefined, detailsUrl: undefined, headSha: pr.headSha },
    ]);
    await p.requestChecks(pr); // GitHub runs its own CI: no request is made
  });

  it("merge sends sha: expectedHeadSha; GitHub's 409 (head moved after approval) → head_changed; success records merger kind; replay → already_merged", async () => {
    const gh = new FakeGitHub();
    const p = provider(gh);
    const pr = await p.openPullRequest(await prInput(p, 203));
    gh.moveHeadOnMerge = true;
    const moved = await p.merge(pr.number, { expectedHeadSha: pr.headSha, method: "merge", commitTitle: "Merge", commitMessage: "m" });
    expect(moved).toMatchObject({ merged: false, reason: "head_changed" });
    gh.moveHeadOnMerge = false;
    const stale = await p.merge(pr.number, { expectedHeadSha: pr.headSha, method: "merge", commitTitle: "Merge", commitMessage: "m" });
    expect(stale).toMatchObject({ merged: false, reason: "head_changed" }); // detected before calling PUT
    const head = (await p.getPullRequest(pr.number)).headSha;
    const ok = await p.merge(pr.number, { expectedHeadSha: head, method: "merge", commitTitle: "Merge", commitMessage: "m" });
    expect(ok.merged).toBe(true);
    const put = gh.calls.filter((c) => c.method === "PUT").pop()!;
    expect(put.body).toMatchObject({ sha: head, merge_method: "merge" });
    const st = await p.getPullRequest(pr.number);
    expect(st).toMatchObject({ state: "merged", mergeSha: ok.mergeSha, mergedBy: "alice", mergedByKind: "human" });
    expect(await p.isAncestor(pr.baseSha, ok.mergeSha!)).toBe(true);
    expect(await p.merge(pr.number, { expectedHeadSha: head, method: "merge", commitTitle: "Merge", commitMessage: "m" })).toMatchObject({ merged: true, reason: "already_merged" });
  });

  it("a Bot merger is reported as bot (forge_human mode escalates it); branch protection → blocked", async () => {
    const gh = new FakeGitHub();
    gh.mergerType = "Bot";
    const p = provider(gh);
    const pr = await p.openPullRequest(await prInput(p, 204));
    gh.mergeBlockedMessage = "At least 1 approving review is required by reviewers with write access.";
    expect(await p.merge(pr.number, { expectedHeadSha: pr.headSha, method: "merge", commitTitle: "t", commitMessage: "m" })).toMatchObject({ merged: false, reason: "blocked" });
    gh.mergeBlockedMessage = null;
    await p.merge(pr.number, { expectedHeadSha: pr.headSha, method: "merge", commitTitle: "t", commitMessage: "m" });
    expect(await p.getPullRequest(pr.number)).toMatchObject({ mergedByKind: "bot", mergedBy: "ops-app[bot]" });
  });

  it("close comments then closes (idempotent); delete is idempotent and refuses non-ops/ branches; revertDryRun is unsupported (null)", async () => {
    const gh = new FakeGitHub();
    const p = provider(gh);
    const pr = await p.openPullRequest(await prInput(p, 205));
    await p.closePullRequest(pr.number, "CI failed; closing");
    await p.closePullRequest(pr.number, "again");
    expect(gh.comments).toEqual([{ n: pr.number, body: "CI failed; closing" }]);
    expect((await p.getPullRequest(pr.number)).state).toBe("closed");
    expect((await p.getPullRequest(pr.number)).closedBy).toBe("acme-ops-bot");
    await p.deleteBranch(pr.branch);
    await p.deleteBranch(pr.branch);
    expect(gh.refs.has(pr.branch)).toBe(false);
    await expect(p.deleteBranch("main")).rejects.toBeInstanceOf(GitUnsafeInputError);
    expect(await p.revertDryRun()).toBeNull();
    expect(await p.readFile("main", "nope.json")).toBeNull();
    const log = await p.log("main", { path: "destinationrules/ledger-service.json" });
    expect(log.at(-1)).toMatchObject({ author: "Dev Human", message: "seed" });
  });
});

describe("[MOCKED GitHub API] resilience and credentials", () => {
  it("5xx: GETs retry within the budget, errors are transient, and the circuit breaker opens so later calls never reach the API", async () => {
    const gh = new FakeGitHub();
    gh.failWith = 503;
    let t = 0;
    const breaker = new Breaker("github:test", { now: () => t }, 3, 30_000);
    const p = provider(gh, { breaker });
    for (let i = 0; i < 2; i++) await expect(p.headOf("main")).rejects.toMatchObject({ code: "unavailable", transient: true });
    expect(breaker.state).toBe("open");
    const before = gh.calls.length;
    await expect(p.headOf("main")).rejects.toMatchObject({ code: "unavailable", transient: true });
    expect(gh.calls.length).toBe(before); // short-circuited
    gh.failWith = null;
    t += 30_001; // cooldown passes: one trial call, which succeeds and closes the breaker
    expect(await p.headOf("main")).toMatch(/^[0-9a-f]{40}$/);
    expect(breaker.state).toBe("closed");
  });

  it("GitHub App: installation token request is down-scoped to ONE repository with exactly the minimum permissions; the JWT is RS256 and verifiable; tokens are cached", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const gh = new FakeGitHub();
    const src = new GitHubAppTokenSource({ appId: 12345, privateKeyPem: pem, installationId: 777, repository: `${OWNER}/${NAME}`, fetch: gh.fetch as typeof fetch, clock: () => Date.parse("2026-12-05T00:00:00Z") });
    const p = provider(gh, { tokens: src });
    await p.headOf("main");
    await p.headOf("main");
    const mint = gh.calls.filter((c) => c.path === "/app/installations/777/access_tokens");
    expect(mint).toHaveLength(1);
    expect(mint[0].body).toEqual({ repositories: [NAME], permissions: { contents: "write", pull_requests: "write", checks: "read", statuses: "read" } });
    const jwt = mint[0].auth!.replace(/^Bearer /, "");
    const [h, pl, sig] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(pl, "base64url").toString())).toMatchObject({ iss: "12345" });
    expect(createVerify("RSA-SHA256").update(`${h}.${pl}`).verify(publicKey, Buffer.from(sig, "base64url"))).toBe(true);
    expect(gh.calls.filter((c) => c.path.startsWith("/repos/")).every((c) => c.auth === "Bearer ghs_INSTALLATIONFAKE")).toBe(true);
    const byId = new GitHubAppTokenSource({ appId: 1, privateKeyPem: pem, installationId: 1, repository: `${OWNER}/${NAME}`, repositoryNumericId: 99, fetch: gh.fetch as typeof fetch });
    expect(byId.requestBody()).toMatchObject({ repository_ids: [99] });
  });

  it("token by reference only: env:GITOPS_*/GITHUB_* names; raw tokens and other variables are refused; values never stored", async () => {
    expect(parseTokenRef("env:GITOPS_GITHUB_TOKEN")).toEqual({ envName: "GITOPS_GITHUB_TOKEN" });
    expect(() => parseTokenRef(TOKEN)).toThrow(GitProviderError);
    expect(() => parseTokenRef("env:DATABASE_URL")).toThrow(/GITOPS_/);
    expect(() => parseTokenRef("env:gitops_lower")).toThrow();
    const src = new EnvTokenSource("env:GITOPS_GITHUB_TOKEN", { GITOPS_GITHUB_TOKEN: TOKEN });
    expect((await src.token()).token).toBe(TOKEN);
    await expect(new EnvTokenSource("env:GITOPS_MISSING", {}).token()).rejects.toMatchObject({ code: "auth" });
    // The API layer refuses a raw token anywhere in a connection body (core rule, used by WP4 routes).
    expect(findSecretInBody({ auth: { kind: "token_ref", ref: TOKEN } })).toBe("auth.ref");
    // App private keys at rest: AES-256-GCM with OPS_SECRET_KEY; tampering or a wrong key fails closed.
    const enc = encryptSecret("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----", "k".repeat(32));
    expect(enc.toString("utf8")).not.toContain("PRIVATE KEY");
    expect(decryptSecret(enc, "k".repeat(32))).toContain("abc");
    expect(() => decryptSecret(enc, "x".repeat(32))).toThrow(GitProviderError);
  });

  it("factory: the GitHub provider is disabled unless GITOPS_GITHUB_ENABLED=1, and then uses the injected fetch", async () => {
    const gh = new FakeGitHub();
    const conn = {
      id: "GRC-0001",
      provider: "github",
      repositoryId: "github/acme-mesh",
      locator: `${OWNER}/${NAME}`,
      targetBranch: "main",
      managedPaths: ["destinationrules"],
      controller: "argocd",
      auth: { kind: "token_ref", ref: "env:GITOPS_GITHUB_TOKEN" },
      mergeMode: "forge_human",
      requiredChecks: [],
      ciTimeoutS: 600,
      syncTimeoutS: 300,
      enabled: true,
      validation: { ok: true, checkedAtMs: 0, checks: [] },
      validatedAt: null,
      createdBy: "pe",
      createdAt: "",
      updatedAt: "",
      version: 1,
    } satisfies GitOpsConnection;
    const sql = (() => {
      throw new Error("not used");
    }) as unknown as Sql;
    await expect(createGitProvider(conn, { sql, env: { GITOPS_GITHUB_TOKEN: TOKEN }, fetch: gh.fetch as typeof fetch })).rejects.toMatchObject({ code: "unsupported" });
    const p = await createGitProvider(conn, { sql, env: { GITOPS_GITHUB_ENABLED: "1", GITOPS_GITHUB_TOKEN: TOKEN }, fetch: gh.fetch as typeof fetch });
    expect(p.kind).toBe("github");
    expect(await p.headOf("main")).toBe(gh.refs.get("main"));
    await expect(createGitProvider(conn, { sql, env: { GITOPS_GITHUB_ENABLED: "1", GITOPS_GITHUB_API_URL: "http://evil" }, fetch: gh.fetch as typeof fetch })).rejects.toMatchObject({ code: "invalid" });
  });
});
