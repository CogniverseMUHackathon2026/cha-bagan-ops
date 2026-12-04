# GitOps integration

Connect a Git repository, browse it, analyse its Kubernetes/Istio configuration, correlate its history with an
incident's telemetry, and fix the cause through a reviewed pull request. This page covers setup, permissions, the API,
the database, local development, testing and deployment. Statuses use the report labels: IMPLEMENTED, SIMULATED,
MEASURED, PROPOSED, NOT IMPLEMENTED.

| Capability | Status |
|---|---|
| GitHub via OAuth App or fine-grained token (browse, history, branches, PRs, checks, merge) | IMPLEMENTED; not run against github.com in this environment (no credentials). The HTTP client is tested against a mocked API. |
| Local bare Git repositories (real `git`, PRs kept beside the repository) | IMPLEMENTED and tested end to end |
| GitLab | NOT IMPLEMENTED (the `GitHost` port is provider-neutral; nothing else is claimed) |
| Configuration analysis (Deployment, Service, ConfigMap, Gateway, DestinationRule, VirtualService, Helm values/Chart, Kustomize, Argo CD / Flux ownership, committed secrets) | IMPLEMENTED |
| Field-level history (author, committer, merger, human/bot/service account, emergency trailers) | IMPLEMENTED |
| Incident × repository attribution (existing R10 engine fed from Git history) | IMPLEMENTED |
| Recommendation with schema + evidence-id + value validation | IMPLEMENTED (rule-based producer; any LLM producer goes through the same validator) |
| PR saga: safety → branch + PR → admin approval → CI → merge → sync → verification | IMPLEMENTED |
| Argo CD sync status | IMPLEMENTED as an adapter; not run against a real Argo CD here |
| GitOps sync without Argo CD | SIMULATED, always labelled "SIMULATED" in the API and UI |
| Runtime verification of the symptom after a merge | Cause-removed IMPLEMENTED; symptom-resolved needs post-change telemetry (live adapter). With fixture replays it is reported as "not measured", never as recovered. |

## 1. Quick start (no GitHub account needed)

```bash
pnpm install
pnpm fixtures && pnpm fixtures:advanced          # if the fixtures are not generated yet
npx tsx scripts/gitops/make-demo-repo.ts         # real bare repos for scenarios A F G I J K L P Q under ./.gitops-repos
```

Add to `.env`:

```
GITOPS_LOCAL_ROOT=.gitops-repos
GITOPS_ENCRYPTION_KEY=<openssl rand -base64 32>
```

Then `pnpm db:up && pnpm dev`, sign in, open **GitOps → Connect Repository → Connect local**, choose
`kolapata/gitops-scenario-a`, then:

1. **Configuration Analysis**: pick the scenario A run, *Run scan*. The DestinationRule pool cut (200 → 20) is reported with its commit and the telemetry metric id.
2. **AI Recommendations**: pick the same run, *Analyse incident*. Expect `ATTRIBUTED`, cause `DestinationRule/ledger-service`, failing caller `payments-api`, patch `maxConnections 20→200`, `http1MaxPendingRequests 10→1024` (both values from the commit that changed them).
3. *Accept* → **Connect Repository → Grant write** → *Create fix branch + pull request*.
4. Sign in as an admin → **Pull Requests → Approval center** → *Approve* with a reason.
5. As the engineer: *Run CI checks* → *Merge* → *Check GitOps sync* (SIMULATED) → *Verify runtime*.

`--scenario X --force` rebuilds one repository. Pushing a demo repository to GitHub works too:
`git -C .gitops-repos/kolapata/gitops-scenario-a.git push <your-repo-url> main`.

## 2. GitHub setup

### Option A: OAuth App

1. GitHub → Settings → Developer settings → OAuth Apps → New.
2. Authorization callback URL: `http://localhost:3000/api/gitops/connect/github/callback` (your host in production).
3. Set `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_OAUTH_REDIRECT_URI` and `GITOPS_ENCRYPTION_KEY`.
4. **GitOps → Connect Repository → Connect with GitHub.**

OAuth flow: the server signs a state bound to the signed-in user, a random nonce (also set as an HttpOnly cookie
scoped to the callback path) and a 10-minute expiry. The callback refuses a state that does not match all three
(`OAUTH_STATE_INVALID`, recorded in the audit log). The code is exchanged server-side; the token is encrypted with
AES-256-GCM (key from `GITOPS_ENCRYPTION_KEY`, the user id bound as additional data) and never sent to the browser.

Scopes requested: `repo read:user`. GitHub OAuth Apps have no read-only scope for private repositories, so **read-only
is enforced by the platform**: every connection starts `access=read`, and the host factory refuses any write call
(`WRITE_NOT_GRANTED`) until the owner grants write on the Connect page. Write is used only to create the fix branch,
commit the patch, open/comment/close the PR and merge an approved PR. For a credential that is read-only at GitHub's
side too, use Option B.

