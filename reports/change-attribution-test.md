# Change attribution from Git history: test report

Files: `tests/gitops/attribution-parity.test.ts`, the "C" cases in `tests/gitops/saga-local.test.ts`.
Run: `npx vitest run tests/gitops` on 2026-12-05.

## Method

For each scenario, `buildDemoRepository` writes the scenario's Git and GitOps changes as **real commits** in a bare
repository: real author identities and dates, `Emergency:` / `Change-Record:` trailers, and for merged changes a
branch commit by the author plus a merge commit by the merger. The history is read back with `LocalGitHost` +
`readFieldHistory` (field-level diffs; merges not diffed; merger from the merge commit), converted with
`toConfigRevisions` and fed to the unchanged incident chain in place of the fixture's Git rows. Changes that do not live
in Git (Kubernetes audit, feature flags) stay as the other sources provide them.

## Parity: real Git history vs fixture change rows (all 18 scenarios)

Compared: verdict kind; the cause's source, object, field, before/after values, author, author kind, merger.

| Scenario | Result | Scenario | Result | Scenario | Result |
|---|---|---|---|---|---|
| A | PASS | G | PASS | M | PASS |
| B | PASS | H | PASS | N | PASS |
| C | PASS | I | PASS | O | PASS |
| D | PASS | J | PASS | P | PASS |
| E | PASS | K | PASS | Q | PASS |
| F | PASS | L | PASS | R | PASS |

Also checked in every scenario: no change record is attributed to a merge commit.

## Named cases

| Case | Expectation | Result |
|---|---|---|
| A | cause `DestinationRule/ledger-service` `maxConnections 200→20` authored by a human (farhana), merged by another human (rakib); failing caller `payments-api`; revert both pool fields from that commit | PASS |
| I | the pool commit, not the concurrent bot deploy | PASS (parity) |
| J | the capacity bot's cut (200→40) hours earlier, **not the most recent commit** | PASS |
| K | the cause is a ConfigMap change from the Kubernetes audit log; recommendation ATTRIBUTED with **no repository patch** | PASS |
| L | external upstream failure → UNATTRIBUTED, no change blamed | PASS |
| P | declined (insufficient evidence) | PASS (parity) |
| Q | instruction-like text in commits/logs flagged, outcome unchanged, patch values from history | PASS |
| Bot author (G, J) | `authorKind: bot` from the identity (`[bot]` suffix / bot e-mail) | PASS |
| Missing history | a repository whose history does not contain the change: attribution falls back to the other sources or declines (verified by K, where Git has no matching change) | PASS |

## Principal classification

`classifyGitIdentity`: service account (configured names, `system:serviceaccount:`, `svc-`/`ci-`/`deploy-` prefixes) →
bot (`[bot]`, bot e-mail shapes, dependabot/renovate/github-actions) → human. The merger comes from the PR (host) or a
non-platform merge committer; GitHub's web-flow committer is never taken as a merger.
