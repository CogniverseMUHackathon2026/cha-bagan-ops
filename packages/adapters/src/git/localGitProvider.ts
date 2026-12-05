// LocalGitProvider (reports/gitops-design.md §2b): the GitProvider port backed by a real bare repository on this
// machine. Branches, commits, merges and revert dry-runs are real git objects made with git's own plumbing and merge
// machinery (merge-tree, the "ort" engine that `git merge` and `git revert` use), so no working tree, index or hook
// of the repository is ever touched and nothing in the repository can run code here. Pull requests are records in a
// LocalForgeStore that point at real branch heads; CI really runs demo-mesh/ci/validate-mesh.mjs (or the script named
// by GITOPS_LOCAL_CI_SCRIPT; never by the API) on a temporary checkout of the PR head.
//
// Idempotency: a branch is created only if absent (update-ref with the zero old value); a second open with the same
// Ops-Idempotency-Key returns the same PR; merge compare-and-swaps the base ref and records Ops-Head in the merge
// commit, so a crash between the ref update and the PR record is recovered without a second merge.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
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
import {
  EMPTY_TREE,
  GitCli,
  GitError,
  ZERO_SHA,
  assertBranchName,
  assertOpsBranch,
  assertRef,
  assertRelPath,
  assertSha,
  isSha,
  tempDir,
} from "./gitCli";
import { GitProviderError } from "./errors";
import type { LocalForgePullRequest, LocalForgeStore } from "./localForgeStore";

export const BOT_NAME = "cha-bagan-ops[bot]";
export const BOT_EMAIL = "ops@cha-bagan.local";
export const CI_CHECK_NAME = "validate-mesh";

export interface LocalGitProviderOptions {
  repo: RepoRef;
  store: LocalForgeStore;
  /** GITOPS_LOCAL_ROOT: the bare repo must live under it (path_allowlist). */
  root: string;
  /** Absolute path of the CI script (from env/config only, never from the API). */
  ciScript: string;
  ciTimeoutMs?: number;
  git?: GitCli;
  nodeBin?: string;
  clock?: () => number;
}

const SEP_FIELD = "\x1f";
const SEP_REC = "\x1e";

function sameOrUnder(child: string, parent: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const c = norm(resolve(child));
  const p = norm(resolve(parent)).replace(/[\\/]+$/, "");
  return c === p || c.startsWith(p + sep);
}