### Option B: fine-grained personal access token (least privilege)

Create a fine-grained token for the chosen repositories with:

| Permission | Needed for |
|---|---|
| Metadata: read | always (GitHub requires it) |
| Contents: read | browse, scan, history |
| Pull requests: read | merger lookup for squash/rebase merges |
| Commit statuses / Checks: read | CI state of the fix PR |
| Contents: write + Pull requests: write | only if you want the platform to open and merge fix PRs |

Paste it on the Connect page. Disconnecting deletes the stored credential; revoke the token on GitHub yourself (the
platform cannot revoke a PAT). For OAuth connections, disconnect also calls GitHub's grant-revocation endpoint.

### Webhooks (optional)

Repository → Settings → Webhooks: payload URL `https://<host>/api/gitops/webhooks/github`, content type JSON, secret =
`GITHUB_WEBHOOK_SECRET`, events *push* and *pull request*. The endpoint verifies `X-Hub-Signature-256` (HMAC-SHA256 of
the raw body, constant-time compare) and refuses everything when no secret is configured. A verified delivery is
recorded as an audit event on every matching repository; it never triggers an action by itself.

### Argo CD (optional)

Set `ARGOCD_URL` and `ARGOCD_TOKEN` (a read-only account token: `applications, get`). The repository's Argo CD
application is detected from `Application` manifests in the repository during a scan (or set it with
`PATCH /api/gitops/repositories/{id}` `{"argoApplication": "..."}`). Without Argo CD the sync step uses the simulated
controller, which reports the branch head as applied after `GITOPS_SIM_SYNC_DELAY_MS` and labels every status
`simulated: true` with a message starting "SIMULATED". `GITOPS_SIM_SYNC_FAIL=1` makes it report a failed sync.

## 3. Environment

| Variable | Required | Meaning |
|---|---|---|
| `GITOPS_ENCRYPTION_KEY` | for GitHub | 32 bytes, base64 (`openssl rand -base64 32`). Without it no credential is stored (fail closed). Rotating it invalidates stored tokens (reconnect). |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | OAuth only | OAuth App credentials |
| `GITHUB_OAUTH_REDIRECT_URI` | OAuth only | default `http://localhost:3000/api/gitops/connect/github/callback` |
| `GITHUB_API_URL` | no | default `https://api.github.com` (GitHub Enterprise: `https://<host>/api/v3`) |
| `GITHUB_WEBHOOK_SECRET` | webhooks only | shared webhook secret |
| `GITOPS_LOCAL_ROOT` | local repos only | directory of `<owner>/<name>.git` bare repositories; unset = local provider disabled |
| `ARGOCD_URL`, `ARGOCD_TOKEN` | no | real sync status; unset = SIMULATED controller |
| `GITOPS_SIM_SYNC_DELAY_MS` | no | simulated controller delay (default 5000) |
| `GITOPS_SIM_SYNC_FAIL` | no | `1` = simulated sync failure |

## 4. Permissions inside the platform

