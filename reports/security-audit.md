# GitOps integration: security audit

Scope: the code added for GitOps (`packages/core/src/gitops`, `packages/adapters/src/gitops`,
`packages/adapters/src/db/gitopsStore.ts`, migration 009, `apps/web/src/server/gitops`, `/api/gitops`, `/gitops`
pages, the proxy change). Date 2026-12-05. Each item states how it is enforced and how it was checked.

## Spec requirements

| Requirement | Enforcement | Checked by |
|---|---|---|
| Never expose access tokens in frontend code | Tokens live only server-side: encrypted in `gitops_connections.token_ciphertext`; `publicConnection()` strips the column from every API response; the OAuth code exchange happens on the server; the browser only follows redirects | guardrails test (`publicConnection` has no ciphertext); code review of every route returning a connection |
| Store tokens securely; encrypt stored credentials | AES-256-GCM, random 96-bit IV, key from `GITOPS_ENCRYPTION_KEY` (32 bytes, never in the DB); owner id bound as additional authenticated data, so a ciphertext copied to another row does not decrypt; no key → nothing stored (503 `ENCRYPTION_KEY_MISSING`) | guardrails test (owner binding, tamper, wrong key, key validation) |
| Minimum permissions; read-only by default; write only for PRs | Every connection starts `access=read`; `hostFor(conn,"write")` throws `WRITE_NOT_GRANTED` unless the owner granted write on the Connect page (audited); only branch/commit/PR/merge use write. Fine-grained PAT permission table in `docs/gitops.md`. OAuth Apps cannot express read-only private access (`repo`), which the docs state | saga test E18 (read-only connection: no branch created) |
| Validate OAuth state and callbacks | State = nonce . expiry . HMAC(user, nonce, expiry); nonce also in an HttpOnly, SameSite=Lax cookie scoped to the callback path; 10-minute expiry; constant-time compare; failure recorded as `oauth_state_rejected`; cookie deleted on every callback | guardrails test (other user, other nonce, missing cookie, expired, tampered) |
| Verify webhook signatures | `X-Hub-Signature-256` HMAC-SHA256 of the raw body, constant-time; no secret configured → 503; 5 MB cap; a verified delivery only records an audit event | guardrails test (wrong secret, modified body, missing header, sha1 header) |
| User and tenant isolation; never expose one user's repository to another | Every table has `owner_id`; every store query filters on it; another owner's id → 404 (no existence leak). Cross-owner read only for the admin approval queue (remediation metadata + patch, no browsing) | saga test "A: isolation" |
| Token expiration and revocation | `token_expires_at` checked before any host call (connection marked `expired`); a 401 from the host marks the connection `error` with the reason; disconnect deletes the credential and revokes OAuth grants via GitHub's API | guardrails tests (expired connection refused before any host call; 401 → `TOKEN_INVALID`) |
| Never commit secrets into Git | The platform's commits contain only the one-line value change; `.gitops-repos/` is gitignored; no credential is written to a repository, a log line or an error body | code review |
| Do not claim GitLab support | `provider: "gitlab"` → 501 `PROVIDER_NOT_IMPLEMENTED`; UI and docs say NOT IMPLEMENTED | code review |

## Phase 14 guardrails

| # | Guardrail | Enforcement |
|---|---|---|
| 1 | Repository content is untrusted | Parsed as data by a parser that never evaluates anything (no anchors/aliases/tags expansion); commit messages and logs pass the injection detector; flags are displayed and never acted on (test Q, guardrails test) |
| 2 | No shell execution | `git` is spawned with an argument array and `shell` unset; no repository text is ever an argument except validated refs/paths; nothing from a repository is executed |
| 3 | No direct cluster writes | The only write path is Git (branch → PR → approval → merge); there is no Kubernetes client in this feature; the output validator rejects kubectl/restart/scale/exec text |
| 4 | Ref / path injection | Refs must match a branch pattern starting with an alphanumeric (no `-` option injection) or be a hex sha; paths reject `..`, absolute paths, NUL/CR/LF and backslashes; owner/name are `[A-Za-z0-9._-]` |
| 5 | Idempotency | `gitops_remediations.idempotency_key` UNIQUE; the key is reserved before any write; repeats return the same remediation (test E4) |
| 6 | Optimistic concurrency | `version` compare-and-set on every saga transition; `commitFile` with the expected blob sha; `update-ref` with the expected old value; merge with the expected head sha |
| 7 | Approval bound to the exact change | The approval stores the patch digest; a stale digest is refused (E8); the safety chain at merge checks the grant's digest and role; a head that moved after approval fails CI (E15) |
| 8 | AI cannot approve its own action | Approval needs a signed-in human admin; ids that look like agents/bots are refused; the recommendation engine has no approval path |
| 9 | Size and time limits | 512 KB per manifest, 256 KB previews, 2,000 files / 24 MB / 60 s per scan, 200 commits of history, 30 files per commit diff, 4,000-line diff bound, git timeout 20 s, git output cap 8 MB, request body 1 MB (existing `readJson`) |
| 10 | Secret redaction | Secret-named keys and secret-looking values (PEM, `ghp_`, `github_pat_`/`glpat-`, `sk-`, `AKIA`, `xox*`, JWT) replaced by «redacted» in previews, diffs, findings and history; `${…}` / `{{…}}` placeholders kept |
| 11 | Audit | Every connection, grant, scan, analysis, decision, PR step, approval, merge, sync, verification and escalation is an event with its actor in `gitops_events` |
| 12 | Loop detection | A silent regression after sync stops the saga (`not_recovered`, "no second revert"); an automated writer that set the bad value twice blocks the PR; escalation is terminal |
| 13 | Kill switch / autonomy / budget | The existing safety chain runs before the PR and at merge (test E17) |
| 14 | CSRF | State-changing `/api/gitops` calls go through the existing proxy cross-site check; the webhook is the only public path and is signature-verified |
| 15 | Error hygiene | Host errors are mapped to `{error, message, detail}` without tokens; 500s keep the existing error-id behaviour |

## Residual risks

* `repo` scope (OAuth) grants write at GitHub's side; the platform enforces read-only itself. Prefer fine-grained tokens
  where least privilege at the provider matters.
* Losing `GITOPS_ENCRYPTION_KEY` makes stored credentials unusable (reconnect); there is no key-rotation command yet.
* Local repositories (`GITOPS_LOCAL_ROOT`) are shared by every user on the host; connect access to them is not
  per-user. Enable the local provider only on demo or single-tenant hosts.
* An admin can approve a PR they created themselves (separation is between the AI and humans, and between approval and
  execution, as in the incident flow). A two-person rule is PROPOSED.
