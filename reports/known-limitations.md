# GitOps integration: known limitations

| Limitation | Status | Why / what it would take |
|---|---|---|
| GitHub integration not exercised against github.com | BLOCKED | No OAuth app or token in this environment. The REST client is tested against a mocked API; register an OAuth App (docs/gitops.md §2) and connect to verify. |
| Argo CD sync not exercised against a real Argo CD | BLOCKED | No instance. Without `ARGOCD_URL`/`ARGOCD_TOKEN` the sync step is SIMULATED and labelled so everywhere. |
| UI not clicked through in a browser | BLOCKED | Postgres/Docker not running here, so no session can be created. Pages are built (`next build`) and type-checked; the service layer behind every button is covered by the end-to-end tests. |
| GitLab | NOT IMPLEMENTED | `GitHost` is provider-neutral; a `GitLabHost` would implement it. The API answers 501. |
| Flux sync status | NOT IMPLEMENTED | Flux Kustomizations are read from the repository (app roots); there is no Flux status adapter. |
| GitHub App (installation tokens) | NOT IMPLEMENTED | OAuth App and fine-grained tokens are supported. |
| Symptom recovery after a merge | PROPOSED | Needs post-change telemetry (`GitOpsDeps.postChangeSnapshots`, e.g. from the live Prometheus adapter). With fixture replays the symptom is reported "not measured" and the remediation stays `synced`. |
| LLM-produced recommendations | PROPOSED | The producer is rule-based (the R10 engine). Any LLM producer must pass `validateRecommendation`, which is already in place and tested. |
| YAML coverage | PARTIAL | `pnpm add yaml` was refused by the environment's permission policy, so a built-in parser covers the Kubernetes manifest subset. Anchors, aliases, tags, complex keys and merge keys are reported as unsupported (not guessed). Helm templates (`{{ }}` in YAML) are not rendered; `values.yaml` and `Chart.yaml` are analysed. |
| Patch shapes | PARTIAL | The fix edits scalar values in place (block or flow style). Adding or removing keys, or changing list items, is not generated; such a cause gets a recommendation without a patch. |
| Monorepos with many apps | PARTIAL | App roots come from Argo CD `Application` / Flux `Kustomization` manifests in the same repository or are set by hand (`PATCH /repositories/{id}`). |
| `.env.example` | not changed | The file is deleted in the working tree (an uncommitted change that predates this work), so it was not recreated. The GitOps variables are documented in `docs/gitops.md` §3; add them to `.env.example` if it is restored. |
| Encryption key rotation | NOT IMPLEMENTED | Rotating `GITOPS_ENCRYPTION_KEY` requires reconnecting accounts. |
| Shared local repositories | by design | Every user on a host sees the same `GITOPS_LOCAL_ROOT`; enable it only on demo hosts. |
| Webhooks | PARTIAL | Verified deliveries are recorded; they do not yet trigger a rescan. |
| DB-backed tests | skipped here | The Postgres-backed test files skip when the database is down; the GitOps logic is tested against `MemoryGitOpsStore`, and `PgGitOpsStore` was not run against a database in this environment. |
