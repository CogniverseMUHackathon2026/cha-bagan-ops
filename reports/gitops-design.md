# Design: real GitOps remediation for CHA-BAGAN OPS AI

Nothing was modified; this is a read-only plan. I read the spec, the R11 core code, the remediation adapters, `commands.ts`/`service.ts`, the worker, migrations 002/008, and every demo-mesh runtime file. The core design choice: the GitOps work runs as its own state machine (a remediation sub-aggregate), with pure decisions in core and an imperative driver outside it. The incident lifecycle still moves only through its existing commands, so replay scenarios A–R and the current tests are untouched.

---

## 0. What exists today (findings)

**Where the PR/CI/sync is simulated:** `packages/adapters/src/remediation/gitPullRequest.ts`
- A "PR" is a row in `git_pull_requests` (migration `002_incidents.sql:166`).
- `openRevertPr` and `openForwardFixPr` (lines 220–253) insert that row.
- `runCi` (255–265) writes a hard-coded ci_log of yaml-lint, mesh-policy and server-side-dry-run. It fails only when `GIT_SIM_CI_FAIL=1`.
- `mergeAndSync` (267–283) invents a merge SHA (`randomBytes(4)`) and writes values into `SimulatedCluster` as `"gitops_sync"`.
- `gitRevertDryRun` (160–164) answers the conflict question from `RevertAnalysis` alone. No real git is involved.
- The detail text "PR #68 opened on revert/… in k8s-audit/payments" comes from line 292. `pr.repository` is the cause revision's repository, and for an uncommitted demo-mesh edit `changes.mjs asAudit` sets that to `k8s-audit/payments`. So the platform "opens a PR" in an audit log, which is not a Git repository.

**Who calls it:**
- `apps/web/src/server/incidents/commands.ts:835-855` builds the adapter. Step 5b (987–1070) runs the R11 conflict check. Step 6 (1120–1126) runs `apply`.
- Step 7 (1184–1235) dispatches `complete_execution` straight away, so the incident goes to VERIFYING before anything has merged or synced.
- With `ciDelayMs > 0` it writes an outbox row `git_pr.continue`, which `apps/worker/src/index.ts:103-140` (`runSagaStep`) handles. That handler records the event as `"saga_continued" as never`, a type cast around the closed event union.

**Live feed problem (the core issue):**
- On a LIVE incident, `recordLiveOrder` (commands.ts:1078–1102) also creates a `live_remediations` order, even for `channel: "git_pr"`.
- `demo-mesh/runtime/remediator.mjs` then rewrites the working-tree file directly.
- So for "GitOps" targets the real effect is an out-of-band write, and the PR is fiction. This is the "never mutate live directly" gap.

**GitOps ownership:**
- `collector.mjs:254-260` hard-codes `{controller:"demo-mesh-sync", repository:"demo-mesh/mesh", self_heal:false, managed_paths:[...], sync_window:null}`.
- No controller actually exists. `changes.mjs` treats the working tree as the cluster.

**Smaller findings:**
- Migration `006_*` is missing. The new migration should be `009` because `migrate()` applies files in name order.
- `ExecutionOutcome.status` is `"applied"|"failed"` (`core/remediation/idempotency.ts:20`). There is no "started asynchronously" outcome.
- `fold()` ignores unknown event types (`lifecycle/machine.ts:432` default branch), so adding one event type is safe.

**Spec anchors (`docs/problem-statement.txt`):**
| Lines | What they say |
|---|---|
| 77 | The controller continuously syncs the mesh repo |
| 157–177 | Decision 3: deliberate / reversible / "anything else going to fight us" |
| 167–169 | The self-heal fight |
| 181 | The platform engineer needs proof the change won't fight another controller |
| 250–257 | infra/mesh plus a self-heal controller that reverts within 30 s |
| 286 | Part I: config changes are simulated |
| 292–293 | A compliant local stand-in is accepted |
| 520–525 | R4: detect a fix another controller will revert, and name the controller |
| 533–544 | R5: idempotent, recorded, verified rather than assumed |
| 924–929 | Scenario G |
| 986 | Rollback uses the same code path as R5 |
| 992 | Alert 3: a self-healing controller reverts a platform action |
| 1104–1105 | FAQ: auto-revert rules |
| 1289, 1319 | Self-heal semantics |
| 1354 | Errata 9: Git holds the bad value; flap with growing self-heal backoff |
| 1356 | Errata 10: record commit, merge and sync times separately |
| 1358 | Errata 11: "30 s" holds for Argo CD, not Flux |
| 1388–1391 | R11: safety chain → revert PR → human approval and CI → sync confirmed → verify, each step compensable; field-level change; sync window; silent regression |
| 1393 | R12: cause removed vs symptom resolved |
| 1401 | R17: two instances; idempotency in the shared store |
| 1418 | Remediation needs a simulated-cluster adapter and a Git PR adapter |
| 1423 | Swap an adapter by configuration only |
| 1433 | Chain order |
| 1438 | Command + Saga |
| 1440 | Transactional outbox |
| 1453–1454 | Figure 10 |
| 1459 | `open_revert_pr` tool |
| 1468 | L1 for every R11 Git remediation |
| 1477 | An approval timeout escalates and never auto-approves |
| 1481 | PR text and commit messages are untrusted |
| 1483 | Tools: least privilege, no shell or raw cluster write, dry-run plus idempotency key |
| 1515 | Scenario M: cause removed, symptom persists |

---

## 1. Architecture overview

```
core (pure)                         adapters (I/O)                          apps
---------------------------------   -------------------------------------   ------------------------------
gitops/provider.ts  GitProvider ◄── git/localGitProvider.ts (git CLI, bare)  web: /api/gitops/** routes
gitops/machine.ts   decideGitOpsStep git/githubProvider.ts (REST, fetch DI)   web: server/gitops/*.ts
gitops/sync.ts      confirmSync      git/history.ts (git log → ConfigRevision) web: commands.ts branch
gitops/patch.ts     patchMeshObject  db/gitopsStore.ts + migration 009        worker: gitops loop
gitops/connection.ts validators      gitops/driver.ts (effects executor)      demo-mesh: gitops-controller.mjs
```

**Routing rule (backwards compatibility).** `routeFor(action)` returns `gitops` only when all of these hold:
- `action.channel === "git_pr"`
- an **enabled** connection exists whose `repositoryId === action.target.repository`
- `action.target.path` falls under the connection's `managedPaths`
- the run is a live feed, or `GITOPS_REPLAY=1` is set

Everything else keeps today's simulated adapter, byte for byte. `REMEDIATION_GIT_ADAPTER=simulated|real` forces the choice, which is the "swap by configuration" requirement (1423). Replay scenarios A–R use `infra/mesh`, and no connection exists for it, so they cannot change.

**Hard rule.** On the gitops route the platform never creates a `live_remediations` order. The test `gitops-never-live-order` enforces it.

---

## 2. GitProvider port and adapters

### 2a. Port: `packages/core/src/gitops/provider.ts` (types only, pure)

