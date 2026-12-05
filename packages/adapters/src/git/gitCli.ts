// Thin, safe wrapper around the git CLI (reports/gitops-design.md §2b). Every call is execFile (never a shell) with a
// timeout, a scrubbed environment (no system/global config, no terminal prompts, no credential helpers), and hooks
// pointed at an empty directory, so nothing in the repository can run code on the platform host. Arguments that come
// from data (refs, paths) are validated here before they reach git, and refs are separated from paths by "--".

import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isOpsBranch, isSafeBranchName, isSafeRepoPath } from "@ops/core";

export const ZERO_SHA = "0000000000000000000000000000000000000000";
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export class GitError extends Error {
  constructor(
    message: string,
    readonly args: string[],
    readonly exitCode: number | null,
    readonly stderr: string,
    /** True when retrying may help (timeout, a lock held by a concurrent git process). */
    readonly transient: boolean,
  ) {
    super(message);
    this.name = "GitError";
  }
}

export class GitUnsafeInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitUnsafeInputError";
  }
}

export interface GitRunOptions {
  /** Working directory (a work tree); omit when `gitDir` names a bare repository. */
  cwd?: string;
  /** --git-dir for a bare repository. */
  gitDir?: string;
  /** --work-tree, used with gitDir for a detached checkout. */
  workTree?: string;
  timeoutMs?: number;
  /** Written to stdin. */
  input?: string;
  /** Extra environment (author/committer identity, GIT_INDEX_FILE). */
  env?: Record<string, string>;
  /** Exit codes that are not errors (e.g. 1 for merge-tree conflicts, merge-base --is-ancestor). */
  okCodes?: number[];
}

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

const TRANSIENT = /index\.lock|cannot lock ref|unable to create .*\.lock|Another git process|resource temporarily unavailable/i;

// ---------------------------------------------------------------- input validation (defence in depth; core validates too)

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
export function isSha(v: string): boolean {
  return SHA_RE.test(v);
}
export function assertSha(v: string, what = "sha"): string {
  if (!isSha(v)) throw new GitUnsafeInputError(`${what} must be a full hex object id`);
  return v;
}

/** A branch name the platform may read (core isSafeBranchName: no leading "-", no "..", no "@{", no control chars). */
export function assertBranchName(b: string): string {
  if (!isSafeBranchName(b)) throw new GitUnsafeInputError(`unsafe branch name ${JSON.stringify(String(b).slice(0, 80))}`);
  return b;
}

/** A branch the platform may write or delete: only under ops/ (core isOpsBranch). */
export function assertOpsBranch(b: string): string {
  if (!isOpsBranch(b)) throw new GitUnsafeInputError(`the platform writes only branches under ops/ (got ${JSON.stringify(String(b).slice(0, 80))})`);
  return b;
}

/** A ref the platform may read: a full sha or a branch name. */
export function assertRef(r: string): string {
  return isSha(r) ? r : assertBranchName(r);
}

