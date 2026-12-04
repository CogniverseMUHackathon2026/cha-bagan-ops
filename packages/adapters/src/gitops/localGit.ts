// GitHost adapter over local bare repositories, through the `git` CLI (no library). Real Git: real commits, real
// history, real branches and merges. There is no forge, so pull requests are kept beside the repository
// (<repo>.git/cbo-pulls.json) and there is no CI provider (checks report "none"; the platform's own validation runs).
//
// Repositories live under GITOPS_LOCAL_ROOT as <owner>/<name>.git. Writes use plumbing on a private index
// (read-tree → update-index → write-tree → commit-tree → update-ref with the expected old value), so no working tree
// is touched and a concurrent change makes the write fail instead of being overwritten. Every git call is bounded in
// time and output size; names are validated so a request cannot escape the root.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const BRANCH = /^(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}(?<![./])$/;
const SHA = /^[0-9a-f]{7,40}$/;
const SAFE_PATH = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[^\0\n\r]{1,1024}$/;

export function assertFullName(fullName: string): [string, string] {
  const [owner, name, extra] = fullName.split("/");
  if (extra !== undefined || !owner || !name || !NAME.test(owner) || !NAME.test(name)) throw new GitAccessError(404, "REPOSITORY_NOT_FOUND", `No repository called ${fullName}`);
  return [owner, name.replace(/\.git$/, "")];
}
export const assertBranch = (b: string) => {
  if (!BRANCH.test(b)) throw new GitAccessError(422, "INVALID_BRANCH", `Invalid branch name ${JSON.stringify(b).slice(0, 80)}`);
  return b;
};
const assertRef = (r: string) => (SHA.test(r) ? r : assertBranch(r));
const assertPath = (p: string) => {
  if (p !== "" && !SAFE_PATH.test(p)) throw new GitAccessError(422, "INVALID_PATH", "Invalid file path");
  return p;
};

interface LocalPull {
  number: number;
  title: string;
  body: string;
  head: string;
  base: string;
  state: "open" | "closed" | "merged";
  mergedBy: string | null;
  mergedAtMs: number | null;
  mergeSha: string | null;
  comments: { atMs: number; body: string }[];
  createdAtMs: number;
}

const ZERO = "0".repeat(40);

export class LocalGitHost implements GitHost {
  readonly kind = "local" as const;
  constructor(
    private readonly root: string,
    private readonly opts: { timeoutMs?: number; maxOutputBytes?: number; committer?: GitIdentityRef; now?: () => number } = {},
  ) {}

  private dir(fullName: string): string {
    const [o, n] = assertFullName(fullName);
    const d = join(this.root, o, `${n}.git`);
    if (!existsSync(d)) throw new GitAccessError(404, "REPOSITORY_NOT_FOUND", `No repository called ${fullName}`);
    return d;
  }

  /** Runs git against a repository; rejects on a non-zero exit (unless allowed) or when bounds are exceeded. */
  git(gitDir: string, args: string[], o: { input?: string; env?: Record<string, string>; allowExit?: number[] } = {}): Promise<{ out: string; code: number }> {
    const max = this.opts.maxOutputBytes ?? 8 * 1024 * 1024;
    return new Promise((resolve, reject) => {
      const p = spawn("git", [`--git-dir=${gitDir}`, ...args], {
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C", ...o.env },
        windowsHide: true,
      });
      const chunks: Buffer[] = [];
      let size = 0;
      let err = "";
      const timer = setTimeout(() => {
        p.kill();
        reject(new GitAccessError(502, "GIT_TIMEOUT", `git ${args[0]} took longer than ${this.opts.timeoutMs ?? 20_000} ms`));
      }, this.opts.timeoutMs ?? 20_000);
      p.stdout.on("data", (c: Buffer) => {
        size += c.length;
        if (size > max) {
          p.kill();
          clearTimeout(timer);
          reject(new GitAccessError(502, "GIT_OUTPUT_LIMIT", `git ${args[0]} output exceeds ${max} bytes`));
        } else chunks.push(c);
      });
      p.stderr.on("data", (c: Buffer) => (err += c.toString("utf8").slice(0, 2000)));
      p.on("error", (e) => {
        clearTimeout(timer);
        reject(new GitAccessError(502, "GIT_UNAVAILABLE", `git could not run: ${e.message}`));
      });
      p.on("close", (code) => {
        clearTimeout(timer);
        const c = code ?? 1;
        if (c !== 0 && !(o.allowExit ?? []).includes(c)) reject(new GitAccessError(c === 128 ? 404 : 502, "GIT_FAILED", `git ${args[0]} failed: ${err.trim().split("\n")[0] ?? c}`));
        else resolve({ out: Buffer.concat(chunks).toString("utf8"), code: c });
      });
      if (o.input !== undefined) p.stdin.end(o.input);
      else p.stdin.end();
    });
  }