function realOr(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

/** Removes newlines and trailer-breaking characters from a value placed in a commit trailer. */
const trailerValue = (v: string) => v.replace(/[\r\n]+/g, " ").trim().slice(0, 300);

export class LocalGitProvider implements GitProvider {
  readonly kind = "local" as const;
  readonly repo: RepoRef;
  private readonly git: GitCli;
  private readonly gitDir: string;
  private readonly store: LocalForgeStore;
  private readonly root: string;
  private readonly ciScript: string;
  private readonly ciTimeoutMs: number;
  private readonly nodeBin: string;
  private readonly now: () => number;

  constructor(o: LocalGitProviderOptions) {
    if (o.repo.provider !== "local") throw new GitProviderError("invalid", "LocalGitProvider needs a local repo ref");
    this.repo = o.repo;
    this.gitDir = resolve(o.repo.locator);
    this.store = o.store;
    this.root = resolve(o.root);
    this.ciScript = o.ciScript;
    this.ciTimeoutMs = o.ciTimeoutMs ?? 60_000;
    this.git = o.git ?? new GitCli();
    this.nodeBin = o.nodeBin ?? process.execPath;
    this.now = o.clock ?? (() => Date.now());
  }

  // ---------------------------------------------------------------- helpers

  /** Fails closed unless the repository path is absolute and (after resolving links) inside GITOPS_LOCAL_ROOT. */
  private allowlisted(): { ok: boolean; detail: string } {
    if (!isAbsolute(this.repo.locator)) return { ok: false, detail: "locator must be an absolute path" };
    if (!sameOrUnder(this.gitDir, this.root) || !sameOrUnder(realOr(this.gitDir), realOr(this.root)))
      return { ok: false, detail: "repository is outside GITOPS_LOCAL_ROOT" };
    if (sameOrUnder(this.root, this.gitDir)) return { ok: false, detail: "repository may not contain GITOPS_LOCAL_ROOT" };
    return { ok: true, detail: "repository is under GITOPS_LOCAL_ROOT" };
  }

  private guard() {
    const a = this.allowlisted();
    if (!a.ok) throw new GitProviderError("forbidden", a.detail);
  }

  private g(args: string[], o: Parameters<GitCli["run"]>[1] = {}) {
    return this.git.run(args, { gitDir: this.gitDir, ...o });
  }
  private go(args: string[], o: Parameters<GitCli["run"]>[1] = {}) {
    return this.git.out(args, { gitDir: this.gitDir, ...o });
  }

  private botEnv(author?: { name: string; email: string }): Record<string, string> {
    return {
      GIT_AUTHOR_NAME: trailerValue(author?.name ?? BOT_NAME),
      GIT_AUTHOR_EMAIL: trailerValue(author?.email ?? BOT_EMAIL),
      GIT_COMMITTER_NAME: BOT_NAME,
      GIT_COMMITTER_EMAIL: BOT_EMAIL,
    };
  }

  /** Full sha of a branch head, or null when the branch does not exist. */
  private async branchSha(branch: string): Promise<string | null> {
    assertBranchName(branch);
    const r = await this.g(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], { okCodes: [1] });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /** A ref for reading: a full sha, or a branch as refs/heads/<b> (never a tag or anything ambiguous). */
  private async resolveRef(ref: string): Promise<string> {
    assertRef(ref);
    if (isSha(ref)) {
      const r = await this.g(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { okCodes: [1] });
      if (r.code !== 0) throw new GitProviderError("not_found", `commit ${ref.slice(0, 12)} not found`);
      return r.stdout.trim();
    }
    const sha = await this.branchSha(ref);
    if (!sha) throw new GitProviderError("not_found", `branch ${ref} not found`);
    return sha;
  }

  /** Blob sha of `path` at a commit-ish (one ls-tree call); null when absent or not a file. Throws not_found for a missing ref. */
  private async blobAt(commitish: string, path: string): Promise<string | null> {
    const r = await this.g(["ls-tree", "--full-tree", commitish, "--", path], { okCodes: [128] });
    if (r.code === 128) throw new GitProviderError("not_found", `revision ${commitish.replace(/^refs\/heads\//, "").slice(0, 40)} not found`);
    const m = /^(\d+) (\w+) ([0-9a-f]{40,64})\t(.*)$/m.exec(r.stdout);
    return m && m[2] === "blob" && m[4] === path ? m[3] : null;
  }

  /** Several branch heads with one git call: name -> sha (absent branches are missing). */
  private async branchShas(...branches: string[]): Promise<Map<string, string>> {
    for (const b of branches) assertBranchName(b);
    const out = await this.go(["for-each-ref", "--format=%(refname)%09%(objectname)", ...branches.map((b) => `refs/heads/${b}`)]);
    const m = new Map<string, string>();
    for (const line of out.split(/\r?\n/)) {
      const [ref, sha] = line.split("\t");
      const name = ref?.replace(/^refs\/heads\//, "");
      if (name && sha && branches.includes(name)) m.set(name, sha.trim());
    }
    return m;
  }

  private url(n: number) {
    return `local-forge://${this.repo.repositoryId}/pulls/${n}`;
  }

  private toRef(p: LocalForgePullRequest): PullRequestRef {
    return { number: p.number, url: this.url(p.number), branch: p.branch, headSha: p.headSha, baseSha: p.baseSha };
  }

  private async commitMessage(sha: string): Promise<string> {
    return this.go(["log", "-1", "--format=%B", sha]);
  }

  private static trailer(message: string, key: string): string | null {
    const m = new RegExp(`^${key}:\\s*(.+)$`, "mi").exec(message);
    return m ? m[1].trim() : null;
  }

  /** merge-tree --write-tree: { tree } when clean, { conflicts } otherwise. Never touches refs or a work tree. */
  private async mergeTrees(ours: string, theirs: string, base?: string): Promise<{ tree: string; conflicts: string[] }> {
    const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages"];
    if (base) args.push(`--merge-base=${base}`);
    args.push(ours, theirs);
    const r = await this.g(args, { okCodes: [1] });
    const lines = r.stdout.split(/\r?\n/);
    const tree = lines[0].trim();
    const conflicts = r.code === 1 ? [...new Set(lines.slice(1).map((l) => l.trim()).filter(Boolean))] : [];
    if (r.code === 1 && conflicts.length === 0) conflicts.push("(unknown)");
    return { tree, conflicts };
  }

  // ---------------------------------------------------------------- GitProvider: reads

  async validate(o: { branch: string; managedPaths: string[]; probeWrite?: boolean }): Promise<ConnectionValidation> {
    const checks: ConnectionValidation["checks"] = [];
    const add = (id: ConnectionValidation["checks"][number]["id"], ok: boolean, detail: string, severity: "error" | "warning" | "info" = "error") =>
      checks.push({ id, ok, severity, detail });
    const done = (extra: Partial<ConnectionValidation> = {}): ConnectionValidation => ({
      ok: checks.every((c) => c.ok || c.severity !== "error"),
      checkedAtMs: this.now(),
      checks,
      ...extra,
    });

    const version = await this.git.version();
    add("git_cli", !!version, version ?? "git CLI not found on PATH");
    if (!version) return done();
    const allow = this.allowlisted();
    add("path_allowlist", allow.ok, allow.detail);
    if (!allow.ok) return done();
    add("auth", true, "local filesystem repository; no credentials used", "info");

    try {
      const bare = await this.go(["rev-parse", "--is-bare-repository"], { timeoutMs: 5_000 });
      add("reachable", bare.trim() === "true", bare.trim() === "true" ? "bare repository found" : "not a bare repository");
    } catch (e) {
      add("reachable", false, "not a git repository");
      return done();
    }
    if (checks.some((c) => c.id === "reachable" && !c.ok)) return done();

    let head: string | null = null;
    try {
      head = await this.branchSha(o.branch);
      add("branch_exists", !!head, head ? `${o.branch} at ${head.slice(0, 12)}` : `branch ${o.branch} not found`);
    } catch (e) {
      add("branch_exists", false, e instanceof Error ? e.message : "invalid branch");
    }
    let defaultBranch: string | undefined;
    try {
      defaultBranch = (await this.go(["symbolic-ref", "--short", "HEAD"])).trim() || undefined;
    } catch {
      /* detached or unborn HEAD */
    }
    if (!head) return done({ defaultBranch });

    try {
      await this.go(["ls-tree", "--name-only", head]);
      add("read_contents", true, "tree readable");
    } catch {
      add("read_contents", false, "cannot read the branch tree");
    }
    const missing: string[] = [];
    for (const raw of o.managedPaths) {
      try {
        const p = assertRelPath(raw.replace(/\/+$/, ""));
        const r = await this.g(["rev-parse", "--verify", "--quiet", `${head}:${p}`], { okCodes: [1, 128] });
        if (r.code !== 0) missing.push(raw);
      } catch {
        missing.push(raw);
      }
    }
    add("managed_paths_exist", missing.length === 0, missing.length ? `missing at ${o.branch}: ${missing.join(", ")}` : `${o.managedPaths.length} managed path(s) present`);

    if (o.probeWrite) {
      const probe = `ops/permission-probe-${Math.random().toString(36).slice(2, 10)}`;
      try {
        await this.g(["update-ref", `refs/heads/${probe}`, head, ZERO_SHA]);
        await this.g(["update-ref", "-d", `refs/heads/${probe}`, head]);
        add("write_contents", true, "created and deleted a probe branch under ops/");
      } catch (e) {
        add("write_contents", false, `cannot create branches: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else add("write_contents", true, "not probed (send probe_write: true to test)", "info");

    add("pull_requests", true, "pull requests are local forge records", "info");
    const ciOk = existsSync(this.ciScript);
    add("checks_read", ciOk, ciOk ? `CI runs ${CI_CHECK_NAME} on each PR head` : "CI script not found (GITOPS_LOCAL_CI_SCRIPT); every PR would fail CI");
    add("least_privilege", true, "the platform writes only ops/* branches and the target branch by compare-and-swap", "info");
    return done({ headSha: head, defaultBranch });
  }

  async headOf(branch: string): Promise<string> {
    this.guard();
    const sha = await this.branchSha(branch);
    if (!sha) throw new GitProviderError("not_found", `branch ${branch} not found`);
    return sha;
  }

  async readFile(ref: string, path: string): Promise<GitFile | null> {
    this.guard();
    const p = assertRelPath(path);
    assertRef(ref);
    const blob = await this.blobAt(isSha(ref) ? ref : `refs/heads/${ref}`, p);
    if (!blob) return null;
    const content = (await this.g(["cat-file", "blob", blob])).stdout;
    return { path: p, content, blobSha: blob };
  }

  async log(ref: string, o: { path?: string; sinceSha?: string; limit?: number } = {}): Promise<CommitInfo[]> {
    this.guard();
    const tip = await this.resolveRef(ref);
    const limit = Math.min(Math.max(o.limit ?? 50, 1), 1000);
    const range = o.sinceSha ? `${assertSha(o.sinceSha, "sinceSha")}..${tip}` : tip;
    const args = ["log", `--format=%H${SEP_FIELD}%P${SEP_FIELD}%an${SEP_FIELD}%ae${SEP_FIELD}%cn${SEP_FIELD}%ct${SEP_FIELD}%B${SEP_REC}`, "-n", String(limit), range];
    if (o.path) args.push("--", assertRelPath(o.path));
    const out = (await this.g(args)).stdout;
    return out
      .split(SEP_REC)
      .map((r) => r.replace(/^\r?\n/, ""))
      .filter((r) => r.trim())
      .map((r) => {
        const [sha, parents, author, authorEmail, committer, ct, message] = r.split(SEP_FIELD);
        return {
          sha,
          parents: parents.trim() ? parents.trim().split(" ") : [],
          author,
          authorEmail,
          committer,
          committedAtMs: Number(ct) * 1000,
          message: (message ?? "").trim(),
        };
      });
  }

  async isAncestor(ancestorSha: string, descendantSha: string): Promise<boolean> {
    this.guard();
    assertSha(ancestorSha, "ancestorSha");
    assertSha(descendantSha, "descendantSha");
    const r = await this.g(["merge-base", "--is-ancestor", ancestorSha, descendantSha], { okCodes: [1, 128] });
    return r.code === 0;
  }

  /** A real revert (base: the commit, ours: `onto`, theirs: the commit's first parent) computed by merge-tree. */
  async revertDryRun(commit: string, onto: string): Promise<{ clean: boolean; detail: string; conflictedPaths: string[] } | null> {
    this.guard();
    const c = await this.resolveRef(commit);
    const target = await this.resolveRef(onto);
    const parents = (await this.go(["rev-parse", `${c}^@`])).split(/\r?\n/).filter(Boolean);
    const parent = parents[0] ?? EMPTY_TREE;
    const { tree, conflicts } = await this.mergeTrees(target, parent, c);
    const short = (s: string) => s.slice(0, 12);
    if (conflicts.length) {
      return {
        clean: false,
        detail: `git revert ${short(c)} onto ${short(target)} conflicts in ${conflicts.join(", ")} (later commits changed the same lines)`,
        conflictedPaths: conflicts,
      };
    }
    const ontoTree = await this.go(["rev-parse", `${target}^{tree}`]);
    const noop = ontoTree.trim() === tree;
    return {
      clean: true,
      detail: `git revert ${short(c)} onto ${short(target)} applies cleanly${noop ? " (no change: already reverted)" : ""}${parents.length > 1 ? " (merge commit: reverted against its first parent)" : ""}`,
      conflictedPaths: [],
    };
  }

  // ---------------------------------------------------------------- GitProvider: pull requests

  async openPullRequest(i: OpenPullRequestInput): Promise<PullRequestRef> {
    this.guard();
    assertOpsBranch(i.branch);
    assertBranchName(i.base);
    assertSha(i.baseSha, "baseSha");
    if (!i.files.length) throw new GitProviderError("invalid", "a pull request needs at least one file");
    const files = i.files.map((f) => ({ ...f, path: assertRelPath(f.path) }));
    const key = trailerValue(i.idempotencyKey);
    if (!key) throw new GitProviderError("invalid", "idempotencyKey required");

    // Replay: the PR (or at least the branch) already exists.
    const existing = await this.store.byBranch(this.repo.locator, i.branch);
    if (existing) {
      if (existing.idempotencyKey !== key) throw new GitProviderError("branch_in_use", `branch ${i.branch} belongs to PR #${existing.number} of another remediation`);
      return this.toRef(existing);
    }
    const adopted = await this.adoptBranch(i, key);
    if (adopted) return adopted;

    const baseOk = await this.g(["cat-file", "-e", `${i.baseSha}^{commit}`], { okCodes: [1, 128] });
    if (baseOk.code !== 0) throw new GitProviderError("not_found", `base commit ${i.baseSha.slice(0, 12)} not found`);
    for (const f of files) {
      const cur = await this.blobAt(i.baseSha, f.path);
      const expected = f.expectedBlobSha && f.expectedBlobSha !== ZERO_SHA ? f.expectedBlobSha : null;
      if (cur !== expected)
        throw new GitProviderError("precondition_failed", `${f.path} changed since the plan (expected blob ${expected?.slice(0, 12) ?? "absent"}, found ${cur?.slice(0, 12) ?? "absent"})`);
    }

    // Build the commit with plumbing on a private index: no work tree, no hooks, no repository index.
    const tmp = tempDir("ops-gitops-open-");
    let commit: string;
    try {
      const env = { GIT_INDEX_FILE: resolve(tmp.path, "index") };
      await this.g(["read-tree", i.baseSha], { env });
      for (const f of files) {
        const blob = (await this.go(["hash-object", "-w", "--no-filters", "--stdin"], { input: f.content })).trim();
        await this.g(["update-index", "--add", "--cacheinfo", `100644,${blob},${f.path}`], { env });
      }
      const tree = (await this.go(["write-tree"], { env })).trim();
      const baseTree = (await this.go(["rev-parse", `${i.baseSha}^{tree}`])).trim();
      if (tree === baseTree) throw new GitProviderError("no_change", "the change is already in the base revision");
      const msg = /^Ops-Idempotency-Key:/im.test(i.commitMessage) ? i.commitMessage : `${i.commitMessage.replace(/\s+$/, "")}\n\nOps-Idempotency-Key: ${key}\n`;
      commit = (await this.go(["commit-tree", tree, "-p", i.baseSha, "-F", "-"], { input: msg, env: this.botEnv(i.author) })).trim();
    } finally {
      tmp.remove();
    }

    // Create-only: if a concurrent open won the race, adopt its branch when the key matches.
    try {
      await this.g(["update-ref", `refs/heads/${i.branch}`, commit, ZERO_SHA]);
    } catch (e) {
      const raced = await this.adoptBranch(i, key);
      if (raced) return raced;
      throw e instanceof GitError ? new GitProviderError("branch_in_use", `branch ${i.branch} already exists`, e.transient) : e;
    }
    const { pr, created } = await this.store.create({
      repoLocator: this.repo.locator,
      branch: i.branch,
      base: i.base,
      baseSha: i.baseSha,
      headSha: commit,
      title: i.title,
      body: i.body,
      idempotencyKey: key,
    });
    if (!created && pr.idempotencyKey !== key) throw new GitProviderError("branch_in_use", `branch ${i.branch} belongs to PR #${pr.number}`);
    return this.toRef(pr);
  }

  /** Branch exists without a PR record (a crash or a concurrent open): adopt it when its head carries our key. */
  private async adoptBranch(i: OpenPullRequestInput, key: string): Promise<PullRequestRef | null> {
    const head = await this.branchSha(i.branch);
    if (!head) return null;
    const msgKey = LocalGitProvider.trailer(await this.commitMessage(head), "Ops-Idempotency-Key");
    if (msgKey !== key) throw new GitProviderError("branch_in_use", `branch ${i.branch} already exists with other content`);
    const { pr } = await this.store.create({
      repoLocator: this.repo.locator,
      branch: i.branch,
      base: i.base,
      baseSha: i.baseSha,
      headSha: head,
      title: i.title,
      body: i.body,
      idempotencyKey: key,
    });
    if (pr.idempotencyKey !== key) throw new GitProviderError("branch_in_use", `branch ${i.branch} belongs to PR #${pr.number}`);
    return this.toRef(pr);
  }

  async findPullRequest(branch: string): Promise<PullRequestRef | null> {
    this.guard();
    assertBranchName(branch);
    const pr = await this.store.byBranch(this.repo.locator, branch);
    if (!pr) return null;
    return this.toRef(await this.refresh(pr));
  }

  /** Brings an open record up to date with the repository: a pushed branch, a deleted branch, a merge done by hand. */
  private async refresh(pr: LocalForgePullRequest): Promise<LocalForgePullRequest> {
    if (pr.state !== "open") return pr;
    const heads = await this.branchShas(pr.branch, pr.base);
    const head = heads.get(pr.branch);
    if (!head) {
      return this.store.update(this.repo.locator, pr.number, { state: "closed", closedBy: "(branch deleted outside the platform)" });
    }
    if (head !== pr.headSha) pr = await this.store.update(this.repo.locator, pr.number, { headSha: head });
    const baseHead = heads.get(pr.base);
    if (baseHead && (await this.isAncestor(head, baseHead))) {
      const mergeSha = await this.findMergeOf(head, pr.base);
      const by = mergeSha ? (await this.go(["log", "-1", "--format=%cn <%ce>", mergeSha])).trim() : null;
      return this.store.update(this.repo.locator, pr.number, {
        state: "merged",
        mergeSha: mergeSha ?? head,
        mergedBy: by,
        mergedAtMs: this.now(),
      });
    }
    return pr;
  }

  /** The first-parent commit of `base` that brought `head` in (a merge commit, or head itself after a fast-forward). */
  private async findMergeOf(head: string, base: string): Promise<string | null> {
    const baseHead = await this.branchSha(base);
    if (!baseHead) return null;
    const firstParents = (await this.go(["rev-list", "--first-parent", "-n", "500", baseHead])).split(/\r?\n/).filter(Boolean);
    if (firstParents.includes(head)) return head;
    const path = (await this.go(["rev-list", "--reverse", "--first-parent", "--ancestry-path", `${head}..${baseHead}`])).split(/\r?\n/).filter(Boolean);
    return path[0] ?? null;
  }

  /** A merge the platform already made for this head (Ops-Head trailer on the base's first-parent chain). */
  private async platformMergeOf(head: string, base: string): Promise<string | null> {
    const out = (await this.g(["log", "--first-parent", "-n", "100", `--format=%H${SEP_FIELD}%B${SEP_REC}`, `refs/heads/${base}`])).stdout;
    for (const r of out.split(SEP_REC)) {
      const [sha, msg] = r.replace(/^\r?\n/, "").split(SEP_FIELD);
      if (sha && msg && LocalGitProvider.trailer(msg, "Ops-Head") === head) return sha.trim();
    }
    return null;
  }

  async getPullRequest(n: number): Promise<PullRequestState> {
    this.guard();
    let pr = await this.store.get(this.repo.locator, n);
    if (!pr) throw new GitProviderError("not_found", `PR #${n} not found`);
    pr = await this.refresh(pr);
    let mergeable: boolean | null = null;
    if (pr.state === "open") {
      const baseHead = await this.branchSha(pr.base);
      mergeable = baseHead ? (await this.mergeTrees(baseHead, pr.headSha)).conflicts.length === 0 : false;
    }
    const mergedByKind = pr.mergedBy === null ? null : /\[bot\]|^cha-bagan-ops/i.test(pr.mergedBy) ? "bot" : "human";
    return {
      number: pr.number,
      url: this.url(pr.number),
      state: pr.state,
      headSha: pr.headSha,
      mergeable,
      mergeSha: pr.mergeSha,
      mergedAtMs: pr.mergedAtMs,
      mergedBy: pr.mergedBy,
      mergedByKind: pr.state === "merged" ? mergedByKind : null,
      closedBy: pr.closedBy,
    };
  }

  // ---------------------------------------------------------------- CI

  async requestChecks(ref: PullRequestRef): Promise<void> {
    this.guard();
    const pr = await this.store.get(this.repo.locator, ref.number);
    if (!pr) throw new GitProviderError("not_found", `PR #${ref.number} not found`);
    const head = assertSha(ref.headSha, "headSha");
    if (pr.checks.some((c) => c.headSha === head && c.status === "completed")) return; // once per head SHA
    await this.store.recordChecks(this.repo.locator, pr.number, head, [{ name: CI_CHECK_NAME, status: "in_progress", conclusion: null, source: "local", headSha: head }]);
    const result = await this.runCi(pr, head);
    await this.store.recordChecks(this.repo.locator, pr.number, head, [result]);
  }

  /** Exports the PR head into a temp dir (private index + checkout-index) and runs the CI script on it. */
  private async runCi(pr: LocalForgePullRequest, head: string): Promise<CheckResult> {
    const base: Omit<CheckResult, "conclusion" | "summary"> = { name: CI_CHECK_NAME, status: "completed", source: "local", headSha: head };
    if (!existsSync(this.ciScript)) return { ...base, conclusion: "failure", summary: "CI script not found; no CI is never green" };
    const tmp = tempDir("ops-gitops-ci-");
    try {
      const checkout = resolve(tmp.path, "checkout");
      const env = { GIT_INDEX_FILE: resolve(tmp.path, "index") };
      await this.g(["read-tree", head], { env });
      mkdirSync(checkout, { recursive: true });
      await this.g(["checkout-index", "-a", "-f"], { env, workTree: checkout, timeoutMs: 30_000 });
      const changed = (await this.go(["diff", "--name-only", "--no-renames", pr.baseSha, head])).split(/\r?\n/).filter(Boolean);
      const run = await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((done) => {
        execFile(
          this.nodeBin,
          [this.ciScript, checkout, "--quiet", "--changed", ...changed],
          {
            cwd: tmp.path,
            timeout: this.ciTimeoutMs,
            windowsHide: true,
            maxBuffer: 8 * 1024 * 1024,
            env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", NODE_OPTIONS: "" } as unknown as NodeJS.ProcessEnv,
          },
          (err, stdout, stderr) => {
            const e = err as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null;
            done({ code: e ? (typeof e.code === "number" ? e.code : null) : 0, stdout: String(stdout), stderr: String(stderr), timedOut: !!e?.killed });
          },
        );
      });
      if (run.timedOut) return { ...base, conclusion: "timed_out", summary: `CI exceeded ${this.ciTimeoutMs} ms` };
      let summary = "";
      try {
        const j = JSON.parse(run.stdout.trim().split(/\r?\n/).pop() ?? "{}") as {
          checked?: number;
          errors?: { file: string; field: string; message: string }[];
        };
        const errs = j.errors ?? [];
        summary = errs.length
          ? `${errs.length} error(s): ${errs.slice(0, 5).map((e) => `${e.file}${e.field ? ` ${e.field}` : ""}: ${e.message}`).join("; ")}`
          : `${j.checked ?? 0} object(s) valid; changed: ${changed.join(", ") || "none"}`;
      } catch {
        summary = (run.stderr || run.stdout).slice(0, 500) || `exit ${run.code}`;
      }
      return { ...base, conclusion: run.code === 0 ? "success" : "failure", summary: summary.slice(0, 1000) };
    } finally {
      tmp.remove();
    }
  }

  async listChecks(headSha: string): Promise<CheckResult[]> {
    this.guard();
    assertSha(headSha, "headSha");
    return this.store.checksForHead(this.repo.locator, headSha);
  }

  // ---------------------------------------------------------------- merge / close / delete / comment

  async merge(n: number, o: { expectedHeadSha: string; method: "merge" | "squash"; commitTitle: string; commitMessage: string }): Promise<MergeResult> {
    this.guard();
    assertSha(o.expectedHeadSha, "expectedHeadSha");
    let pr = await this.store.get(this.repo.locator, n);
    if (!pr) throw new GitProviderError("not_found", `PR #${n} not found`);
    if (pr.state === "merged")
      return pr.headSha === o.expectedHeadSha
        ? { merged: true, mergeSha: pr.mergeSha, reason: "already_merged", detail: `PR #${n} already merged as ${pr.mergeSha?.slice(0, 12)}` }
        : { merged: false, mergeSha: pr.mergeSha, reason: "head_changed", detail: `PR #${n} was merged at another head` };
    if (pr.state === "closed") return { merged: false, mergeSha: null, reason: "not_mergeable", detail: `PR #${n} is closed` };

    const head = await this.branchSha(pr.branch);
    if (!head) return { merged: false, mergeSha: null, reason: "not_mergeable", detail: `branch ${pr.branch} no longer exists` };
    if (head !== pr.headSha) pr = await this.store.update(this.repo.locator, n, { headSha: head });
    if (head !== o.expectedHeadSha)
      return { merged: false, mergeSha: null, reason: "head_changed", detail: `head is ${head.slice(0, 12)}, approved ${o.expectedHeadSha.slice(0, 12)}` };

    for (let attempt = 0; attempt < 2; attempt++) {
      // Recovery / concurrent merge: this head is already in the base (a previous attempt or another instance moved
      // the base and died, or won the race). Record it; never make a second merge commit.
      const prior = await this.platformMergeOf(head, pr.base);
      if (prior) return this.recordMerged(pr, prior, true);
      const baseHead = await this.branchSha(pr.base);
      if (!baseHead) return { merged: false, mergeSha: null, reason: "blocked", detail: `base branch ${pr.base} not found` };
      if (await this.isAncestor(head, baseHead)) return this.recordMerged(pr, (await this.findMergeOf(head, pr.base)) ?? head, true);
      const { tree, conflicts } = await this.mergeTrees(baseHead, head);
      if (conflicts.length)
        return { merged: false, mergeSha: null, reason: "not_mergeable", detail: `merge conflict with ${pr.base} in ${conflicts.join(", ")}` };
      const title = o.commitTitle.replace(/[\r\n]+/g, " ").trim() || `Merge PR #${n}`;
      const msg = `${title}\n\n${o.commitMessage.trim()}\n\nOps-Pull-Request: #${n}\nOps-Head: ${head}\n`;
      const parents = o.method === "squash" ? ["-p", baseHead] : ["-p", baseHead, "-p", head];
      const mergeSha = (await this.go(["commit-tree", tree, ...parents, "-F", "-"], { input: msg, env: this.botEnv() })).trim();
      try {
        await this.g(["update-ref", `refs/heads/${pr.base}`, mergeSha, baseHead]); // compare-and-swap
      } catch (e) {
        if (attempt === 0 && e instanceof GitError) continue; // base moved under us: one fresh merge
        return { merged: false, mergeSha: null, reason: "transient", detail: `base ${pr.base} moved during the merge; retry` };
      }
      return this.recordMerged(pr, mergeSha, false);
    }
    return { merged: false, mergeSha: null, reason: "transient", detail: `base ${pr.base} kept moving; retry` };
  }

  private async recordMerged(pr: LocalForgePullRequest, mergeSha: string, recovered: boolean): Promise<MergeResult> {
    await this.store.update(this.repo.locator, pr.number, { state: "merged", mergeSha, mergedBy: BOT_NAME, mergedAtMs: this.now() });
    return {
      merged: true,
      mergeSha,
      ...(recovered ? { reason: "already_merged" as const } : {}),
      detail: `PR #${pr.number} merged into ${pr.base} as ${mergeSha.slice(0, 12)}${recovered ? " (recovered)" : ""}`,
    };
  }

  async closePullRequest(n: number, comment: string): Promise<void> {
    this.guard();
    const pr = await this.store.get(this.repo.locator, n);
    if (!pr) throw new GitProviderError("not_found", `PR #${n} not found`);
    if (pr.state !== "open") return;
    if (comment) await this.store.addComment(this.repo.locator, n, comment);
    await this.store.update(this.repo.locator, n, { state: "closed", closedBy: BOT_NAME });
  }

  async deleteBranch(branch: string): Promise<void> {
    this.guard();
    assertOpsBranch(branch);
    const sha = await this.branchSha(branch);
    if (!sha) return;
    await this.g(["update-ref", "-d", `refs/heads/${branch}`, sha], { okCodes: [] }).catch(async (e) => {
      if (await this.branchSha(branch)) throw e; // someone moved it; deleted by someone else is fine
    });
  }

  async comment(n: number, body: string): Promise<void> {
    this.guard();
    const pr = await this.store.get(this.repo.locator, n);
    if (!pr) throw new GitProviderError("not_found", `PR #${n} not found`);
    await this.store.addComment(this.repo.locator, n, body.slice(0, 20_000));
  }
}