```ts
export type GitProviderKind = "local" | "github";
export interface RepoRef { provider: GitProviderKind; repositoryId: string; locator: string } // local: abs path of bare repo; github: "owner/name"
export interface GitFile { path: string; content: string; blobSha: string }
export interface CommitInfo { sha: string; parents: string[]; author: string; authorEmail: string; committer: string; committedAtMs: number; message: string }
export interface OpenPullRequestInput {
  base: string; baseSha: string; branch: string; title: string; body: string;
  files: { path: string; content: string; expectedBlobSha: string }[];
  commitMessage: string; author: { name: string; email: string }; idempotencyKey: string;
}
export interface PullRequestRef { number: number; url: string; branch: string; headSha: string; baseSha: string }
export interface PullRequestState {
  number: number; url: string; state: "open" | "closed" | "merged"; headSha: string; mergeable: boolean | null;
  mergeSha: string | null; mergedAtMs: number | null; mergedBy: string | null; mergedByKind: "human" | "bot" | null; closedBy: string | null;
}
export interface CheckResult {
  name: string; status: "queued" | "in_progress" | "completed";
  conclusion: "success" | "failure" | "neutral" | "cancelled" | "timed_out" | "action_required" | "skipped" | null;
  source: "local" | "check_run" | "status"; summary?: string; detailsUrl?: string; headSha: string;
}
export interface MergeResult { merged: boolean; mergeSha: string | null; reason?: "head_changed" | "not_mergeable" | "blocked" | "already_merged" | "transient"; detail: string }
export type ValidationCheckId = "git_cli" | "reachable" | "auth" | "repo_scope" | "branch_exists" | "read_contents" | "write_contents"
  | "pull_requests" | "checks_read" | "statuses_read" | "managed_paths_exist" | "least_privilege" | "path_allowlist";
export interface ConnectionValidation {
  ok: boolean; checkedAtMs: number;
  checks: { id: ValidationCheckId; ok: boolean; severity: "error" | "warning" | "info"; detail: string }[];
  headSha?: string; defaultBranch?: string; accessibleRepositories?: number; permissions?: Record<string, string>;
}
export interface GitProvider {
  readonly kind: GitProviderKind; readonly repo: RepoRef;
  validate(o: { branch: string; managedPaths: string[]; probeWrite?: boolean }): Promise<ConnectionValidation>;
  headOf(branch: string): Promise<string>;
  readFile(ref: string, path: string): Promise<GitFile | null>;
  log(ref: string, o: { path?: string; sinceSha?: string; limit?: number }): Promise<CommitInfo[]>;
  isAncestor(ancestorSha: string, descendantSha: string): Promise<boolean>;
  /** Real `git revert --no-commit <commit>` onto `onto`, in a throwaway worktree; no ref moves. GitHub: unsupported → null. */
  revertDryRun(commit: string, onto: string): Promise<{ clean: boolean; detail: string; conflictedPaths: string[] } | null>;
  openPullRequest(i: OpenPullRequestInput): Promise<PullRequestRef>;   // idempotent by branch + Ops-Idempotency-Key trailer
  findPullRequest(branch: string): Promise<PullRequestRef | null>;
  getPullRequest(n: number): Promise<PullRequestState>;
  requestChecks(pr: PullRequestRef): Promise<void>;                    // local: runs CI once per head SHA; github: no-op
  listChecks(headSha: string): Promise<CheckResult[]>;
  merge(n: number, o: { expectedHeadSha: string; method: "merge" | "squash"; commitTitle: string; commitMessage: string }): Promise<MergeResult>;
  closePullRequest(n: number, comment: string): Promise<void>;          // idempotent
  deleteBranch(branch: string): Promise<void>;                          // idempotent, refuses non-"ops/" branches
  comment(n: number, body: string): Promise<void>;
}
```

### 2b. LocalGitProvider: `packages/adapters/src/git/localGitProvider.ts` (with `gitCli.ts` and `localForgeStore.ts`)

This adapter is backed by a real bare repository.

**Where the repo may live.** It must sit under `GITOPS_LOCAL_ROOT`, which defaults to `<repo>/demo-mesh/.gitops`. The `path_allowlist` validation enforces this, so the API cannot point the platform at the main repo or any arbitrary path.

**How git is run.** Every call is `execFile("git", [...args], { cwd, timeout: 15_000, env: { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" } })` with `-c core.hooksPath=<empty dir>`, so no hooks run. Branch names and paths are validated by `core/gitops/connection.ts`:
- no leading `-`
- no `..`
- the branch must match `^ops/[a-z0-9._/-]+$`
- the path must be relative and inside the managed paths

**Opening a PR:**
1. Make a temp worktree from `baseSha` (`git worktree add --detach` into os.tmpdir).
2. Write the files after checking each file's `expectedBlobSha`.
3. Commit with author `cha-bagan-ops[bot] <ops@cha-bagan.local>` and trailers `Incident:`, `Action:`, `Ops-Idempotency-Key:`, `Reverts:` / `Forward-fix-of:`.
4. Create the branch with `git update-ref refs/heads/<branch> <sha> 0000000000000000000000000000000000000000`. This is create-only, which gives idempotency.

**PR records** live in Postgres table `local_forge_pull_requests` through the `LocalForgeStore` interface. Tests get an in-memory implementation. The PR number is a per-repo sequence, which is safe with two API instances (R17).

**CI** is real. `requestChecks` exports the PR head with `git archive` into a temp dir. It then runs `node <GITOPS_LOCAL_CI_SCRIPT default demo-mesh/ci/validate-mesh.mjs> <dir> --changed <files>` with a 60 s timeout and records `CheckResult{source:"local"}` keyed by `(number, headSha)`, so it is idempotent. The CI command comes from env only and never from the API, because a configurable command would be remote code execution.

**Merging:**
1. Check that the branch head equals `expectedHeadSha`, otherwise return `head_changed`.
2. Build `git merge --no-ff` in a temp worktree from the current base head.
3. Do a compare-and-swap with `git update-ref refs/heads/main <new> <oldBaseHead>`. If base moved, retry once with a fresh merge. A merge conflict returns `not_mergeable`.

**revertDryRun** runs a real `git revert --no-commit` in a throwaway worktree. It is the second R11 oracle, plugged into the existing optional `ConflictAwareGitPorts.dryRunRevert` (`revertConflict.ts:272`).

### 2c. GitHubProvider: `packages/adapters/src/git/githubProvider.ts` (with `githubAuth.ts`)

It is enabled only when `GITOPS_GITHUB_ENABLED=1` **and** an enabled connection exists. `fetch` is injected, wrapped in the existing breaker and retry budget (`adapters/src/resilience`). It talks only to the REST API; no CLI.

**Endpoints used:**
- `GET /repos/{o}/{r}` and `GET /branches/{b}`
- `GET /contents/{path}?ref=`
- git data API (`POST git/blobs`, `git/trees`, `git/commits`, `git/refs`) for an atomic multi-file commit
- `POST /pulls`; on 422 "already exists", `GET /pulls?head=o:branch`
- `GET /pulls/{n}` and `GET /pulls/{n}/reviews`
- `GET /commits/{sha}/check-runs` and `GET /commits/{sha}/status`
- `PUT /pulls/{n}/merge` with `sha: expectedHeadSha` (GitHub returns 409 when the head changed)
- `PATCH /pulls/{n}` with state closed
- `DELETE /git/refs/heads/{b}`

**Minimum permissions** (one repository only):
- Contents: read & write
- Pull requests: read & write
- Checks: read
- Commit statuses: read
- Metadata: read (implicit)

**Auth modes:**
1. **GitHub App (recommended, "provider flow").** Uses the manifest flow, which needs no CLI:
   - The platform generates a manifest with exactly the permissions above.
   - The user creates the App on github.com and installs it on the one repo.
   - The callback exchanges the code (`POST /app-manifests/{code}/conversions`).
   - The private key is stored AES-256-GCM-encrypted with `OPS_SECRET_KEY`. The flow is disabled when that variable is unset.
   - Installation tokens are minted per operation with `POST /app/installations/{id}/access_tokens` and `{repository_ids:[id], permissions:{contents:"write",pull_requests:"write",checks:"read",statuses:"read"}}`. That down-scopes every token to the one repo.
2. **Fine-grained PAT by reference.** The connection stores `credentialRef: "env:GITOPS_GITHUB_TOKEN"` and never the token itself.
   - The API refuses any body value matching `/^(ghp_|github_pat_|ghs_|gho_)/` with 422 `SECRET_IN_BODY`.
   - Validation warns `least_privilege` when `X-OAuth-Scopes` is present (a classic PAT) or when the token can reach more than one repo.
   - Write is probed only when `probe_write: true` is sent explicitly (create and delete `refs/heads/ops/permission-probe-<rand>`).

**Other notes:**
- No webhooks; state is polled, since there is no public URL.
- `revertDryRun` returns `null`. Conflict detection then uses core `analyseRevert` over real history built by `git/history.ts` from `log` plus `readFile` per commit, which yields the same same_field/same_block rule.
- **merge_mode `forge_human`:** the platform never merges. It waits for a human to merge on GitHub and records `mergedBy`. A Bot merger is flagged and escalated.

---

## 3. Data model: `packages/adapters/src/db/migrations/009_gitops.sql`