/** A repository-relative file path (core isSafeRepoPath), never inside a .git directory and without a trailing "/". */
export function assertRelPath(p: string): string {
  if (!isSafeRepoPath(p) || p.endsWith("/") || p.split("/").some((s) => s.toLowerCase() === ".git") || /[*?"<>|]/.test(p))
    throw new GitUnsafeInputError(`unsafe path ${JSON.stringify(String(p).slice(0, 120))}`);
  return p;
}

// ---------------------------------------------------------------- the runner

export interface GitCliOptions {
  gitBin?: string;
  defaultTimeoutMs?: number;
  /** Directory for the empty hooks dir and empty global config; defaults to a private temp dir. */
  sandboxDir?: string;
}

export class GitCli {
  readonly gitBin: string;
  readonly defaultTimeoutMs: number;
  private readonly hooksDir: string;
  private readonly emptyConfig: string;

  constructor(o: GitCliOptions = {}) {
    this.gitBin = o.gitBin ?? "git";
    this.defaultTimeoutMs = o.defaultTimeoutMs ?? 15_000;
    const sandbox = o.sandboxDir ?? mkdtempSync(join(tmpdir(), "ops-git-sandbox-"));
    this.hooksDir = join(sandbox, "no-hooks");
    mkdirSync(this.hooksDir, { recursive: true });
    this.emptyConfig = join(sandbox, "empty.gitconfig");
    writeFileSync(this.emptyConfig, "");
  }

  /** The environment for every git process: inherited PATH and OS basics only, plus the hardening variables. */
  private env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const keep = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "windir", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG", "LC_ALL"];
    const env = {} as NodeJS.ProcessEnv; // cast: Next's types make NODE_ENV required on ProcessEnv
    for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
    return {
      ...env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: this.emptyConfig,
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
      GCM_INTERACTIVE: "never",
      GIT_OPTIONAL_LOCKS: "0",
      LC_ALL: "C",
      ...extra,
    };
  }

  /** Hardening flags placed before the subcommand on every call. */
  private baseArgs(o: GitRunOptions): string[] {
    const a = [
      "-c", `core.hooksPath=${this.hooksDir}`,
      "-c", "core.autocrlf=false",
      "-c", "core.safecrlf=false",
      "-c", "core.fsmonitor=false",
      "-c", "commit.gpgsign=false",
      "-c", "tag.gpgsign=false",
      "-c", "credential.helper=",
      "-c", "gc.auto=0",
    ];
    if (o.gitDir) a.push(`--git-dir=${o.gitDir}`);
    if (o.workTree) a.push(`--work-tree=${o.workTree}`);
    return a;
  }

  run(args: string[], o: GitRunOptions = {}): Promise<GitResult> {
    const full = [...this.baseArgs(o), ...args];
    const timeout = o.timeoutMs ?? this.defaultTimeoutMs;
    return new Promise<GitResult>((resolveRun, reject) => {
      const child = execFile(
        this.gitBin,
        full,
        { cwd: o.cwd, timeout, env: this.env(o.env), maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: "utf8", shell: false },
        (error, stdout, stderr) => {
          const out = String(stdout ?? "");
          const errText = String(stderr ?? "");
          if (!error) return resolveRun({ stdout: out, stderr: errText, code: 0 });
          const e = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string };
          if (e.code === "ENOENT") return reject(new GitError(`git CLI not found (${this.gitBin})`, args, null, "", false));
          if (e.killed || e.signal === "SIGTERM")
            return reject(new GitError(`git ${args[0]} timed out after ${timeout} ms`, args, null, errText, true));
          const code = typeof e.code === "number" ? e.code : -1;
          if (o.okCodes?.includes(code)) return resolveRun({ stdout: out, stderr: errText, code });
          const first = errText.trim().split(/\r?\n/).slice(-3).join(" | ").slice(0, 400);
          reject(new GitError(`git ${args[0]} failed (exit ${code}): ${first}`, args, code, errText, TRANSIENT.test(errText)));
        },
      );
      if (o.input !== undefined) {
        child.stdin?.on("error", () => {});
        child.stdin?.end(o.input);
      }
    });
  }

  /** stdout trimmed of the final newline. */
  async out(args: string[], o: GitRunOptions = {}): Promise<string> {
    return (await this.run(args, o)).stdout.replace(/\r?\n$/, "");
  }

  /** `git --version`, or null when git is not installed. */
  async version(): Promise<string | null> {
    try {
      return (await this.out(["--version"], { timeoutMs: 5_000 })).trim();
    } catch {
      return null;
    }
  }
}

/** A temp directory removed by the returned function (best effort; Windows may hold a handle briefly). */
export function tempDir(prefix: string): { path: string; remove(): void } {
  const path = mkdtempSync(join(tmpdir(), prefix));
  return {
    path,
    remove() {
      try {
        rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        /* leftover temp dir; harmless */
      }
    },
  };
}
