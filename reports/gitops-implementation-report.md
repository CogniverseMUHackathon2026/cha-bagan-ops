# GitOps integration: implementation report

Date: 2026-12-05. Branch: `feat/auth-detection-approval` (uncommitted). Labels: IMPLEMENTED, SIMULATED, MEASURED,
PROPOSED, NOT IMPLEMENTED. Test labels: PASS, FAIL, PARTIAL, BLOCKED.

## Verification run

| Check | Result |
|---|---|
| `vitest run` (whole suite) | PASS — 991 passed, 29 skipped, 4 todo (39 files passed, 8 skipped). The skipped files need Postgres, which is not running here; they skip themselves. |
| `vitest run tests/gitops` (after the last change) | PASS — 74 tests: yaml 9, analysis 12, guardrails 17, saga 18, attribution parity 18 |
| `tests/architecture` boundaries (core stays pure) | PASS |
| `tsc` core, adapters, worker, web, tests | PASS (0 errors) |
| `pnpm check` scripts (attribution, safety, agent, r8, advanced, variants, spec-columns) | PASS (all 7) |
| `next build` (production) | PASS — `/gitops/*` (8 pages) and `/api/gitops/[...path]` built |
| ESLint on the new web code | PASS (0 errors; one existing warning in `shell.tsx` line 479 predates this work) |
| App run in a browser with Postgres | BLOCKED — Postgres/Docker not running in this environment; the UI was built and type-checked but not clicked through |
| GitHub / Argo CD against the real services | BLOCKED — no OAuth app, token or Argo CD instance available; implemented up to the authorization boundary and tested against a mocked API |

## Phase by phase

| Phase | What was built | Status |
|---|---|---|
| 1 Audit | `reports/gitops-initial-audit.md` | IMPLEMENTED |
| 2 GitHub integration | `GitHost` port; `GitHubHost` (REST: repos, branches, tree, files, commits, PR lookup, checks, branch, commit with expected blob sha, PR open/comment/close, merge with expected head sha); OAuth start/callback with a signed, user-bound, nonce-cookie, 10-min state; fine-grained token connect; AES-256-GCM credentials bound to the owner; read-only by default with a separate write grant; disconnect + OAuth grant revocation; webhook with HMAC verification; token expiry/revocation handling (401 → connection marked, user told to reconnect) | IMPLEMENTED (not run against github.com) |
| 2 Local Git | `LocalGitHost` over bare repositories (real `git`, timeouts, output caps, CAS ref updates, PRs in `cbo-pulls.json`, `merge-tree` merges) | IMPLEMENTED, tested end to end |
| 2 GitLab | — | NOT IMPLEMENTED (API answers 501 `PROVIDER_NOT_IMPLEMENTED`) |
| 3 Explorer | tree (paged), branch selector, file preview (256 KB limit, YAML highlighting, line numbers, parsed objects with lines, parse errors, secret redaction), path search, file history, commit detail with field changes and unified diffs | IMPLEMENTED |
| 4 Analysis engine | parser with line numbers; rules for syntax, schema, Deployment, Service, ConfigMap, Gateway, DestinationRule, VirtualService, Helm values/Chart, Kustomize, Argo CD/Flux ownership and self-heal, drift (when live state is given), committed secrets; every finding has the fields the spec lists; values judged only with evidence; suggestions only from history | IMPLEMENTED |
| 5 History + change detection | field-level diff per commit; author vs committer vs merger; human/bot/service account; `Emergency:` / `Change-Record:` trailers; merge commits never counted as authors; per-sha cache | IMPLEMENTED |
| 6 Telemetry correlation | repository history replaces the run's Git source in the existing incident chain; failing caller vs faulty dependency kept apart; no evidence generated (only ids that exist) | IMPLEMENTED |
| 7 Recommendation | structured JSON; validator rejects unknown evidence ids, values not in history, missing files, targets other than the attributed object (incl. the failing caller), shell/cluster actions, numeric "probabilities"; UNATTRIBUTED / INSUFFICIENT_EVIDENCE carry no change; injection flags from commits/logs | IMPLEMENTED (rule-based producer; an LLM producer would go through the same validator — PROPOSED) |
| 8 Diff + PR actions | view diff, accept / reject / request changes, create fix branch `cbo/fix-…`, one-line type-preserving patch per field, PR with evidence table; never writes the default branch | IMPLEMENTED |
| 9 Saga | safety chain → conflicts → branch + PR → admin approval (digest-bound) → CI (host checks + platform re-parse/value/schema checks; head moved = fail) → merge (safety re-run with the grant, base re-checked, expected head sha) → sync (Argo CD or SIMULATED) → verification; compensation (close PR on reject); escalation is terminal | IMPLEMENTED; sync SIMULATED without Argo CD |
| 10 Self-heal + conflicts | recent-human and emergency guards (hold for a human, never automatic), self-heal ownership guard, sync window guard, field moved at base, already restored, automated re-writer, live flapping, duplicate remediation, silent regression after sync (no second revert) | IMPLEMENTED |
| 11 Architecture | ports in core, adapters, composition root, migration 009, owner-scoped store | IMPLEMENTED |
| 12 Pages | Overview, Connect, Repositories, Explorer, Configuration Analysis, Change History, AI Recommendations (with diff viewer), Pull Requests (with Approval center, CI, sync status, verification, gate trace, audit) | IMPLEMENTED (built; not clicked through — BLOCKED on Postgres) |
| 13 Tests | see the three test reports | PASS |
| 14 Guardrails | see `security-audit.md` | IMPLEMENTED |
| 15 Docs | `docs/gitops.md` (setup, OAuth, permissions, env, API, DB, local dev, testing, deployment), README section, these reports | IMPLEMENTED; `.env.example` not restored (see known limitations) |

## Changes found and fixed while testing

* The YAML block-scalar reader skipped the first content line (cursor advanced twice). Fixed; covered by a test.
* The fix patch turned `maxConnections: 20` into `maxConnections: "200"` (a string), which the CI schema check then
  failed. The patch now keeps the scalar's type. Found by the end-to-end saga test.
* The Next.js production build refused the new pages because the session cookie was read outside a Suspense
  boundary; the pages now read it inside one, like the existing pages.

## Dependencies

No new package was added. `pnpm add yaml` was refused by the environment's permission policy, so the manifest YAML
subset is parsed by `packages/adapters/src/gitops/yaml.ts`. Unsupported YAML (anchors, aliases, tags, complex keys,
merge keys) is reported as a parse error, never guessed.