  async listRepositories(page: number, perPage: number): Promise<Paged<RepoSummary>> {
    const all: string[] = [];
    if (existsSync(this.root)) {
      for (const owner of readdirSync(this.root)) {
        const od = join(this.root, owner);
        if (!NAME.test(owner) || !statSync(od).isDirectory()) continue;
        for (const r of readdirSync(od)) if (r.endsWith(".git") && NAME.test(r.slice(0, -4))) all.push(`${owner}/${r.slice(0, -4)}`);
      }
    }
    all.sort();
    const slice = all.slice((page - 1) * perPage, page * perPage);
    return { items: await Promise.all(slice.map((f) => this.getRepository(f))), hasMore: all.length > page * perPage };
  }

  async getRepository(fullName: string): Promise<RepoSummary> {
    const d = this.dir(fullName);
    const head = await this.git(d, ["symbolic-ref", "--short", "HEAD"], { allowExit: [1, 128] });
    const desc = existsSync(join(d, "description")) ? readFileSync(join(d, "description"), "utf8").trim() : null;
    return { fullName, defaultBranch: head.out.trim() || "main", private: true, url: `file://${d.replace(/\\/g, "/")}`, description: desc && !desc.startsWith("Unnamed repository") ? desc : null };
  }

  async listBranches(fullName: string, page: number, perPage: number): Promise<Paged<BranchSummary>> {
    const { out } = await this.git(this.dir(fullName), ["for-each-ref", "refs/heads", "--format=%(refname:short)%09%(objectname)"]);
    const all = out.split("\n").filter(Boolean).map((l) => {
      const [name, sha] = l.split("\t");
      return { name, sha, protected: false };
    });
    return { items: all.slice((page - 1) * perPage, page * perPage), hasMore: all.length > page * perPage };
  }

  private parseLsTree(out: string): (TreeEntry & { sha: string })[] {
    return out
      .split("\0")
      .filter(Boolean)
      .map((l) => {
        const tab = l.indexOf("\t");
        const [, type, sha, size] = l.slice(0, tab).split(/\s+/);
        const path = l.slice(tab + 1);
        return { path, name: path.split("/").pop() ?? path, type: type === "tree" ? ("dir" as const) : ("file" as const), size: size === "-" ? null : Number(size), sha };
      });
  }

  async listDirectory(fullName: string, ref: string, dir: string, page: number, perPage: number): Promise<Paged<TreeEntry>> {
    const d = this.dir(fullName);
    const p = assertPath(dir.replace(/^\/+|\/+$/g, ""));
    const { out } = await this.git(d, ["ls-tree", "-l", "-z", assertRef(ref), ...(p ? [`${p}/`] : [])]);
    const all = this.parseLsTree(out).sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
    return { items: all.slice((page - 1) * perPage, page * perPage).map(({ sha: _s, ...e }) => e), hasMore: all.length > page * perPage };
  }

  async listFiles(fullName: string, ref: string, opts: { prefix?: string; maxFiles: number }) {
    const d = this.dir(fullName);
    const p = assertPath((opts.prefix ?? "").replace(/^\/+|\/+$/g, ""));
    const { out } = await this.git(d, ["ls-tree", "-r", "-l", "-z", assertRef(ref), ...(p ? [`${p}/`] : [])]);
    const all = this.parseLsTree(out).filter((e) => e.type === "file");
    return { files: all.slice(0, opts.maxFiles).map((e) => ({ path: e.path, size: e.size ?? 0 })), truncated: all.length > opts.maxFiles };
  }

