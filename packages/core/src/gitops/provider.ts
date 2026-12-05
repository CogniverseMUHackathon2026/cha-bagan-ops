// GitProvider port (R11, spec 1418/1423): the only way the platform touches a Git forge. Types only, no I/O.
// Adapters (packages/adapters/src/git/*) implement it against a local bare repository or the GitHub REST API.

export type GitProviderKind = "local" | "github";

/** local: absolute path of the bare repo (under GITOPS_LOCAL_ROOT); github: "owner/name". */
export interface RepoRef {
  provider: GitProviderKind;
  repositoryId: string;
  locator: string;
}

export interface GitFile {
  path: string;
  content: string;
  blobSha: string;
}

export interface CommitInfo {
  sha: string;
  parents: string[];
  author: string;
  authorEmail: string;
  committer: string;
  committedAtMs: number;
  message: string;
}

export interface OpenPullRequestInput {
  base: string;
  baseSha: string;
  branch: string;
  title: string;
  body: string;
  files: { path: string; content: string; expectedBlobSha: string }[];
  commitMessage: string;
  author: { name: string; email: string };
  idempotencyKey: string;
}

export interface PullRequestRef {
  number: number;
  url: string;
  branch: string;
  headSha: string;
  baseSha: string;
}

export interface PullRequestState {
  number: number;
  url: string;
  state: "open" | "closed" | "merged";
  headSha: string;
  mergeable: boolean | null;
  mergeSha: string | null;
  mergedAtMs: number | null;
  mergedBy: string | null;
  mergedByKind: "human" | "bot" | null;
  closedBy: string | null;
}

export interface CheckResult {
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: "success" | "failure" | "neutral" | "cancelled" | "timed_out" | "action_required" | "skipped" | null;
  source: "local" | "check_run" | "status";
  summary?: string;
  detailsUrl?: string;
  headSha: string;
}

export interface MergeResult {
  merged: boolean;
  mergeSha: string | null;
  reason?: "head_changed" | "not_mergeable" | "blocked" | "already_merged" | "transient";
  detail: string;
}

export type ValidationCheckId =
  | "git_cli"
  | "reachable"
  | "auth"
  | "repo_scope"
  | "branch_exists"
  | "read_contents"
  | "write_contents"
  | "pull_requests"
  | "checks_read"
  | "statuses_read"
  | "managed_paths_exist"
  | "least_privilege"
  | "path_allowlist";

export interface ConnectionValidation {
  ok: boolean;
  checkedAtMs: number;
  checks: { id: ValidationCheckId; ok: boolean; severity: "error" | "warning" | "info"; detail: string }[];
  headSha?: string;
  defaultBranch?: string;
  accessibleRepositories?: number;
  permissions?: Record<string, string>;
}

export interface GitProvider {
  readonly kind: GitProviderKind;
  readonly repo: RepoRef;
  validate(o: { branch: string; managedPaths: string[]; probeWrite?: boolean }): Promise<ConnectionValidation>;
  headOf(branch: string): Promise<string>;
  readFile(ref: string, path: string): Promise<GitFile | null>;
  log(ref: string, o: { path?: string; sinceSha?: string; limit?: number }): Promise<CommitInfo[]>;
  isAncestor(ancestorSha: string, descendantSha: string): Promise<boolean>;
  /** Real `git revert --no-commit <commit>` onto `onto`, in a throwaway worktree; no ref moves. GitHub: unsupported → null. */
  revertDryRun(commit: string, onto: string): Promise<{ clean: boolean; detail: string; conflictedPaths: string[] } | null>;
  /** Idempotent by branch + Ops-Idempotency-Key trailer. */
  openPullRequest(i: OpenPullRequestInput): Promise<PullRequestRef>;
  findPullRequest(branch: string): Promise<PullRequestRef | null>;
  getPullRequest(n: number): Promise<PullRequestState>;
  /** local: runs CI once per head SHA; github: no-op. */
  requestChecks(pr: PullRequestRef): Promise<void>;
  listChecks(headSha: string): Promise<CheckResult[]>;
  merge(
    n: number,
    o: { expectedHeadSha: string; method: "merge" | "squash"; commitTitle: string; commitMessage: string },
  ): Promise<MergeResult>;
  /** Idempotent. */
  closePullRequest(n: number, comment: string): Promise<void>;
  /** Idempotent; refuses non-"ops/" branches. */
  deleteBranch(branch: string): Promise<void>;
  comment(n: number, body: string): Promise<void>;
}
