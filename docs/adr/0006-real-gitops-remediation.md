# ADR 0006: Real GitOps remediation (a PR the controller syncs, not a live write)

Status: accepted. Date: 2026-12-05. Extends ADR 0002.

## Context

ADR 0002 decided that config owned by a GitOps controller is fixed through Git, never against the controller. Until now that
decision was only simulated:

- The "PR" was a row in `git_pull_requests`; CI was a hard-coded log; the merge SHA was random bytes; the "sync" wrote values
  into `SimulatedCluster`.
- On a LIVE feed (demo-mesh) the platform also created a `live_remediations` order for `git_pr` actions, and demo-mesh's
  remediator rewrote the working-tree file directly. The real effect of a "GitOps" fix was an out-of-band write: exactly
  what ADR 0002 forbids.
- `complete_execution` was dispatched the moment the simulated adapter returned, so the incident went to VERIFYING before
  anything had merged or synced.

## Decision

1. **A real remediation PR is its own state machine.** `packages/core/src/gitops/machine.ts` (pure) decides every step of a
   remediation record (`opening → awaiting_approval_and_ci → merge_ready → merging → awaiting_sync → synced → verified`, plus
   the failure states). `packages/adapters/src/gitops/driver.ts` executes the effects against a `GitProvider` (a real local
   bare repository through the git CLI, or GitHub through its REST API) and persists every transition in
   `gitops_remediation_events`. The incident lifecycle is unchanged: it still moves only through its existing commands.

2. **Routing is explicit and backwards compatible.** `routeFor(ctx, l, action)` (`apps/web/src/server/gitops/route.ts`)
   returns `gitops` only when the action's channel is `git_pr`, an **enabled** connection's `repositoryId` equals the action
   target's repository, the target path is under the connection's managed paths, and the incident is a live feed (or
   `GITOPS_REPLAY=1`). `REMEDIATION_GIT_ADAPTER=simulated` forces the old path. Everything else, including every replay
   scenario A–R, keeps the simulated adapter byte for byte.

3. **On the gitops route the platform never writes live state.** The execute step opens a PR on an `ops/…` branch and
   returns `202 accepted`; no `live_remediations` order is created, and the simulated cluster is not touched. The incident
   stays EXECUTING through CI, the merge approval, the merge and the controller's sync.

4. **Two human decisions, deliberately.** The plan approval (as today) authorises *opening* a PR. The merge approval
   (`POST /api/incidents/{id}/gitops/{rid}/decision`) is a second, human-only decision by the action's approver role,
   bound to the PR's head SHA and the diff digest, re-checked against the kill switch. A head change clears it.
   Agents cannot merge-approve; an approval timeout escalates and never approves.

5. **Sync confirmed means the controller says so.** The controller reports (`POST /api/gitops/controllers/status`, same
   Bearer token as the live feed) the revision it applied and the resulting object fields. A record is `synced` only when
   the merge SHA is an ancestor of the reported revision **and** the reported fields equal the fix. Only then does the
   driver dispatch `complete_execution` (EXECUTING → VERIFYING), so `lastExecution.atMs` is the sync confirmation time.

6. **PR/CI/sync success never closes the incident.** Verification on a live feed is the existing measured verification:
   fresh telemetry published after the sync, through the same SLO exclusions. `causeRemoved` additionally requires the
   record to be `synced` and not `regressed`. Closing still needs a recorded recovery and a human.

7. **Failures escalate with evidence; retries are bounded.** CI failure, missing CI, merge conflict, branch protection,
   approval timeout and sync timeout each dispatch the existing `escalate` with the merge SHA, the last controller status
   and the reason, and write an audit event. Mutations retry at most `maxAttempts` times on transient errors; polling is
   bounded by deadlines. A failure after merge proposes a compensating PR that needs its own approval.

8. **Credentials are referenced, never stored in the clear.** A connection stores `auth` as `{kind:"none"}`,
   `{kind:"token_ref", ref:"env:NAME"}` or a GitHub App installation; the API refuses token-shaped values in any field.
   Local repositories must live under `GITOPS_LOCAL_ROOT`. The CI command comes from the environment, never from the API.

## Consequences

- The worker is required in GitOps mode: it drives due remediations every 5 s. `/api/readyz` reports a stale GitOps driver
  heartbeat as degraded.
- EXECUTING can last minutes to hours on the gitops route; the incident page shows the PR card (diff, CI checks, merge
  approval, merge, sync, verification) so a long EXECUTING is visibly progressing rather than stuck.
- A self-healing controller still re-applies Git over an out-of-band edit; the platform refuses a direct live fix on a
  GitOps-owned object (`self_heal` guard) and the only path that sticks is the PR.
- YAML manifests are not handled in v1 (JSON mesh objects only); a `ManifestCodec` port is the extension point.

## Alternatives rejected

- **Reuse the action approval as the merge approval.** The diff and head SHA do not exist when the action is approved, and
  L2 requires approving the exact change.
- **Write the fix live and also open a PR.** Two writers to one object is the fight ADR 0002 exists to prevent.
- **Treat a green CI and a merge as recovery.** The spec requires recovery to be measured, not assumed (R5, R12).