```sql
CREATE SEQUENCE IF NOT EXISTS gitops_connection_seq;
CREATE TABLE IF NOT EXISTS gitops_connections (
  id              TEXT PRIMARY KEY DEFAULT ('GRC-' || lpad(nextval('gitops_connection_seq')::text, 4, '0')),
  provider        TEXT NOT NULL CHECK (provider IN ('local','github')),
  repository_id   TEXT NOT NULL,              -- canonical id: equals ConfigRevision.repository and context.gitops.repository
  locator         TEXT NOT NULL,              -- local: bare repo abs path (under GITOPS_LOCAL_ROOT); github: owner/name
  target_branch   TEXT NOT NULL,
  managed_paths   TEXT[] NOT NULL CHECK (cardinality(managed_paths) > 0),
  controller      TEXT NOT NULL,              -- the controller expected to report sync (e.g. demo-mesh-sync)
  auth            JSONB NOT NULL DEFAULT '{"kind":"none"}',  -- {kind:none}|{kind:token_ref,ref:"env:X"}|{kind:github_app,appCredentialId,installationId}; never a secret
  merge_mode      TEXT NOT NULL DEFAULT 'platform' CHECK (merge_mode IN ('platform','forge_human')),
  required_checks TEXT[] NOT NULL DEFAULT '{}',
  ci_timeout_s    INT NOT NULL DEFAULT 600  CHECK (ci_timeout_s BETWEEN 30 AND 7200),
  sync_timeout_s  INT NOT NULL DEFAULT 300  CHECK (sync_timeout_s BETWEEN 30 AND 86400),
  enabled         BOOLEAN NOT NULL DEFAULT false,
  validation      JSONB NOT NULL,
  validated_at    TIMESTAMPTZ,
  created_by      TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  version         INT NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS gitops_connections_one_enabled ON gitops_connections (repository_id) WHERE enabled;

CREATE SEQUENCE IF NOT EXISTS gitops_remediation_seq;
CREATE TABLE IF NOT EXISTS gitops_remediations (
  id              TEXT PRIMARY KEY DEFAULT ('GRM-' || lpad(nextval('gitops_remediation_seq')::text, 6, '0')),
  connection_id   TEXT NOT NULL REFERENCES gitops_connections(id),
  incident_id     TEXT NOT NULL REFERENCES incidents(id),
  run_id          TEXT NOT NULL,
  plan_id         TEXT NOT NULL,
  action_id       TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,        -- the scoped execution key (`${incident}:${key}`)
  dedupe_key      TEXT NOT NULL,               -- incident + action args digest: one active PR per exact change
  args_digest     TEXT NOT NULL,
  diff_digest     TEXT NOT NULL,               -- digest(path, changes, baseSha): what a merge approval binds to (with head_sha)
  strategy        TEXT NOT NULL CHECK (strategy IN ('commit_revert','field_forward_fix','compensating')),
  compensates     TEXT REFERENCES gitops_remediations(id),
  cause_commit    TEXT,
  base_sha        TEXT NOT NULL,
  path            TEXT NOT NULL,
  object_ref      TEXT NOT NULL,
  changes         JSONB NOT NULL,              -- [{field, from, to}]
  branch          TEXT NOT NULL,
  pr              JSONB,                       -- PullRequestRef
  state           TEXT NOT NULL,
  state_since     TIMESTAMPTZ NOT NULL DEFAULT now(),
  ci              JSONB NOT NULL DEFAULT '{"status":"pending","checks":[]}',
  approval        JSONB,                       -- {decision, by, role, actorKind, headSha, diffDigest, atMs, reason}
  merge           JSONB,                       -- {sha, atMs, by, byKind}
  sync            JSONB,                       -- {controller, revision, syncedAtMs, fields:[{field,value}], confirmedAtMs}
  deadlines       JSONB NOT NULL DEFAULT '{}', -- {approvalBy, ciBy, ciMissingBy, syncWarnAt, syncBy}
  attempts        JSONB NOT NULL DEFAULT '{}', -- {open, merge, close, compensate}
  next_check_at   TIMESTAMPTZ,                 -- NULL: waiting for a human only, or terminal
  lease_owner     TEXT, lease_until TIMESTAMPTZ,
  last_error      TEXT,
  version         INT NOT NULL DEFAULT 1,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS gitops_remediations_active ON gitops_remediations (dedupe_key)
  WHERE state NOT IN ('verified','verification_failed','rejected','ci_failed','conflict','merge_blocked','closed_externally',
                      'cancelled','open_failed','compensated','compensation_failed');
CREATE INDEX IF NOT EXISTS gitops_remediations_due ON gitops_remediations (next_check_at) WHERE next_check_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS gitops_remediations_incident ON gitops_remediations (incident_id, created_at);

CREATE TABLE IF NOT EXISTS gitops_remediation_events (     -- append-only transition log of the sub-aggregate
  id BIGSERIAL PRIMARY KEY, remediation_id TEXT NOT NULL REFERENCES gitops_remediations(id), incident_id TEXT NOT NULL,
  seq INT NOT NULL, from_state TEXT, to_state TEXT NOT NULL, trigger TEXT NOT NULL, actor TEXT NOT NULL,
  detail TEXT NOT NULL, data JSONB NOT NULL DEFAULT '{}', at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (remediation_id, seq)
);

CREATE TABLE IF NOT EXISTS gitops_controller_status (
  controller TEXT NOT NULL, repository_id TEXT NOT NULL, branch TEXT NOT NULL,
  revision TEXT, synced_at TIMESTAMPTZ, reported_at TIMESTAMPTZ NOT NULL,
  kind TEXT NOT NULL, self_heal BOOLEAN NOT NULL, reconcile_interval_s INT NOT NULL,
  sync_window JSONB, health TEXT NOT NULL, drift JSONB NOT NULL DEFAULT '[]',
  PRIMARY KEY (controller, repository_id, branch)
);
CREATE TABLE IF NOT EXISTS gitops_sync_reports (
  id BIGSERIAL PRIMARY KEY, report_id TEXT NOT NULL, controller TEXT NOT NULL, repository_id TEXT NOT NULL, branch TEXT NOT NULL,
  revision TEXT NOT NULL, synced_at TIMESTAMPTZ NOT NULL, trigger TEXT NOT NULL,
  changed JSONB NOT NULL, objects JSONB NOT NULL, self_heal_reverts JSONB NOT NULL DEFAULT '[]',
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (controller, report_id)
);
CREATE INDEX IF NOT EXISTS gitops_sync_reports_lookup ON gitops_sync_reports (controller, repository_id, branch, synced_at);

CREATE TABLE IF NOT EXISTS local_forge_pull_requests (
  repo_locator TEXT NOT NULL, number INT NOT NULL, branch TEXT NOT NULL, base TEXT NOT NULL, base_sha TEXT NOT NULL,
  head_sha TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','merged','closed')),
  merge_sha TEXT, merged_by TEXT, checks JSONB NOT NULL DEFAULT '[]', idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (repo_locator, number), UNIQUE (repo_locator, branch)
);
CREATE TABLE IF NOT EXISTS github_app_credentials (
  id TEXT PRIMARY KEY, app_id BIGINT NOT NULL, slug TEXT NOT NULL, private_key_enc BYTEA NOT NULL, webhook_secret_enc BYTEA,
  created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS gitops_flow_states (state TEXT PRIMARY KEY, purpose TEXT NOT NULL, actor TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ);
```

The existing `git_pull_requests` and `live_remediations` tables are untouched.

---

## 4. The remediation PR state machine: `packages/core/src/gitops/machine.ts`

This is a functional core. `decideGitOpsStep(record, observation, policy)` returns the next record, a list of effects and transition events. It has no I/O.