  async readFile(fullName: string, ref: string, path: string, maxBytes: number): Promise<FileBlob | null> {
    const d = this.dir(fullName);
    const spec = `${assertRef(ref)}:${assertPath(path)}`;
    const sha = await this.git(d, ["rev-parse", "--verify", "--quiet", spec], { allowExit: [1, 128] });
    if (sha.code !== 0) return null;
    const size = Number((await this.git(d, ["cat-file", "-s", sha.out.trim()])).out.trim());
    if (size > maxBytes) return { path, ref, sha: sha.out.trim(), size, text: null, truncated: true };
    const { out } = await this.git(d, ["cat-file", "blob", sha.out.trim()]);
    return { path, ref, sha: sha.out.trim(), size, text: out.includes("\0") ? null : out, truncated: false };
  }

  private static FMT = ["%H", "%P", "%an", "%ae", "%cn", "%ce", "%at", "%ct", "%B"].join("%x1f") + "%x1e";

  private parseLog(out: string): CommitSummary[] {
    return out
      .split("\x1e")
      .map((s) => s.replace(/^\n+/, ""))
      .filter((s) => s.trim())
      .map((rec) => {
        const [sha, parents, an, ae, cn, ce, at, ct, ...body] = rec.split("\x1f");
        return {
          sha,
          parents: parents ? parents.split(" ").filter(Boolean) : [],
          author: { name: an, email: ae },
          committer: { name: cn, email: ce },
          authoredAtMs: Number(at) * 1000,
          committedAtMs: Number(ct) * 1000,
          message: body.join("\x1f").replace(/\n+$/, ""),
        };
      });
  }

  async listCommits(fullName: string, ref: string, o: { path?: string; sinceMs?: number; untilMs?: number; page: number; perPage: number }): Promise<Paged<CommitSummary>> {
    const d = this.dir(fullName);
    const args = ["log", `--format=${LocalGitHost.FMT}`, `--max-count=${o.perPage + 1}`, `--skip=${(o.page - 1) * o.perPage}`];
    if (o.sinceMs) args.push(`--since=${Math.floor(o.sinceMs / 1000)}`);
    if (o.untilMs) args.push(`--until=${Math.floor(o.untilMs / 1000)}`);
    args.push(assertRef(ref));
    if (o.path) args.push("--", assertPath(o.path));
    const items = this.parseLog((await this.git(d, args)).out);
    return { items: items.slice(0, o.perPage), hasMore: items.length > o.perPage };
  }

  async getCommit(fullName: string, sha: string): Promise<CommitSummary> {
    const d = this.dir(fullName);
    if (!SHA.test(sha)) throw new GitAccessError(422, "INVALID_SHA", "Invalid commit sha");
    const [c] = this.parseLog((await this.git(d, ["log", "-1", `--format=${LocalGitHost.FMT}`, sha])).out);
    if (!c) throw new GitAccessError(404, "COMMIT_NOT_FOUND", `No commit ${sha}`);
    const { out } = await this.git(d, ["diff-tree", "--no-commit-id", "-r", "-M", "--root", "--name-status", "-z", ...(c.parents.length > 1 ? [c.parents[0], c.sha] : [c.sha])]);
    const parts = out.split("\0").filter(Boolean);
    const files: NonNullable<CommitSummary["files"]> = [];
    for (let i = 0; i < parts.length; ) {
      const st = parts[i++];
      if (st.startsWith("R")) {
        const from = parts[i++];
        const to = parts[i++];
        files.push({ path: to, previousPath: from, status: "renamed" });
      } else {
        const p = parts[i++];
        files.push({ path: p, status: st === "A" ? "added" : st === "D" ? "removed" : "modified" });
      }
    }
    return { ...c, files };
  }

