// Driven ports for GitOps (owned by the core, implemented by adapters): a Git host (GitHub, a local repository; GitLab
// later) and a GitOps controller's sync status (Argo CD, or a clearly labelled simulation). Read and write are separate
// capabilities: a connection is read-only unless the user granted write, and only PR creation needs it.

export interface GitIdentityRef {
  name: string;
  email: string;
}

export interface RepoSummary {
  fullName: string;
  defaultBranch: string;
  private: boolean;
  url: string;
  description?: string | null;
}

export interface BranchSummary {
  name: string;
  sha: string;
  protected: boolean;
}

export interface TreeEntry {
  path: string;
  name: string;
  type: "file" | "dir";
  size: number | null;
}

export interface FileBlob {
  path: string;
  ref: string;
  /** Blob sha (for optimistic writes). */
  sha: string;
  size: number;
  /** null when the file is binary or over the read limit. */
  text: string | null;
  truncated: boolean;
}

export interface CommitSummary {
  sha: string;
  parents: string[];
  author: GitIdentityRef;
  committer: GitIdentityRef;
  authoredAtMs: number;
  committedAtMs: number;
  message: string;
  /** Changed files (with the status from the host), when the call returns them. */
  files?: { path: string; status: "added" | "modified" | "removed" | "renamed"; previousPath?: string }[];
  url?: string;
}

export interface PullRequestRef {
  number: number;
  url: string;
  state: "open" | "closed" | "merged";
  title: string;
  headBranch: string;
  baseBranch: string;
  headSha: string;
  mergedBy: string | null;
  mergedAtMs: number | null;
  mergeSha: string | null;
}

export interface CheckSummary {
  state: "pending" | "success" | "failure" | "none";
  checks: { name: string; status: string; conclusion: string | null; url?: string }[];
}

export interface Paged<T> {
  items: T[];
  hasMore: boolean;
}

export class GitAccessError extends Error {
  constructor(
    readonly status: 401 | 403 | 404 | 409 | 422 | 429 | 502,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface GitHost {
  readonly kind: "github" | "gitlab" | "local";
  /** Repositories the credential can see. */
  listRepositories(page: number, perPage: number): Promise<Paged<RepoSummary>>;
  getRepository(fullName: string): Promise<RepoSummary>;
  listBranches(fullName: string, page: number, perPage: number): Promise<Paged<BranchSummary>>;
  /** One directory level (paged), for browsing. */
  listDirectory(fullName: string, ref: string, dir: string, page: number, perPage: number): Promise<Paged<TreeEntry>>;
  /** Every file under `prefix` (bounded), for scanning. `truncated` when the bound or the host cut the listing. */
  listFiles(fullName: string, ref: string, opts: { prefix?: string; maxFiles: number }): Promise<{ files: { path: string; size: number }[]; truncated: boolean }>;
  readFile(fullName: string, ref: string, path: string, maxBytes: number): Promise<FileBlob | null>;
  listCommits(fullName: string, ref: string, opts: { path?: string; sinceMs?: number; untilMs?: number; page: number; perPage: number }): Promise<Paged<CommitSummary>>;
  /** One commit with its changed files. */
  getCommit(fullName: string, sha: string): Promise<CommitSummary>;
  /** The merged PR that brought a commit in, when the host knows it. */
  pullRequestForCommit(fullName: string, sha: string): Promise<PullRequestRef | null>;
  // ---- write (needs a write grant) ----
  createBranch(fullName: string, branch: string, fromSha: string): Promise<void>;
  /** Commits one file on a branch; `expectedBlobSha` makes it fail (409) if the file moved meanwhile. */
  commitFile(fullName: string, branch: string, path: string, content: string, message: string, expectedBlobSha: string | null, author?: GitIdentityRef): Promise<{ commitSha: string }>;
  openPullRequest(fullName: string, pr: { head: string; base: string; title: string; body: string }): Promise<PullRequestRef>;
  getPullRequest(fullName: string, number: number): Promise<PullRequestRef>;
  closePullRequest(fullName: string, number: number, comment?: string): Promise<void>;
  commentPullRequest(fullName: string, number: number, body: string): Promise<void>;
  /** Merges only if the head is still `expectedHeadSha`. */
  mergePullRequest(fullName: string, number: number, expectedHeadSha: string, message: string): Promise<{ mergeSha: string }>;
  checks(fullName: string, sha: string): Promise<CheckSummary>;
}

export interface SyncStatus {
  application: string;
  /** The Git revision the controller last applied. */
  revision: string | null;
  sync: "Synced" | "OutOfSync" | "Unknown";
  health: "Healthy" | "Progressing" | "Degraded" | "Missing" | "Suspended" | "Unknown";
  operation: "Succeeded" | "Running" | "Failed" | "Error" | "None";
  reconciledAtMs: number | null;
  message: string | null;
  /** True for the simulated controller: never presented as a real deployment. */
  simulated: boolean;
  source: string;
}

export interface GitOpsSyncPort {
  readonly simulated: boolean;
  status(application: string): Promise<SyncStatus>;
}