| From | Trigger / observation | To | Effects | Deadline / timeout |
|---|---|---|---|---|
| (new) | execute on the gitops route: gate passed, analysis done, `patchMeshObject` at the head file OK | `opening` | `open_pr` | `attempts.open` ≤ 3, backoff 5/15/45 s on transient errors |
| `opening` | open ok | `awaiting_approval_and_ci` | `request_checks`, `notify(approval needed)`, incident event | approvalBy = now + `approvalTimeoutMinutes` (15); ciBy = now + ci_timeout; ciMissingBy = now + 5 min (github) |
| `opening` | non-transient failure, or budget exhausted | `open_failed` (T) | `escalate_incident` | — |
| `awaiting_approval_and_ci` | checks seen | same state; `ci.status` becomes running/passed/failed | — | — |
| `awaiting_approval_and_ci` | any required check fails, or ciBy passes | `ci_failed` (T) | `close_pr`, `delete_branch`, `escalate_incident` (compensation of open_pr) | — |
| `awaiting_approval_and_ci` | zero checks by ciMissingBy | `ci_failed` with reason `missing` (T) | same as above | "no CI" is never treated as green |
| `awaiting_approval_and_ci` | human approval (`applyMergeDecision`) bound to headSha and diffDigest | same state, approval set | — | — |
| `awaiting_approval_and_ci` | rejection | `rejected` (T) | `close_pr`, `delete_branch`, incident event (incident stays EXECUTING; the human escalates or re-plans) | — |
| `awaiting_approval_and_ci` | approvalBy passes with no decision | `approval_timeout` | `escalate_incident` (never auto-approves, 1477); the PR stays open for a human | — |
| `awaiting_approval_and_ci` | PR head ≠ approved head | approval cleared; still awaiting | `comment("head changed; re-approve")` | — |
| `awaiting_approval_and_ci` | PR closed or merged on the forge by someone else | `closed_externally` (T), or `merged` via the forge_human path | `escalate_incident` / continue | — |
| `awaiting_approval_and_ci` | approval present, CI passed, mergeMode platform | `merge_ready` | — | — |
| `merge_ready` | kill switch on or autonomy L0 | `merge_ready` (held) | incident event "merge held: kill switch" | re-checked every 30 s |
| `merge_ready` | otherwise | `merging` | `merge(expectedHeadSha)` | `attempts.merge` ≤ 3 (transient only) |
| `merging` | merged | `awaiting_sync` | `comment`, `notify` | syncWarnAt = mergedAt + 2×interval; syncBy = max(mergedAt, window.opensAt) + sync_timeout |
| `merging` | `head_changed` | back to `awaiting_approval_and_ci` (approval cleared) | — | — |
| `merging` | `not_mergeable` (base moved, conflict) | `conflict` (T) | `close_pr`, `delete_branch`, `escalate_incident` (re-plan; never resolve by hand) | — |
| `merging` | `blocked` (branch protection) | `merge_blocked` (T) | `escalate_incident` | — |
| `awaiting_sync` | `confirmSync` = window_closed | same state | deadline moved to opensAt + sync_timeout; `notify(fix_delayed)` | — |
| `awaiting_sync` | now > syncWarnAt and not confirmed | same state | `notify("sync delayed")`, once | — |
| `awaiting_sync` | controller stale beyond 3×interval, or now > syncBy | `sync_timeout` | `escalate_incident` with the last status, merge SHA and last revision. Then watched every 60 s for up to 1 h; a late sync records `synced_late` (audit only) | — |
| `awaiting_sync` | confirmed: merge SHA is an ancestor of the reported revision **and** the reported object fields equal every `change.to` | `synced` | `record_cluster_state`, `complete_execution(before, after)` (EXECUTING → VERIFYING) | regression watch until the verification verdict |
| `synced` | a later report sets a changed field ≠ fix (Flux re-apply, a later commit, a self-heal of something else) | `regressed` | `notify`, incident event; the next verification fails (`causeRemoved=false`) | — |
| `synced` | verification recovered | `verified` (T) | — | — |
| `synced` | verification not recovered (not keep_watching) | `verification_failed` (T) | propose compensation if the error rate is worse than before the change (below) | — |
| any non-terminal | human cancel | `cancelled` (T) | `close_pr`, `delete_branch` before merge; after merge, `propose_compensation` | — |
| post-merge failure (regressed, verification_failed with worse SLI, or human request) | — | `compensating`, on a **new** record with `strategy: compensating` and `compensates=<id>` | `open_pr` with `invertChanges(changes)`; it needs its own approval (L1) and is never auto-merged | follows the same state machine |
| (compensating record) | ends `verified` / `rejected` / … | original record becomes `compensated` or `compensation_failed` (T) | — | — |

(T) marks a terminal state.

**Other invariants:**
- Terminal states absorb every further observation.
- The record's `version` gives optimistic concurrency.
- Effects are idempotent at the provider (branch, PR, merge `expectedHeadSha`, close).
- The driver's lease (`SKIP LOCKED`, 60 s) prevents double execution across two workers or instances (R17).
- No step retries without limit: polling is bounded by deadlines and mutations by `attempts`.

**Compensating action when a revert is unsafe.** This is decided at plan and execute time, before any record exists, and keeps the existing behaviour:
- A conflicting `git revert` produces a field-level forward-fix (existing 5b flow, now backed by a real dry-run).
- If the conflict leaves no field change, or `analysis.decisions` is non-empty (a later commit changed the causing field itself), the response is escalate plus a proposed forward-fix with explicit values that needs a human decision. Nothing is forced.
- Emergency and human-recency holds stay as they are in the chain.

---

## 5. Sync confirmation and patching (core, pure)

`packages/core/src/gitops/sync.ts`:
```ts
export interface ControllerStatus { controller: string; repositoryId: string; branch: string; revision: string | null; syncedAtMs: number | null;
  reportedAtMs: number; kind: "argocd" | "flux" | "unknown"; selfHeal: boolean; reconcileIntervalSeconds: number;
  syncWindow: { open: boolean; reason?: string; opensAtMs?: number } | null; health: "healthy" | "degraded" | "error";
  drift: { objectRef: string; field: string; liveValue: string; gitValue: string }[] }
export interface ControllerSyncReport { reportId: string; controller: string; repositoryId: string; branch: string; revision: string; syncedAtMs: number;
  trigger: "new_revision" | "self_heal" | "interval";
  changed: { objectRef: string; path: string; field: string; from: string; to: string; commitSha: string }[];
  objects: { objectRef: string; path: string; fields: Record<string, string> }[];   // flattened state of every touched object
  selfHealReverts: { objectRef: string; field: string; liveValue: string; gitValue: string; revertedRevisionId?: string; author?: string }[] }
export type SyncVerdict =
  | { kind: "confirmed"; revision: string; syncedAtMs: number; fields: { field: string; value: string }[] }
  | { kind: "pending"; reason: "not_reported" | "older_revision" | "fields_not_applied" }
  | { kind: "window_closed"; opensAtMs?: number; reason?: string }
  | { kind: "controller_stale"; lastHeardMs: number | null }
  | { kind: "regressed"; field: string; value: string; revision: string; trigger: string };
export function confirmSync(i: { mergeSha: string; mergedAtMs: number; objectRef: string; changes: FieldChange[]; status: ControllerStatus | null;
  reports: ControllerSyncReport[]; ancestry: Record<string, boolean>; nowMs: number; staleAfterMs: number }): SyncVerdict;
export function detectRegression(i: { objectRef: string; changes: FieldChange[]; confirmed: { revision: string; syncedAtMs: number };
  reports: ControllerSyncReport[] }): Extract<SyncVerdict, { kind: "regressed" }> | null;
```

`packages/core/src/gitops/patch.ts`: same leaf rules as demo-mesh `flattenObject` and `remediator.leafPath`, ported to TS:
```ts
export interface FieldChange { field: string; from: string; to: string }
export type PatchResult = { ok: true; content: string; applied: FieldChange[] }
  | { ok: false; code: "INVALID_JSON" | "FIELD_MISMATCH" | "FIELD_NOT_FOUND" | "NO_CHANGE"; message: string; field?: string; actual?: string };
export function flattenMeshObject(obj: unknown): Record<string, string>;
export function patchMeshObject(content: string, changes: FieldChange[], opts?: { requireFrom?: boolean }): PatchResult; // keeps JSON types; "(absent)" deletes
export function invertChanges(changes: FieldChange[]): FieldChange[];
export function diffDigestOf(path: string, changes: FieldChange[], baseSha: string): string;   // via digestOf
```
JSON only in v1. YAML needs a `ManifestCodec` port in core, implemented in adapters with the `yaml` package; that is optional later work.

`packages/core/src/gitops/connection.ts`: `validateConnectionInput(raw)` (branch/path/locator rules, token-shaped value refusal) and `pathManaged(path, managedPaths)`.

Small core edits:
- `remediation/idempotency.ts:20` becomes `status: "applied" | "failed" | "accepted"`. Line 200 emits the new event `"remediation_started"` for accepted.
- `lifecycle/types.ts` adds `"remediation_started" | "gitops_remediation"` to `IncidentEventType`. `fold` ignores them.

---

## 6. Platform integration (incident lifecycle and safety gate)

**Lifecycle mapping.** No new lifecycle states.
- `PLANNING → (request_approval) → AWAITING_APPROVAL → (approve) → EXECUTING` is unchanged. This first approval authorises opening a PR on a branch; nothing reaches the cluster yet.
- The incident **stays EXECUTING** while the PR is open, through CI, the merge approval, the merge and the sync.
- The driver dispatches `complete_execution` only on `synced`. That sets `lastExecution.atMs` to the sync confirmation time, so `measuredSnapshots(ctx, l, execAt)` (commands.ts:1381) measures **fresh telemetry after the sync**. This is why PR/CI/sync success alone is never recovery.
- Failures dispatch the existing `escalate` (EXECUTING → ESCALATED).
- Closing still requires `record_verification` with recovered.

**`commands.ts` changes (WP4):**
1. After `gate0`, call `const route = await routeFor(ctx, l, action)`.
2. In 5b, on the gitops route, the conflict check uses `GitPullRequestRemediation` with `dryRunRevert` replaced by `provider.revertDryRun(cause, head)`. Same refusal and forward-fix payload as today. Before that, run `patchMeshObject(headFile, changes, {requireFrom:true})`. A `FIELD_MISMATCH` becomes the existing PRECONDITION_FAILED escalate path ("Git changed since the plan").
3. In step 6, `execute` for the gitops route:
   - `store.insertRemediation(newRemediationRecord(...), scopedKey, dedupeKey)`. A different key with the same digest while a remediation is active returns 409 `REMEDIATION_IN_FLIGHT {remediationId}`.
   - Run one inline `driveRemediation` step (opens the PR).
   - Return `{status:"accepted", detail:"PR #n opened …; awaiting approval and CI"}`.
   - `recordLiveOrder` is **skipped**.