| Action | Engineer | Admin |
|---|---|---|
| Connect / disconnect own Git accounts, grant or drop write | yes | yes |
| Browse, scan, read history of own repositories | yes | yes |
| Analyse an incident, accept / reject a recommendation | yes | yes |
| Create the fix branch + PR (needs the connection's write grant) | yes | yes |
| **Approve / reject / request changes on a fix PR** | **no (403)** | yes, with a reason; recorded with the patch digest |
| Run CI, merge an approved PR with green CI, check sync, verify, escalate, close | yes (own) | yes (own) |
| See the cross-user approval queue | no | yes (remediation metadata and patch; no repository browsing) |

Isolation: every connection, repository, scan, finding, analysis, recommendation, remediation and event row carries its
owner; every query filters on it; another owner's id is answered with 404 (no existence leak). The only cross-owner
read is the admin approval queue.

## 5. API

All endpoints are under `/api/gitops`, need a session (except the webhook), take and return JSON, and fail with
`{error, message, detail}`.

| Method | Path | Does |
|---|---|---|
| GET | `/overview` | counts from the store: connections, repositories, findings by severity, recommendations by status, PRs by state, approval queue size, provider and controller status |
| GET / POST | `/connections` | list; create (`{provider:"local"}` or `{provider:"github", token}`); `gitlab` → 501 |
| PATCH / DELETE | `/connections/{id}` | `{access:"read"|"write"}`; disconnect (deletes the credential, revokes OAuth grants) |
| GET | `/connections/{id}/remote-repositories?page&per_page` | repositories the credential can see |
| GET | `/connect/github` → `/connect/github/callback` | OAuth start and callback (browser redirects) |
| GET / POST | `/repositories` | list; add `{connectionId, fullName, branch?}` |
| GET / PATCH / DELETE | `/repositories/{id}` | detail + recent scans; `{branch, appRoots, serviceAccounts, argoApplication}`; remove (Git untouched) |
| GET | `/repositories/{id}/branches`, `/tree?ref&dir&page`, `/file?ref&path`, `/search?ref&q` | explorer (paged, size-limited, secrets redacted in previews) |
| GET | `/repositories/{id}/commits?ref&path&page`, `/commits/{sha}`, `/history?max_commits` | commits; one commit with field changes and unified diffs; field-level history |
| POST | `/repositories/{id}/scan` `{runId?}` | parse + analyse the branch (bounded); with a run, telemetry demand evidence is used |
| GET | `/repositories/{id}/scans`, `/scans/{id}?severity&category&path` | scans and findings |
| POST | `/repositories/{id}/analyze` `{runId}` | incident × repository analysis → validated recommendation |
| GET | `/analyses`, `/analyses/{id}`, `/recommendations`, `/recommendations/{id}` | results |
| POST | `/recommendations/{id}/decision` `{decision: accepted|rejected|changes_requested, reason}` | decision on the proposal |
| POST | `/recommendations/{id}/pull-request` `{idempotencyKey?}` (or `Idempotency-Key` header) | safety → conflicts → branch + commit + PR; idempotent |
| GET | `/pull-requests`, `/pull-requests/{id}` | remediations with steps, gate trace, CI, sync, verification, approvals, audit |
| POST | `/pull-requests/{id}/decision` `{decision: approve|reject|request_changes, reason, digest?}` | **admin only** |
| POST | `/pull-requests/{id}/checks`, `/merge`, `/sync`, `/verify` | saga steps (each refuses the wrong state with 409) |
| POST | `/pull-requests/{id}/escalate`, `/close` `{reason}` | stop (no automatic retry) / close the PR without merging |
| GET | `/approvals`, `/approvals/{id}` | admin approval queue |
| GET | `/audit?repository&remediation&limit` | the owner's GitOps audit events |
| POST | `/webhooks/github` | signature-verified webhook (public path) |

## 6. Database

Migration `packages/adapters/src/db/migrations/009_gitops.sql` (applied automatically at start):
`gitops_connections` (encrypted token, access, status, expiry), `gitops_repositories` (owner-scoped, unique per owner +
provider + name, settings JSON), `gitops_scans` + `gitops_findings`, `gitops_commits` (field changes cached per
immutable commit), `gitops_analyses`, `gitops_recommendations` (with validation errors and the decision),
`gitops_remediations` (saga state, optimistic `version`, unique `idempotency_key`), `gitops_approvals` (actor, role,
reason, patch digest), `gitops_events` (append-only audit). Store: `PgGitOpsStore`; tests use `MemoryGitOpsStore`.

## 7. Limits and guardrails

* Scan: at most 2,000 files, 512 KB per manifest, 24 MB and 60 s per scan; skipped files are listed with the reason.
* Preview: 256 KB; history: 200 commits; commit detail: 30 files. Git subprocesses run with a timeout and an output cap.
* Repository content is untrusted: it is parsed as data, never executed or passed to a shell. Commit messages and logs
  go through the instruction-injection detector; flags are shown on the recommendation and never acted on.
* Paths and refs are validated (no `..`, no absolute paths, no option-looking refs). YAML anchors, aliases and custom
  tags are reported as unsupported rather than expanded.
* The platform never writes to a cluster and never pushes to the default branch: the only write path is branch → PR →
  admin approval → green CI → merge with the expected head sha.
* Secret-looking values (keys named like secrets, PEM blocks, GitHub/GitLab/AWS/Slack tokens, JWTs) are redacted in
  previews, diffs, findings and history.

## 8. Testing

```bash
npx vitest run tests/gitops        # parser, analysis, guardrails, end-to-end saga on real local Git repos
pnpm test                          # whole suite (DB-backed files skip when Postgres is down)
```

`tests/gitops/saga-local.test.ts` builds real bare repositories from the scenario fixtures, scans them, runs the
incident analysis over their Git history and drives the PR saga through LocalGitHost (branch, commit, PR, approval, CI,
merge, simulated sync, verification, silent regression, CI failure, kill switch, emergency hold, read-only boundary).

## 9. Deployment notes

* Set `GITOPS_ENCRYPTION_KEY` from a secret manager; never commit it. Back it up: losing it means reconnecting every account.
* Serve over HTTPS so the OAuth nonce cookie is `Secure`; register the production callback URL on the OAuth App.
* Put `GITOPS_LOCAL_ROOT` only on hosts where local repositories are intended (demo, air-gapped mirrors).
* Run a read-only Argo CD account for `ARGOCD_TOKEN`.
