# GitOps integration: architecture

The feature follows the platform's hexagonal layout (ADR 0001): pure domain logic in `packages/core`, I/O in
`packages/adapters`, composition and HTTP in `apps/web`. `tests/architecture/boundaries.test.ts` still passes: nothing
in `core/src/gitops` imports Node, `fetch`, `process` or timers.

```
apps/web
  app/gitops/*                    8 pages (server: session check) → components/pages/gitops.tsx (client views)
  app/api/gitops/[...path]        → server/gitops/router.ts      (route table, input validation, OAuth, webhook)
  server/gitops/service.ts        use cases, dependency-injected (GitOpsDeps): connect, browse, scan, correlate,
                                  recommend, PR saga (safety, conflicts, PR, approval, CI, merge, sync, verify)
  server/gitops/context.ts        composition root: PgGitOpsStore, host factory, Argo CD | SIMULATED sync, settings,
                                  incident telemetry (existing readRunTelemetry + change sources)
packages/adapters/src
  gitops/yaml.ts                  YAML (manifest subset) + JSON parser with line numbers
  gitops/localGit.ts              GitHost over bare repositories (git CLI, timeouts, output caps, CAS ref updates)
  gitops/github.ts                GitHost over the GitHub REST API; OAuth helpers; webhook signature
  gitops/historyReader.ts         commits → field-level changes (author vs merger, cached per sha)
  gitops/emit.ts                  surgical one-line YAML patch (type-preserving) + YAML emitter
  gitops/crypto.ts                AES-256-GCM credentials bound to the owner; signed OAuth state
  gitops/sync.ts                  ArgoCdSync | SimulatedGitOpsSync (labelled)
  gitops/demoRepo.ts              scenario fixture → real Git repository
  db/gitopsStore.ts               GitOpsStore: PgGitOpsStore (migration 009) | MemoryGitOpsStore
packages/core/src/gitops
  model.ts diff.ts redact.ts      manifest objects, field diff + unified diff, secret redaction
  analyze.ts                      rules (syntax, schema, K8s, Istio, Helm, Kustomize, GitOps, secrets)
  history.ts                      principal classification, trailers, FieldChangeRecord → ConfigRevision
  recommend.ts                    recommendation builder + validator (output guardrail)
  saga.ts                         PR state machine, safety-chain wrapper, conflict + silent-regression detection
  ports.ts                        GitHost, GitOpsSyncPort
```

## Key decisions

1. **One attribution engine.** Git history becomes `ConfigRevision`s that replace the run's Git source and are fed to
   the existing `analysisPipeline` (measure → attribute → blast radius → severity). The GitOps page and the incident
   page therefore cannot disagree about the cause. Verified: for scenarios A F G I J K L P Q the cause from real Git
   history equals the cause from the fixture revisions (same file, field, values, author, merger).
2. **Authorship vs merge.** A change belongs to the commit that wrote it; merge commits are not diffed. The merger comes
   from the merge commit on the first-parent line or from the host's PR lookup (squash/rebase merges on GitHub).
3. **Never invent values.** A fix restores a value the field held before, taken from the commit that changed it; the
   validator rejects any `to` value that is not a `before` in the history of that exact file/object/field.
4. **Provider port.** `GitHost` covers read (repositories, branches, tree, files, commits, PR lookup, checks) and write
   (branch, commit with expected blob sha, PR, comment, close, merge with expected head sha). GitHub and local Git
   implement it; GitLab does not exist and is reported as NOT IMPLEMENTED (501).
5. **Read/write separation.** Connections start read-only; `hostFor(conn, "write")` refuses until the owner grants
   write; only PR creation and merge ask for it.
6. **Saga state is durable and versioned.** `gitops_remediations.version` makes each transition a compare-and-set;
   `idempotency_key` is unique, so a repeated "create PR" returns the same remediation. Transitions come from a table
   in `core/src/gitops/saga.ts`; terminal states cannot move.
7. **Safety chain reused.** The PR action (channel `git_pr`, level `roll_back`) goes through `runSafetyChain`: kill
   switch, human recency, declared emergency, self-heal ownership, sync window, idempotency, blast radius, autonomy,
   approval (bound to the patch digest), hourly action budget. It runs before the PR and again at merge with the
   recorded admin approval as the grant.
8. **Honest simulation.** Without Argo CD the sync adapter is `SimulatedGitOpsSync`; its statuses carry
   `simulated: true` and a "SIMULATED" message, shown as a warning badge. Without post-change telemetry, verification
   reports "cause removed: yes, symptom: not measured" and leaves the remediation in `synced`, never `verified`.

## Saga states

```
pr_open ─approve(admin)→ approved ─CI ok→ ci_passed ─merge→ merged ─sync→ synced ─verify(measured ok)→ verified
   │                       │  CI fail→ ci_failed (stop)     │ sync fail→ sync_failed     │ regression / not recovered → not_recovered
   ├ request_changes → changes_requested                    └→ escalated                 └→ escalated
   ├ reject → rejected (PR closed: compensation)
   └ close → closed
safety_refused: refused before any write (kill switch, emergency block, conflict, duplicate, no write grant, nothing to change)
```