4. In step 7, `accepted` appends only `gitops_remediation` and `remediation_started` events, with no `complete_execution`, and returns **202** `{gitopsRemediation:{id,state,pr}}`.
5. In `recordVerification`:
   - On the gitops route, `causeRemoved = rec.state in (synced, verified) && rec.sync.fields match && !regressed`.
   - Records not yet synced count as `pendingSync`, giving `keep_watching`. That is the existing rule at line 1349, extended.
   - On verdict, update the record (`verified` / `verification_failed`).

**`service.ts`:**
- `loadIncident` pre-loads the latest `ControllerStatus` for live feeds.
- `gitopsForGate` overlays `selfHeal`, `syncWindow`, `lastReconcileAtMs` and `kind` from it. Fresher than the 30 s snapshot, so `self_heal`, `sync_window` and `silent_regression` guards see the real controller.
- The incident view adds `gitopsRemediations`.

The safety chain is unchanged. `selfHealGuard` already passes git_pr and blocks live writes under self-heal. `syncWindowGuard` holds git_pr while the window is closed. `autonomyGuard` holds git_pr even at L3.

**Merge approval** (`applyMergeDecision`, the spec's "human approval and CI" step):
- Human only; the role must be `approverRoleFor(action)`; bound to `headSha + diffDigest`.
- The gate is re-run with the candidate grant, and the kill switch is checked.
- Agents cannot merge-approve, so the `open_revert_pr` tool (min L2) still only opens or dry-runs.
- Rejected alternative: reusing the action approval. The diff and head SHA do not exist yet when the action is approved, and Section 20's L2 requires approving the exact action and arguments.

**Ownership hardening.** This is optional and behind `GITOPS_INFER_OWNERSHIP=1`, live feeds only: infer `target.path`/`repository` from the latest revision of the same object, so a `mesh_runtime` action on a managed VirtualService is recognised as GitOps-owned. Today `selfHealGuard` passes it because `t.path` is unset (guards.ts:129).

**Audit, telemetry and notifications at every step:**
- Every transition is written to `gitops_remediation_events`, plus `ctx.audit.append({eventType:"gitops_<to_state>"})`, plus an incident event `gitops_remediation`.
- Each driver step gets a span (R13).
- `recordSelfHealRevert` is called when a sync report's `selfHealReverts` names the platform service account (alert 3, line 992).
- The Notifier fires for merge approval needed, sync delayed, escalation and late sync.

**Security:**
- PR bodies quote commit messages and PR text as untrusted (1481) and escape markdown.
- Review comments are never read as instructions.
- Branches are written only under `ops/`.
- The GitHub provider acts only on the connected repo.
- `merge_mode=platform` requires an explicit `allow_platform_merge: true` when a human with role `platform-engineer` or `engineering-manager` creates or patches the connection. All connection changes are audited.

---

## 7. API routes and payloads (WP4)

**Connections and providers:**

| Route | Body / query | Response |
|---|---|---|
| `GET /api/gitops/providers` | — | `[{kind:"local", available: gitCliFound, root: GITOPS_LOCAL_ROOT}, {kind:"github", available: GITOPS_GITHUB_ENABLED==="1", authModes:["github_app","token_ref"], appFlow: !!OPS_SECRET_KEY}]` |
| `POST /api/gitops/connections/validate` | `{provider, locator, repository_id, target_branch, managed_paths[], controller, auth, probe_write?}` | `200 ConnectionValidation` (nothing persisted) |
| `POST /api/gitops/connections` | same + `merge_mode?, required_checks?, ci_timeout_s?, sync_timeout_s?, enabled?, allow_platform_merge?, actor, role, reason` | `201 {connection}`, or `422 {validation}` when not ok. Audit `gitops_connection_created`. Roles: platform-engineer or engineering-manager; humans only |
| `GET /api/gitops/connections` | — | connections; secrets never shown; `auth` shows only kind and ref name |
| `GET /api/gitops/connections/{id}` | — | one connection |
| `PATCH /api/gitops/connections/{id}` | `{enabled?, target_branch?, managed_paths?, merge_mode?, required_checks?, …, expected_version, actor, role, reason}` | Revalidates, 409 on a version mismatch, audited |
| `DELETE /api/gitops/connections/{id}` | — | soft disable; refused with 409 while a non-terminal remediation uses it |
| `GET /api/gitops/github/app-manifest` | — | `{manifest, postUrl:"https://github.com/settings/apps/new?state=…"}` (state stored in `gitops_flow_states`) |
| `GET /api/gitops/github/callback?code&state` | — | exchanges the code, stores the encrypted key, redirects to the settings page |
| `GET /api/gitops/github/installations` | — | installations and repos, so the user can pick exactly one |

**Controller reporting** (Bearer `LIVE_INGEST_TOKEN`, reusing `liveAuth.ts`):

`POST /api/gitops/controllers/status`
```json
{ "controller": "demo-mesh-sync", "repository": "local/demo-mesh-mesh", "branch": "main",
  "kind": "argocd", "self_heal": true, "reconcile_interval_seconds": 10,
  "sync_window": { "open": true, "reason": null, "opens_at": null },
  "health": "healthy", "revision": "<40-hex>", "synced_at": "ISO", "drift": [],
  "report": { "report_id": "demo-mesh-sync:<rev>:<seq>", "trigger": "new_revision",
              "changed": [ {"object":"DestinationRule/ledger-service","path":"destinationrules/ledger-service.json","field":"trafficPolicy.connectionPool.tcp.maxConnections","from":"20","to":"200","commit":"<sha>"} ],
              "objects": [ {"object":"DestinationRule/ledger-service","path":"…","fields":{"…":"200"}} ],
              "self_heal_reverts": [] } }
```
- `report` is optional: a heartbeat sends status only.
- The response is `200 {accepted:true, duplicate:boolean, matchedConnection: id|null}`.
- It wakes due remediations by setting `next_check_at=now` for `awaiting_sync` records of that repo and branch.

`GET /api/gitops/controllers` returns statuses, with stale flags.

**Incident remediation PRs:**
- `GET /api/incidents/{id}/gitops` returns the records with their events timeline.
- `POST /api/incidents/{id}/gitops/{rid}/decision` with `{decision:"approve"|"reject", head_sha, actor, role, reason}`.
  - `200` on success.
  - `409 STALE_HEAD`, `NOT_AWAITING` or `DIFF_CHANGED`.
  - `403 ROLE_REQUIRED` or `HUMAN_REQUIRED`.
  - `409 GUARD_REFUSED` when the kill switch is on.
- `POST /api/incidents/{id}/gitops/{rid}/cancel` with `{actor, role, reason}`: before merge it closes the PR; after merge it proposes a compensating PR.
- `POST /api/incidents/{id}/actions` (existing): on the gitops route it returns **202** `{replayed:false, outcome:{status:"accepted",…}, gitopsRemediation:{id,state,pr:{number,url,branch,headSha}}}`. A replay returns 200 with the same record.

**UI:**
- `apps/web/src/app/settings/gitops/page.tsx`: provider picker, connect form, validation checklist, App manifest button, installation/repo picker, controller status table.
- Incident page card `GitOpsRemediationCard`: PR link, diff, a CI checks list, approve/reject (head SHA embedded), a step timeline (opened → CI → approved → merged → synced (controller, revision, commit/merge/sync times per errata 10) → verified), and delayed-sync, regression or timeout banners.
- `apps/web/AGENTS.md` warns this Next.js version breaks familiar conventions, so read `node_modules/next/dist/docs/` before writing routes or pages.

---

## 8. demo-mesh as a real GitOps controller (WP3)

**Default stays as it is.** Without `--gitops`, behaviour is byte-identical to today's working-tree mode.

**New flags on `start.mjs`:**
`--gitops <path|url>` (the bare repo, or any URL `git fetch` can read with the user's own credentials), `--gitops-branch main`, `--gitops-repo-id local/demo-mesh-mesh`, `--gitops-interval 10`, `--self-heal | --no-self-heal`, `--gitops-style argocd|flux`, `--sync-window-closed-for <s>` (for demos and tests), `--gitops-paused`.

**New `demo-mesh/gitops-init.mjs`:**
- Creates `demo-mesh/.gitops/mesh.git`, a bare repo seeded from `demo-mesh/mesh/**` at the repo root (`destinationrules/…`).
- Creates a work clone `demo-mesh/.gitops/work` where students edit, commit and push.
- Optional `--push-to <url>` uses the user's own git credentials. The platform never does this.
- `.gitignore` gets `.gitops/`.

**New `runtime/gitops-controller.mjs`, class `GitOpsController`:**
- **Mirror:** `git clone --mirror` into `.state/gitops/mirror.git`, then `git fetch --prune` every interval.
- **Live cluster:** a live directory, `.state/cluster/mesh/` (`ChangeWatcher.meshDir` in GitOps mode). This avoids dirtying the main repo. An out-of-band "kubectl edit" means editing a file there.
- **Reconcile on a new revision:** for each commit in `git rev-list --reverse --first-parent prev..rev` touching managed paths, compute per-commit field diffs. Write the final file contents atomically, after `changes.expectChange(abs, hash, {kind:"gitops_sync", revisions:[…]})`. Deletions prune. Those revisions are recorded as `source:"gitops"`, with:
  - `repository` = repoId, `path` = repo-relative path
  - full `commitSha`
  - `author` / `authorKind` (`[bot]` or the platform account means bot)
  - `mergedBy` = merge committer
  - `committedAtMs`, `mergedAtMs`, `syncedAtMs` kept separately (errata 10)
  - `isEmergency` from `^EMERGENCY-`

  Per-commit history matters because R11's `analyseRevert` needs the later commits.
- **Drift with self-heal on:** re-apply Git after a growing backoff of 5, 10, 20, 40 s, capped at 180 s (errata 9). Record a `gitops` revision authored by the controller (`authorKind:"bot"`, message `self-heal: re-applied <sha> over out-of-band change <CFG-…>`) and report it in `self_heal_reverts`. This reproduces scenario G for real (924–929), including the flap.
- **Argo style without self-heal:** leave the drift and report it in `drift`.
- **Flux style:** re-apply all files every interval whatever the self-heal flag. This gives a real silent regression of a live patch (errata 11, R11 1391).
- **Sync window closed:** no apply and no self-heal (Argo deny-window semantics). Report `sync_window:{open:false, opens_at}`.
- **Reporting:** after every reconcile, and as a heartbeat each interval, `POST /api/gitops/controllers/status` (payload above). Failures are retried quietly, like the publisher.

**Changes to existing demo-mesh files:**
- **`changes.mjs`:** constructor options `repositoryId` (replaces the hard-coded `"demo-mesh/mesh"` at line 457) and `gitopsMode`. `expectChange` accepts the `gitops_sync` attribution with precomputed revisions. New `asGitOps(rev, at)`. Working-tree mode keeps `originOf` and `checkHead`.
- **`collector.mjs`:** `context.gitops` comes from `controller.state()` (`kind`, `self_heal`, `reconcile_interval_seconds`, `last_reconcile_at`, `sync_window`, `sync_window_opens_at`, repository = repoId, managed_paths). `change_sources` adds `{source:"gitops", controller, reachable}`. The existing parser (`attribution/facts.ts:162-215`) already reads all of these fields.
- **`remediator.mjs`:** in GitOps mode it writes into the live directory (`meshFileOf` follows `meshDir`). As defence in depth, it refuses an order on a self-heal-managed object, reporting `failed` with "managed by demo-mesh-sync with self-heal; change Git instead". The platform should never send one.
- **`demo-mesh/ci/validate-mesh.mjs`** (owned by WP2, no dependencies):
  - checks JSON validity, kind/plural/`metadata.name` against the path, and policy bounds (maxConnections 1..100000, http1MaxPendingRequests ≥ 1, timeouts parse, retries 0..10, rate-limit tokens ≥ 1)
  - exits 0 or 1 with a JSON summary
  - `docs/gitops/validate-mesh.github-actions.yml` runs the same script on GitHub
- **Docs:** PROTOCOL.md gets a "GitOps mode" section (live dir, reconcile, status wire format). README gets a GitOps how-to.

---

## 9. Test plan

**Unit tests (core; no I/O):**
- `tests/core/gitops-machine.test.ts`:
  - every row of the §4 table
  - an approval timeout escalates and never approves
  - CI missing is not green
  - head changed clears the approval
  - the kill switch holds a merge
  - attempt budgets stop retries
  - terminal states absorb further observations
  - a compensating record needs approval
  - sync window moves the deadline
  - sync warn, then timeout
  - a late sync is audit-only
- `tests/core/gitops-sync.test.ts`: ancestry plus fields; older revision; stale controller; window closed; regression on a Flux re-apply; regression from a later commit.
- `tests/core/gitops-patch.test.ts`: number/boolean types kept; `http[0].timeout`; ConfigMap `data.KEY.with.dots`; `(absent)`; FIELD_MISMATCH; invert round-trip; diffDigest is stable.
- `tests/core/gitops-connection.test.ts`: branch and path injection; token-shaped values refused.
- Extend `tests/core/remediation.test.ts`: `executeOnce` with an `accepted` outcome, and its replay.
- `boundaries.test.ts` must stay green, with no `child_process` or `fetch` in `core/gitops`.

**Contract tests:**
- `tests/contracts/gitprovider.contract.ts`: a shared suite `runGitProviderContract(make)`.
- `tests/contracts/gitprovider.local.contract.test.ts`: real git on a temp bare repo (mkdtemp; skip with a reason if there is no git CLI). It covers:
  - validate fails on a missing branch or a path outside the root
  - open PR is idempotent (same branch, same PR)
  - the file content is patched
  - `requestChecks` runs the real `validate-mesh.mjs` and passes; a planted bad value fails
  - merge with a wrong expected head gives `head_changed`
  - the base moves with a conflicting edit, giving `not_mergeable`
  - CAS under a concurrent merge
  - `revertDryRun` is clean, and conflicts for a same-hunk later commit
  - `isAncestor`
  - close and delete are idempotent
  - a planted `pre-commit` hook never runs
  - non-`ops/` branch deletion is refused
- `tests/contracts/gitprovider.github.MOCKED.contract.test.ts`: the same suite against an in-memory fake of the REST endpoints via injected `fetch`. Every `describe` title starts with `[MOCKED GitHub API]`; global `fetch` is stubbed to throw so no real network call is possible. It covers: 422 "PR exists", then lookup; merge 409; check runs plus statuses merged; reviews' `mergedByKind`; App token request body down-scoped to one repo; classic PAT warning; raw-token refusal; breaker opens on 5xx.
- `tests/contracts/gitops-store.contract.test.ts` (Postgres): unique active dedupe key; `claimDue` with SKIP LOCKED and two workers; optimistic version conflict; duplicate sync report.

**Integration tests:**
- `tests/integration/gitops-loop.test.ts` (Postgres + git, in-process, no HTTP, no pods): temp bare repo, `GitOpsController` imported from demo-mesh pointing at a temp live dir with a 1 s interval, the platform command functions with an `IncidentCtx` built as in `tests/r11-wiring.test.ts`, and the driver with a test clock. It runs one loop per case:
  1. **Happy path:** commit a bad pool value; the controller syncs; ingest a crafted live run with the controller's revisions; attribute, plan, approve, execute (202); PR plus real CI; merge approval; merge; controller sync; `complete_execution`; verification from post-sync snapshots; `verified`; close.
  2. **R11 conflict:** a later same-block commit gives a real dry-run conflict, so the revert is refused, a forward-fix PR is opened, and later commits are preserved in the merged file.
  3. **Field-level:** only the causing fields change, and non-causing fields of the commit stay.
  4. **Ownership / self-heal:** a live_cluster action is refused naming `demo-mesh-sync`; an out-of-band live edit is reverted by self-heal and reported; alert 3 is counted.
  5. **Delayed sync:** window closed, so `awaiting_sync`; the window opens and it is `synced`. A paused controller gives `sync_timeout`, then ESCALATED, then a late sync recorded as audit only.
  6. **Silent regression:** Flux style, self-heal off; a live patch is held by `silent_regression`. Forced through the remediator, the next interval re-applies Git, `regressed` is observed, and verification is not recovered.
  7. **Compensation:** CI fail closes the PR, deletes the branch and escalates. Post-merge verification failure produces a compensating PR that is not merged without approval.
  8. **Idempotency:** a replayed execute key returns 202/200 with the same record. A different key with the same args gives 409 `REMEDIATION_IN_FLIGHT`. Kill the driver mid-merge and re-drive: exactly one merge commit.
  9. **`gitops-never-live-order`:** zero `live_remediations` rows for gitops-routed actions.
- `scripts/check-gitops-loop.ts` (`pnpm check:gitops`): the full stack (`pnpm dev` + `pnpm worker` + `pnpm mesh --gitops demo-mesh/.gitops/mesh.git --self-heal`), with `--case happy|conflict|self-heal|delayed-sync|silent-regression|compensation`, modelled on `check-live-loop.ts`, always restoring the repo at the end.

**Regression (must stay green):** `pnpm test`, `pnpm check`, `check:replay`, `scripts/check-r11-api.ts`, `tests/r11-wiring.test.ts`, `remediation.contract.test.ts`. Add `tests/gitops/routing.test.ts`: with no connection, a git_pr action on scenario A takes the simulated path, with the response shape snapshotted.

---

## 10. Work packages (parallel, minimal overlap)

**Day 0 (before anything else).** WP1 lands `core/gitops/provider.ts`, `machine.ts` (types plus a stub `decideGitOpsStep`), `sync.ts` (types), `patch.ts` (signatures) and the `index.ts` export. Every package codes against these files.

### WP1: Core domain (owner: packages/core)
- **Owns:**
  - `packages/core/src/gitops/{provider.ts, machine.ts, sync.ts, patch.ts, connection.ts, index.ts}`
  - edits to `packages/core/src/index.ts` (one export line), `remediation/idempotency.ts` (`accepted`), `lifecycle/types.ts` (two event types)
  - `tests/core/gitops-*.test.ts`
- **Exact contracts it publishes** (in addition to §2a, §5):
```ts
export type GitOpsState = "opening" | "awaiting_approval_and_ci" | "merge_ready" | "merging" | "awaiting_sync" | "synced" | "verified"
  | "regressed" | "verification_failed" | "rejected" | "ci_failed" | "conflict" | "merge_blocked" | "closed_externally"
  | "approval_timeout" | "sync_timeout" | "cancelled" | "open_failed" | "compensating" | "compensated" | "compensation_failed";
export const GITOPS_TERMINAL: readonly GitOpsState[];
export interface GitOpsApproval { decision: "approved" | "rejected"; by: string; role: string; actorKind: "human" | "agent" | "system"; headSha: string; diffDigest: string; atMs: number; reason?: string }
export interface GitOpsCi { status: "pending" | "running" | "passed" | "failed" | "missing"; checks: CheckResult[]; decidedAtMs?: number }
export interface GitOpsPolicy { approvalTimeoutMs: number; ciTimeoutMs: number; ciMissingAfterMs: number; syncTimeoutMs: number; syncWarnAfterMs: number;
  controllerStaleAfterMs: number; maxAttempts: number; backoffMs: readonly number[]; requiredChecks: string[]; approverRole: string; mergeMode: "platform" | "forge_human" }
export interface GitOpsRemediationRecord {
  id: string; incidentId: string; runId: string; planId: string; actionId: string; connectionId: string; repositoryId: string; targetBranch: string;
  controller: string; strategy: "commit_revert" | "field_forward_fix" | "compensating"; compensates: string | null; causeCommit: string | null;
  baseSha: string; path: string; objectRef: string; changes: FieldChange[]; argsDigest: string; diffDigest: string; branch: string;
  title: string; body: string; pr: PullRequestRef | null; state: GitOpsState; stateSinceMs: number; ci: GitOpsCi; approval: GitOpsApproval | null;
  merge: { sha: string; atMs: number; by: string | null; byKind: "human" | "bot" | null } | null;
  sync: { controller: string; revision: string; syncedAtMs: number; fields: { field: string; value: string }[]; confirmedAtMs: number } | null;
  attempts: Partial<Record<"open" | "merge" | "close" | "compensate", number>>;
  deadlines: { approvalBy?: number; ciBy?: number; ciMissingBy?: number; syncWarnAt?: number; syncBy?: number };
  lastError: string | null; createdAtMs: number; version: number;
}
export interface GitOpsObservation {
  nowMs: number; pr?: PullRequestState | null; checks?: CheckResult[]; controller?: ControllerStatus | null; reports?: ControllerSyncReport[];
  ancestry?: Record<string, boolean>; control: { killSwitch: boolean; autonomy: "L0" | "L1" | "L2" | "L3" };
  lastEffect?: { kind: GitOpsEffect["kind"]; ok: boolean; transient: boolean; detail: string; data?: Record<string, unknown> };
  verification?: { recovered: boolean; symptomResolved: boolean; causeRemoved: boolean; worseThanBefore?: boolean } | null;
}
export type GitOpsEffect =
  | { kind: "open_pr"; input: OpenPullRequestInput } | { kind: "request_checks" } | { kind: "merge"; expectedHeadSha: string }
  | { kind: "close_pr"; comment: string } | { kind: "delete_branch" } | { kind: "comment"; body: string }
  | { kind: "complete_execution"; before: string; after: string } | { kind: "escalate_incident"; reason: string; evidence: string[] }
  | { kind: "record_cluster_state"; fields: { field: string; value: string }[] }
  | { kind: "propose_compensation"; changes: FieldChange[]; reason: string }
  | { kind: "notify"; eventType: string; subject: string; body: string } | { kind: "self_heal_alert"; objectRef: string; controller: string };
export interface GitOpsStepEvent { from: GitOpsState | null; to: GitOpsState; trigger: string; actor: string; detail: string; data?: Record<string, unknown> }
export interface GitOpsDecision { record: GitOpsRemediationRecord; effects: GitOpsEffect[]; events: GitOpsStepEvent[]; nextCheckAtMs: number | null }
export function newRemediationRecord(i: Omit<GitOpsRemediationRecord, "id" | "pr" | "state" | "stateSinceMs" | "ci" | "approval" | "merge" | "sync" | "attempts" | "deadlines" | "lastError" | "version"> & { id: string }): GitOpsDecision; // → opening + open_pr effect
export function decideGitOpsStep(rec: GitOpsRemediationRecord, obs: GitOpsObservation, policy: GitOpsPolicy): GitOpsDecision;
export function applyMergeDecision(rec: GitOpsRemediationRecord, a: GitOpsApproval, policy: GitOpsPolicy, nowMs: number):
  { ok: true; decision: GitOpsDecision } | { ok: false; code: "NOT_AWAITING" | "STALE_HEAD" | "DIFF_CHANGED" | "WRONG_ROLE" | "NOT_HUMAN"; message: string };
export function cancelRemediation(rec: GitOpsRemediationRecord, by: string, reason: string, nowMs: number): GitOpsDecision;
export function policyFrom(conn: { ciTimeoutS: number; syncTimeoutS: number; requiredChecks: string[]; mergeMode: "platform" | "forge_human" },
  safety: { approvalTimeoutMinutes: number }, approverRole: string, reconcileIntervalSeconds: number): GitOpsPolicy;
```

### WP2: Adapters (providers, store, migration, driver, CI script)
- **Owns:**
  - `packages/adapters/src/git/{gitCli.ts, localGitProvider.ts, localForgeStore.ts, githubProvider.ts, githubAuth.ts, history.ts, factory.ts}`
  - `packages/adapters/src/db/gitopsStore.ts`, `db/migrations/009_gitops.sql`
  - `packages/adapters/src/gitops/driver.ts`
  - export lines in `packages/adapters/src/index.ts`
  - `demo-mesh/ci/validate-mesh.mjs`, `docs/gitops/validate-mesh.github-actions.yml`
  - `tests/contracts/gitprovider.*`, `tests/contracts/gitops-store.contract.test.ts`
- **Contracts it publishes:**
```ts
export type GitAuthRef = { kind: "none" } | { kind: "token_ref"; ref: string /* "env:NAME" */ } | { kind: "github_app"; appCredentialId: string; installationId: number };
export interface GitOpsConnection { id: string; provider: GitProviderKind; repositoryId: string; locator: string; targetBranch: string; managedPaths: string[];
  controller: string; auth: GitAuthRef; mergeMode: "platform" | "forge_human"; requiredChecks: string[]; ciTimeoutS: number; syncTimeoutS: number;
  enabled: boolean; validation: ConnectionValidation; validatedAt: string | null; createdBy: string; createdAt: string; updatedAt: string; version: number }
export type NewGitOpsConnection = Omit<GitOpsConnection, "id" | "createdAt" | "updatedAt" | "version" | "validatedAt">;
export class PgGitOpsStore {
  constructor(sql: Sql);
  createConnection(c: NewGitOpsConnection): Promise<GitOpsConnection>;
  updateConnection(id: string, patch: Partial<NewGitOpsConnection>, expectedVersion: number): Promise<GitOpsConnection>; // throws ConcurrencyError
  listConnections(): Promise<GitOpsConnection[]>; getConnection(id: string): Promise<GitOpsConnection | null>;
  enabledConnectionFor(repositoryId: string): Promise<GitOpsConnection | null>;
  insertRemediation(d: GitOpsDecision, idempotencyKey: string, dedupeKey: string): Promise<{ record: GitOpsRemediationRecord; created: boolean; conflictId?: string }>;
  getRemediation(id: string): Promise<GitOpsRemediationRecord | null>; byIdempotencyKey(key: string): Promise<GitOpsRemediationRecord | null>;
  forIncident(incidentId: string): Promise<GitOpsRemediationRecord[]>; events(remediationId: string): Promise<(GitOpsStepEvent & { seq: number; at: string })[]>;
  claimDue(workerId: string, limit: number, leaseMs: number): Promise<GitOpsRemediationRecord[]>;
  saveDecision(d: GitOpsDecision, expectedVersion: number, workerId?: string): Promise<GitOpsRemediationRecord>;  // record + events + next_check_at in one tx
  wake(filter: { remediationId?: string; repositoryId?: string; branch?: string; states?: GitOpsState[] }): Promise<number>;
  upsertControllerStatus(s: ControllerStatus): Promise<void>; appendSyncReport(r: ControllerSyncReport): Promise<{ duplicate: boolean }>;
  controllerStatus(controller: string, repositoryId: string, branch: string): Promise<ControllerStatus | null>;
  syncReportsSince(controller: string, repositoryId: string, branch: string, sinceMs: number): Promise<ControllerSyncReport[]>;
}
export function createGitProvider(conn: GitOpsConnection, deps: { sql: Sql; env: NodeJS.ProcessEnv; fetch?: typeof fetch; clock?: () => number }): Promise<GitProvider>;
export interface GitOpsIncidentHooks {
  completeExecution(rec: GitOpsRemediationRecord, before: string, after: string): Promise<void>;
  escalate(rec: GitOpsRemediationRecord, reason: string, evidence: string[]): Promise<void>;
  appendEvent(rec: GitOpsRemediationRecord, ev: GitOpsStepEvent): Promise<void>;
  recordClusterState(rec: GitOpsRemediationRecord, fields: { field: string; value: string }[]): Promise<void>;
  proposeCompensation(rec: GitOpsRemediationRecord, changes: FieldChange[], reason: string): Promise<void>;
}
export interface GitOpsDriverDeps { store: PgGitOpsStore; providerFor(c: GitOpsConnection): Promise<GitProvider>; hooks: GitOpsIncidentHooks;
  control(): Promise<{ killSwitch: boolean; autonomy: "L0" | "L1" | "L2" | "L3" }>; notifier: Notifier; audit: AuditStore; clock: Clock;
  policyFor(c: GitOpsConnection, r: GitOpsRemediationRecord): GitOpsPolicy; onSelfHealRevert?(objectRef: string, controller: string): void }
export function driveRemediation(rec: GitOpsRemediationRecord, deps: GitOpsDriverDeps, workerId: string): Promise<GitOpsRemediationRecord>; // observe → decide → effects → save (loops while effects produce new observations, max 5 iterations)
export function driveDue(deps: GitOpsDriverDeps, workerId: string, limit?: number): Promise<number>;
export function historyRevisions(p: GitProvider, ref: string, path: string, o: { repositoryId: string; limit?: number }): Promise<ConfigRevision[]>;
```

### WP3: demo-mesh GitOps controller
- **Owns:** `demo-mesh/runtime/gitops-controller.mjs` (new), `demo-mesh/gitops-init.mjs` (new), edits to `demo-mesh/runtime/{changes.mjs, collector.mjs, remediator.mjs}`, `demo-mesh/start.mjs`, `demo-mesh/runtime/PROTOCOL.md`, `demo-mesh/README.md`, `demo-mesh/.gitignore`, root `package.json` scripts (`mesh:gitops-init`, `check:gitops` entry only), `tests/demo-mesh/gitops-controller.test.ts` (temp bare repo, in-process controller, no platform).
- **Contract it emits:** the `POST /api/gitops/controllers/status` wire JSON (§7), mapping 1:1 onto `ControllerStatus` / `ControllerSyncReport`, plus `config_revisions` rows with `source:"gitops"` and the full-SHA rules (§8).
- **Exported for WP4's integration test:**
  - `export class GitOpsController { constructor(o: { source: string; branch: string; repoId: string; managedPaths: string[]; liveDir: string; stateDir: string; intervalS: number; selfHeal: boolean; style: "argocd" | "flux"; changes: ChangeWatcher; report?: (payload) => Promise<void>; log: (rec) => void; now?: () => number }); start(): Promise<void>; stop(): void; reconcileNow(): Promise<object>; setWindow(w: { open: boolean; opensAtMs?: number; reason?: string }): void; pause(p: boolean): void; state(): object }`

### WP4: Platform API, lifecycle integration, worker, UI
- **Owns:**
  - `apps/web/src/server/gitops/{route.ts, connections.ts, controllers.ts, remediations.ts, githubApp.ts, hooks.ts}`
  - `apps/web/src/app/api/gitops/**` and `apps/web/src/app/api/incidents/[id]/gitops/**`
  - edits to `apps/web/src/server/incidents/{commands.ts, service.ts, context.ts}` (`ctx.gitops: PgGitOpsStore`)
  - `apps/web/src/app/settings/gitops/page.tsx`, `apps/web/src/components/gitops-settings.tsx`, `apps/web/src/components/gitops-remediation.tsx`, a small insertion in `apps/web/src/app/incidents/[id]/page.tsx`, a nav link in `components/shell.tsx`
  - `apps/worker/src/gitops.ts` (driver loop every 5 s; `GitOpsIncidentHooks` via `PgIncidentStore` + `dispatchCommand`, mirroring `runSagaStep`) and the hook-in in `apps/worker/src/index.ts`
  - `scripts/check-gitops-loop.ts`, `docs/adr/0006-real-gitops-remediation.md` (extends ADR 0002), `tests/gitops/{routing,api}.test.ts`, `tests/integration/gitops-loop.test.ts`
- **Consumes:** the WP1 functions, the WP2 store/driver/factory and WP3's controller (integration test only).
- `export function routeFor(ctx: IncidentCtx, l: Loaded, a: ProposedAction): Promise<{ kind: "simulated" } | { kind: "gitops"; connection: GitOpsConnection } | { kind: "refused"; code: "PATH_NOT_MANAGED" | "CONNECTION_INVALID"; message: string }>`

**Overlap is limited to:**
- `packages/core/src/index.ts` and `packages/adapters/src/index.ts` (one export line each, owned by WP1 and WP2)
- root `package.json` (WP3 adds scripts; WP4 adds only `check:gitops` through WP3, by agreement)

**Sequencing:**
1. Day 0: contracts.
2. WP1, WP2 and WP3 in parallel.
3. WP4 in parallel from the contracts, with `tests/integration/gitops-loop.test.ts` merged last.

---

## 11. Risks and decisions to confirm with the user
- **Two approvals** (plan approval, then merge approval) is deliberate (§6). The UI should present them as one card.
- **EXECUTING lasts longer** (minutes to hours). Check that no dashboard treats a long EXECUTING as stuck; alert 2 ("worker stalls") should watch `gitops_remediations` age as well.
- **GitHub App needs `OPS_SECRET_KEY`.** Without it, only `token_ref` (an env var) is offered.
- **The worker becomes required** in GitOps mode. `/api/readyz` should report "gitops driver heartbeat stale".
- **YAML manifests** (`infra/mesh` style) are not in v1. The `ManifestCodec` port is the extension point.
- **Planner gap:** it proposes `git_pr` for `k8s_audit` causes, which is the origin of "PR … in k8s-audit/payments". In GitOps mode that cause is drift (Git already holds the good value). Self-heal, or a live restore to the Git value, is the right fix. Label it in the UI and leave the replay planner unchanged (scenario K).

### Critical Files for Implementation
- d:\CODING\MU-hackathon\apps\web\src\server\incidents\commands.ts
- d:\CODING\MU-hackathon\packages\adapters\src\remediation\gitPullRequest.ts
- d:\CODING\MU-hackathon\packages\core\src\remediation\revertConflict.ts
- d:\CODING\MU-hackathon\demo-mesh\runtime\changes.mjs
- d:\CODING\MU-hackathon\apps\worker\src\index.ts

Also: d:\CODING\MU-hackathon\packages\core\src\safety\guards.ts, d:\CODING\MU-hackathon\packages\core\src\remediation\driftPrediction.ts, d:\CODING\MU-hackathon\apps\web\src\server\incidents\service.ts, d:\CODING\MU-hackathon\demo-mesh\runtime\remediator.mjs, d:\CODING\MU-hackathon\demo-mesh\runtime\collector.mjs, d:\CODING\MU-hackathon\packages\adapters\src\db\migrations\008_live_remediations.sql, d:\CODING\MU-hackathon\docs\adr\0002-remediate-through-git-not-against-gitops.md.
