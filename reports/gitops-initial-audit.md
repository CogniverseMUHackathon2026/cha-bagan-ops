# GitOps integration: initial audit

Date: 2026-12-05. Scope: what already exists in Cha-Bagan Ops for Git/GitOps-driven attribution and remediation, what can be
reused, what is missing, and the plan. Sources read: `docs/problem-statement.txt` (Part I and Part II, Sections 17-21),
`docs/architecture.md`, the five ADRs, `packages/core`, `packages/adapters`, `apps/web`, `apps/worker`, `tests/`.

## 1. What exists today

| Area | Where | State |
|---|---|---|
| Hexagonal core, enforced by test | `packages/core`, `tests/architecture/boundaries.test.ts` | IMPLEMENTED. The core imports no Node built-in, no `fetch`, no `process`, no timers. Every Git/HTTP/crypto concern must live in `packages/adapters`. |
| R10 change sources (Git, GitOps, K8s audit, feature flags) | `packages/adapters/src/changes/{sources,native,fixtureFeed}.ts` | IMPLEMENTED over fixture readers. `GitCommitReader` is the documented seam for a live Git client; records are normalised to `ConfigRevision` at the boundary. |
| R9 evidence correlation (trace_id, x-request-id, exemplars, gaps, orphan CLIENT spans) | `packages/core/src/correlate`, `packages/adapters/src/live/evidence.ts` | IMPLEMENTED (fixture + Prometheus/Loki/Tempo adapters). |
| R10 attribution by mechanism, candidate ranking, author/merger/bot separation | `packages/core/src/attribution`, `pipeline/incident.ts` (`analysisPipeline`) | IMPLEMENTED. Input is `AnalysisInput.revisions` — any source of `ConfigRevision` can feed it. |
| R11 Git saga (safety → revert PR → approval + CI → sync → verify, compensations) | `core/src/remediation/saga.ts` (`gitRevertSaga`, `conflictAwareGitSaga`), `adapters/src/remediation/gitPullRequest.ts` | IMPLEMENTED against a **simulated forge and cluster** (`SimulatedCluster`, PR rows in Postgres). No real Git host. |
| R11 revert-conflict (field-level forward fix), sync window, Flux silent-regression prediction | `core/src/remediation/{revertConflict,driftPrediction}.ts` | IMPLEMENTED (simulated). |
| Safety chain (human recency, emergency, self-heal ownership, sync window, idempotency, blast radius, autonomy, approval, hourly budget) | `core/src/safety` | IMPLEMENTED. |
| R12 verification (cause removed vs symptom resolved) | `core/src/remediation/verification.ts` | IMPLEMENTED. |
| R15/R16 bounded agent, input/output/policy/budget guardrails, evidence-ID validation | `core/src/agent/guardrails.ts`, `adapters/src/reasoning/*` | IMPLEMENTED (LLM adapters + rules + fault adapter). |
| Auth: sessions, Engineer/Admin, admin-only approval | `apps/web/src/server/auth`, `server/incidents/actors.ts` | IMPLEMENTED (previous feature work). |
| Audit log, event-sourced incidents, outbox | `adapters/src/db`, `server/incidents` | IMPLEMENTED. |
| R7 OpenTelemetry Collector + Prometheus/Loki/Tempo | `infra/` | IMPLEMENTED as docker-compose; not running in this environment. |

## 2. What is missing for the GitOps feature

1. No connection to a real Git host: no GitHub OAuth/App, no token storage, no repository browsing.
2. No manifest parser and no static configuration analysis (Kubernetes/Istio/Helm/Kustomize/Argo).
3. Commits/diffs exist only as fixture `ConfigRevision`s; there is no field-level diff from real Git history.
4. No UI to browse a repository, see findings, review a suggested diff or follow a real PR.
5. The R11 saga only talks to a simulated forge; no real branch/commit/PR creation, no real CI status, no Argo CD status.
6. GitLab: nothing.

## 3. Constraints found

* `pnpm add yaml` was refused by the environment's permission policy. A YAML parser for the manifest subset is written in
  `packages/adapters` instead; unsupported YAML features (anchors, aliases, tags) are reported as explicit parse errors.
* Postgres is not running (Docker Desktop is stopped), so DB-backed paths are covered by DB-gated tests that skip here.
* No GitHub OAuth app, PAT or Argo CD instance is configured. Real GitHub/Argo calls are implemented up to the
  authorization boundary and unit-tested against recorded HTTP shapes; they are NOT verified against the real services.

## 4. Architectural risks

* Duplicating attribution: a second "AI root cause" path beside `analysisPipeline` would disagree with the incident page.
  Mitigation: Git-derived changes are converted to `ConfigRevision` and fed into the existing pipeline.
* Fighting the GitOps controller: remediation must stay Git-only (ADR 0002). No cluster write is added.
* Secrets: repository files may contain secrets; analysis output and logs must redact values that look secret.
* Repository content is untrusted (Q): commit messages, YAML comments and PR text go through the existing input guardrail.
* Tenant isolation: connections are owned by one user; every query is filtered by owner.

## 5. Plan (implemented in this order)

1. `core/src/gitops`: manifest model, field-level diff, analyzers (syntax, K8s, Istio, Helm/Kustomize, GitOps), recommendation
   builder and validator, secret redaction. Pure, unit-tested.
2. `adapters/src/gitops`: YAML parser with line numbers, token crypto (AES-256-GCM), Git providers (`LocalGitProvider` via the
   `git` CLI, `GitHubProvider` via REST; GitLab declared NOT IMPLEMENTED), Argo CD sync adapter + clearly labelled simulated
   sync, Postgres store with migration `009_gitops.sql`.
3. Real-Git `GitCommitReader` so connected repository history feeds R10 attribution.
4. API routes under `/api/gitops/*` (session-authenticated, owner-scoped, admin-only approval).
5. UI: GitOps section in the sidebar with Overview, Connect, Repositories, Explorer, Analysis, Changes, Recommendations, Pull Requests.
6. Demo repository generator (`scripts/gitops/make-demo-repo.ts`) that writes a real local Git repository whose history
   reproduces scenario A's changes, so the full flow can be run without a GitHub account.
7. Tests and reports.

## 6. As built (names differ slightly from the plan)

The providers are `LocalGitHost` and `GitHubHost` (port `GitHost` in `core/src/gitops/ports.ts`); Git history reaches
the R10 engine through `readFieldHistory` + `toConfigRevisions` rather than a new `GitCommitReader`. See
`gitops-architecture.md` and `gitops-implementation-report.md`.