  // ---------------- pull requests (local, beside the repository) ----------------
  private pullsFile = (d: string) => join(d, "cbo-pulls.json");
  private readPulls(d: string): LocalPull[] {
    const f = this.pullsFile(d);
    return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as LocalPull[]) : [];
  }
  private writePulls(d: string, pulls: LocalPull[]) {
    const tmp = `${this.pullsFile(d)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(pulls, null, 2));
    renameSync(tmp, this.pullsFile(d));
  }
  private async toRef(d: string, fullName: string, p: LocalPull): Promise<PullRequestRef> {
    const head = await this.git(d, ["rev-parse", "--verify", "--quiet", `refs/heads/${p.head}`], { allowExit: [1, 128] });
    return {
      number: p.number,
      url: `local://${fullName}/pull/${p.number}`,
      state: p.state,
      title: p.title,
      headBranch: p.head,
      baseBranch: p.base,
      headSha: head.out.trim(),
      mergedBy: p.mergedBy,
      mergedAtMs: p.mergedAtMs,
      mergeSha: p.mergeSha,
    };
  }

  async pullRequestForCommit(fullName: string, sha: string): Promise<PullRequestRef | null> {
    const d = this.dir(fullName);
    const p = this.readPulls(d).find((x) => x.mergeSha && (x.mergeSha.startsWith(sha) || sha.startsWith(x.mergeSha)));
    if (p) return this.toRef(d, fullName, p);
    // A merge commit made outside the platform: "Merge pull request #N" with a Merged-By trailer.
    const c = await this.getCommit(fullName, sha).catch(() => null);
    const m = c && /Merge pull request #(\d+)/.exec(c.message);
    if (!c || !m) return null;
    const by = /^Merged-By:\s*(.+)$/m.exec(c.message)?.[1]?.trim() ?? c.committer.email;
    return { number: Number(m[1]), url: `local://${fullName}/pull/${m[1]}`, state: "merged", title: c.message.split("\n")[0], headBranch: "", baseBranch: "", headSha: c.parents[1] ?? "", mergedBy: by, mergedAtMs: c.committedAtMs, mergeSha: c.sha };
  }

  async createBranch(fullName: string, branch: string, fromSha: string): Promise<void> {
    const d = this.dir(fullName);
    if (!SHA.test(fromSha)) throw new GitAccessError(422, "INVALID_SHA", "Invalid base sha");
    const r = await this.git(d, ["update-ref", `refs/heads/${assertBranch(branch)}`, fromSha, ZERO], { allowExit: [128] });
    if (r.code !== 0) throw new GitAccessError(409, "BRANCH_EXISTS", `Branch ${branch} already exists`);
  }

  async commitFile(fullName: string, branch: string, path: string, content: string, message: string, expectedBlobSha: string | null, author?: GitIdentityRef): Promise<{ commitSha: string }> {
    const d = this.dir(fullName);
    assertBranch(branch);
    assertPath(path);
    const parent = (await this.git(d, ["rev-parse", "--verify", `refs/heads/${branch}`])).out.trim();
    const current = await this.git(d, ["rev-parse", "--verify", "--quiet", `${parent}:${path}`], { allowExit: [1, 128] });
    if ((current.code === 0 ? current.out.trim() : null) !== expectedBlobSha) {
      throw new GitAccessError(409, "FILE_CHANGED", `${path} changed on ${branch} since it was read; re-run the analysis`);
    }
    const tmp = mkdtempSync(join(tmpdir(), "cbo-idx-"));
    try {
      const env = { GIT_INDEX_FILE: join(tmp, "index") };
      await this.git(d, ["read-tree", parent], { env });
      const blob = (await this.git(d, ["hash-object", "-w", "--stdin"], { input: content })).out.trim();
      await this.git(d, ["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], { env });
      const tree = (await this.git(d, ["write-tree"], { env })).out.trim();
      const who = this.opts.committer ?? { name: "Cha-Bagan Ops", email: "gitops@cha-bagan-ops.local" };
      const a = author ?? who;
      const commit = (
        await this.git(d, ["commit-tree", tree, "-p", parent], {
          input: message,
          env: { GIT_AUTHOR_NAME: a.name, GIT_AUTHOR_EMAIL: a.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email },
        })
      ).out.trim();
      await this.git(d, ["update-ref", `refs/heads/${branch}`, commit, parent]);
      return { commitSha: commit };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  async openPullRequest(fullName: string, pr: { head: string; base: string; title: string; body: string }): Promise<PullRequestRef> {
    const d = this.dir(fullName);
    assertBranch(pr.head);
    assertBranch(pr.base);
    const pulls = this.readPulls(d);
    const existing = pulls.find((p) => p.head === pr.head && p.base === pr.base && p.state === "open");
    if (existing) return this.toRef(d, fullName, existing);
    const p: LocalPull = { number: (pulls.reduce((m, x) => Math.max(m, x.number), 0) || 0) + 1, title: pr.title, body: pr.body, head: pr.head, base: pr.base, state: "open", mergedBy: null, mergedAtMs: null, mergeSha: null, comments: [], createdAtMs: this.now() };
    this.writePulls(d, [...pulls, p]);
    return this.toRef(d, fullName, p);
  }

  private now = () => this.opts.now?.() ?? Date.now();

  async getPullRequest(fullName: string, number: number): Promise<PullRequestRef> {
    const d = this.dir(fullName);
    const p = this.readPulls(d).find((x) => x.number === number);
    if (!p) throw new GitAccessError(404, "PULL_REQUEST_NOT_FOUND", `No pull request #${number}`);
    return this.toRef(d, fullName, p);
  }

  private update(fullName: string, number: number, f: (p: LocalPull) => void) {
    const d = this.dir(fullName);
    const pulls = this.readPulls(d);
    const p = pulls.find((x) => x.number === number);
    if (!p) throw new GitAccessError(404, "PULL_REQUEST_NOT_FOUND", `No pull request #${number}`);
    f(p);
    this.writePulls(d, pulls);
  }

  async closePullRequest(fullName: string, number: number, comment?: string): Promise<void> {
    this.update(fullName, number, (p) => {
      if (p.state === "open") p.state = "closed";
      if (comment) p.comments.push({ atMs: this.now(), body: comment });
    });
  }

  async commentPullRequest(fullName: string, number: number, body: string): Promise<void> {
    this.update(fullName, number, (p) => p.comments.push({ atMs: this.now(), body }));
  }

  async mergePullRequest(fullName: string, number: number, expectedHeadSha: string, message: string): Promise<{ mergeSha: string }> {
    const d = this.dir(fullName);
    const p = this.readPulls(d).find((x) => x.number === number);
    if (!p) throw new GitAccessError(404, "PULL_REQUEST_NOT_FOUND", `No pull request #${number}`);
    if (p.state === "merged" && p.mergeSha) return { mergeSha: p.mergeSha };
    if (p.state !== "open") throw new GitAccessError(409, "PULL_REQUEST_CLOSED", `Pull request #${number} is ${p.state}`);
    const head = (await this.git(d, ["rev-parse", "--verify", `refs/heads/${p.head}`])).out.trim();
    if (head !== expectedHeadSha) throw new GitAccessError(409, "HEAD_MOVED", `The pull request head moved (${head.slice(0, 7)}, approved ${expectedHeadSha.slice(0, 7)}); approve again`);
    const base = (await this.git(d, ["rev-parse", "--verify", `refs/heads/${p.base}`])).out.trim();
    const mt = await this.git(d, ["merge-tree", "--write-tree", base, head], { allowExit: [1] });
    if (mt.code === 1) throw new GitAccessError(409, "MERGE_CONFLICT", `Pull request #${number} conflicts with ${p.base}`);
    const tree = mt.out.split("\n")[0].trim();
    const who = this.opts.committer ?? { name: "Cha-Bagan Ops", email: "gitops@cha-bagan-ops.local" };
    const commit = (
      await this.git(d, ["commit-tree", tree, "-p", base, "-p", head], {
        input: message,
        env: { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email },
      })
    ).out.trim();
    await this.git(d, ["update-ref", `refs/heads/${p.base}`, commit, base]);
    const by = /^Merged-By:\s*(.+)$/m.exec(message)?.[1]?.trim() ?? who.email;
    this.update(fullName, number, (x) => {
      x.state = "merged";
      x.mergeSha = commit;
      x.mergedBy = by;
      x.mergedAtMs = this.now();
    });
    return { mergeSha: commit };
  }

  async checks(): Promise<CheckSummary> {
    return { state: "none", checks: [] };
  }
}
