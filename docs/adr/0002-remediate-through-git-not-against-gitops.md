# ADR 0002: Remediate through Git, never against the GitOps controller

Status: accepted. Date: 2026-12-03.

## Context

The mesh config (`infra/mesh/destinationrules/`, `infra/mesh/virtualservices/`) is owned by a GitOps controller. In the fixtures it is `argocd-mesh`, with self-heal on and a reconcile about every 30 s. The controller's job is to make the cluster match Git.

If the platform patches the live cluster (for example, setting `maxConnections` back to 200 with a kubectl-style write), two controllers now fight over one object:

- The patch works for up to 30 s.
- Argo CD sees drift and re-applies Git (20).
- The platform sees the error come back and patches again.

The result is a flapping service and a remediation loop. Scenario G is built to catch exactly this. A bot (`mesh-autotuner[bot]`, commit `b3e07a4`) lowered the limit, and self-heal is on. R4 says: if a self-healing controller owns the object, hold the proposal and say why.

## Decision

1. **A guard in the safety chain blocks live writes to controller-owned paths.** `selfHealGuard` (`packages/core/src/safety/guards.ts`, id `self_heal`) checks whether the action's target path is under a controller's `managedPaths`.
   - Owned path, self-heal on, live write: **block**. The refusal names the controller, the repository path and the reconcile interval. For example: "argocd-mesh has self-heal on … re-applies Git every ~30 s … Remediate through Git instead."
   - A block cannot be overridden by an approval. The chain stops at the first block (ADR 0003).
2. **The remediation for config owned by Git is a revert pull request.** If the action's channel is `git_pr`, the same guard passes: the controller will sync the change, not fight it.
3. **The Git change runs as a Saga.** It is `gitRevertSaga` in `packages/core/src/remediation/saga.ts`. Each step that changes something has a compensation.

   | Step | What it does | Compensation |
   |---|---|---|
   | `safety_check` | Run the safety chain again just before acting. | none (read-only) |
   | `open_revert_pr` | Open the revert pull request. | close the PR |
   | `human_approval_and_ci` | Wait for a named human's approval and for CI. | none (nothing applied yet) |
   | `sync_confirmed` | Wait until the controller reports the merged revision as synced. | re-apply the previous revision |
   | `verify` | Re-evaluate the SLI over a hold period (ADR 0004). | none |

   On failure, the completed steps are compensated in reverse order and the incident escalates. It does not retry in a loop.
4. **A sync window is respected.** `syncWindowGuard` (`sync_window`) holds a `git_pr` action while the controller's sync window is closed, because a merged revert would not reach the cluster until it opens.
5. **The revert is field-level.** The Git adapter (`packages/adapters/src/remediation/gitPullRequest.ts`) builds a diff of the fields the bad commit changed. In scenario A that means both `maxConnections` 20→200 and `http1MaxPendingRequests` 10→1024, not a blind `git revert` of the whole commit. A later unrelated edit to the same file therefore does not conflict.

## Consequences

- The platform never has a live write that a controller will undo. The `self_heal` block is visible in the UI and the audit trail with the controller's name.
- Recovery through Git is slower than a live patch. It waits for approval, CI, merge and the next sync. That delay is honest: it is the real path to production. The incident timeline shows commit, merge and sync times separately (errata #10).
- Git remediation is L1 by default, so a human confirms each one. At L3 only reversible, idempotent, allowlisted actions run alone, and a revert PR is not one of them.
- Saga compensation needs adapters that can undo each step. Both remediation adapters implement this: `SimulatedClusterRemediation` and `GitPullRequestRemediation`. The contract test checks that a CI failure leaves the cluster untouched and the PR closed (`tests/contracts/remediation.contract.test.ts`).
- If the platform ever needed an emergency live patch, it would first have to suspend the controller's auto-sync for that object. That is a separate human action. It is not automated here.

## Alternatives considered

- **Patch the live cluster and accept drift.** This is the fight described above. It is rejected.
- **Patch live and pause auto-sync automatically.** It turns off a safety system without a human and leaves Git wrong. The next sync, or a teammate, would reintroduce the bug.
- **`git revert <sha>` of the whole commit.** Simple, but it conflicts when the file has moved on, and it reverts unrelated lines in the same commit. The field-level revert changes only what the attribution names.
- **Wait for the bot to fix itself.** The bot caused the change, and nothing says it will undo it.
