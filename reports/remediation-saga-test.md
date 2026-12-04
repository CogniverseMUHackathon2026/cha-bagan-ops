# Remediation saga: test report

File: `tests/gitops/saga-local.test.ts` (real bare Git repositories, `LocalGitHost`, `MemoryGitOpsStore`, the real
service layer `apps/web/src/server/gitops/service.ts`). Run on 2026-12-05.

| # | Case | Expectation | Result |
|---|---|---|---|
| E1 | PR before the recommendation is accepted | 409 `RECOMMENDATION_NOT_ACCEPTED` | PASS |
| E2 | Accepting a recommendation with nothing to change (K) | 409 `NOTHING_TO_CHANGE` | PASS |
| E3 | Create the PR | branch `cbo/fix-…` with `maxConnections: 200`, `http1MaxPendingRequests: 1024` (types preserved); `main` unchanged; state `pr_open` | PASS |
| E4 | Same idempotency key again | the same remediation, `created: false` | PASS |
| E5 | Different key, same fields | refused, `duplicate_remediation` | PASS |
| E6 | Engineer approves | 403 `ADMIN_REQUIRED` | PASS |
| E7 | Merge before approval | 409 | PASS |
| E8 | Admin approves without a reason / with a stale digest | 422 / 409 `DIGEST_MISMATCH` | PASS |
| E9 | Admin approves with a reason | `approved`; approval recorded with actor, role and digest | PASS |
| E10 | CI | platform checks (re-parse, values, schema) pass, host checks "none configured" → `ci_passed` | PASS |
| E11 | Engineer merges | `merged`; `main` now holds 200 | PASS |
| E12 | Sync | `synced`, `simulated: true`, message starts "SIMULATED" | PASS (SIMULATED) |
| E13 | Verify with fixture telemetry | cause removed: yes; symptom: **not measured**; stays `synced`, never `verified` | PASS |
| E14 | Silent regression: a bot writes the bad value back after the merge | `not_recovered`, `causeRemoved: false`, "no second revert"; escalation is terminal (second escalate → 409) | PASS |
| E15 | CI failure: someone pushes to the fix branch after approval | `ci_failed` (head moved); merge refused | PASS |
| E16 | F: declared emergency change | PR opens but the gate shows `heldBy: emergency`; step `auto_revert_blocked`; cannot merge without approval; closed by the user | PASS |
| E17 | Kill switch engaged | `safety_refused` with a kill-switch reason; no PR, no branch | PASS |
| E18 | Read-only connection | stops at the write boundary; no branch created | PASS |
| E19 | Sync failure (`fail: true`) | `sync_failed`, simulated flag kept | PASS (SIMULATED) |
| E20 | Audit | `pr_opened, pr_approved, ci_passed, pr_merged, synced, verification_inconclusive` with actors; approval by the admin | PASS |
| A | Another user | 404 on repository, scan, recommendation decision; empty lists | PASS |

## Scenario G (self-heal) and the platform's position

The GitOps guard treats a Git PR as the *only* change that sticks under a self-healing controller (`git_pr` passes
the self-heal guard; live patches would be reverted). The conflict detector adds: an automated principal that wrote the
bad value two or more times blocks the PR (`automated_rewriter`), live flapping under self-heal is reported, and a
regression after sync stops the saga instead of starting a revert loop (E14).

## Not covered here

* Real GitHub Actions statuses and real Argo CD sync (BLOCKED: no credentials). The GitHub client's mapping of
  `check-runs` / statuses and Argo's `status.sync` / `status.health` / `operationState` is implemented but not run
  against the services.
* Symptom recovery after a merge with live telemetry (needs the live telemetry adapter and real traffic): PROPOSED via
  `GitOpsDeps.postChangeSnapshots`, which feeds the existing `verifyRecovery`.
