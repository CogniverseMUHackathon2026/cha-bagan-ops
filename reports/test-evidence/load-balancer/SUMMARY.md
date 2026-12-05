# R17 load balancer: two real API instances behind nginx, kill-one drill

- **Date:** 2026-12-05, about 23:40 to 00:30 UTC
- **Branch:** `live-demo-mesh`, HEAD `4e188be`. Nothing was committed.
- **Environment:** Windows 11, Node 24.0.2, Next 16.5.0, nginx 1.27.3 in Docker (4 workers, :8088), Postgres in Docker (:5433).
- **Not touched:** the dev server on :3000 (pid 18560, same pid throughout) and the worker that was already running.

## Verdict

| Check | Spec | Result |
|---|---|---|
| Two independently startable instances behind a free local LB; health and readiness work through it | L980-981, L1401-1404 | **PASS** |
| Killed instance: the LB stops routing to it within its health-check interval, and the UI keeps working | L1405-1406 | **PASS** in run 4, after the nginx fix. Run 3 failed: 126 × 502. |
| Instance killed in the middle of a side effect: the replayed action is applied once, and the work is recovered | L1407, L984, L1425 | **PASS** in run 4, after the adapter fix. Run 2 failed: half a revert, then an escalation. |
| Instance killed after the effect committed, before the lifecycle record: the replay is not duplicated | L1407, L1017 | **PASS** |
| …and no action is lost (the incident moves on) | L1425 | **FAIL**. Defect 3, in `commands.ts`, which another agent owns. Not fixed. |

**R17 overall: PARTIAL.**

## 1. Two real instances behind nginx

**How:** the project's own method (README and `infra/README.md` R17 section, `scripts/serve-cluster.mjs`): a production build, then `next start -p 3001` and `-p 3002`.

**No config change was needed.** Next 16.5 builds dev into `.next/dev` (`next/dist/server/config.js`: `distDir = join(distDir,'dev')` in the dev phase), and the `next build` clean step keeps `cache`, `dev`, `diagnostics`, `lock` and `trace`. So:

- `next.config.ts` and `next-env.d.ts` are untouched. Editing `next.config.ts` would have restarted the dev server.
- `:3000/api/livez` returned pid 18560 before and after every build.

**Commands:**

```bash
env -u NODE_ENV pnpm --filter web build             # build 1 (HEAD)        -> next-build.log
node scripts/serve-cluster.mjs --no-worker          # worker already runs separately -> cluster.log
```

**Build 2** includes the adapter fix. The working tree by then held other agents' unfinished `packages/adapters/src/git/*`, which fails `tsc`. So build 2 skipped type checking with Next's split build:

```bash
next build --experimental-build-mode compile
next build --experimental-build-mode generate
```

Logs and tree state: `next-build-2.log`, `build2-worktree-status.txt`.

**Checks through :8088 (`verify-through-nginx.txt`):**

- `/lb/health` 200.
- `/api/livez` and `/api/readyz` 200, alternating `X-Upstream-Instance` between `…:3001` and `…:3002`; the bodies name each pid.
- `/api/health`, `/api/settings`, `/api/slo`, `/api/services`, `/api/scenarios`, `/api/incidents/INC-436` and `/api/metrics` all 200.
- Pages `/`, `/incidents`, `/slo` and `/topology` all 200.

**Observation (not fixed):** a cold first render of `/incidents` takes 30-56 s; warm, it takes 0.2-0.5 s. The first cold one through nginx was cut at `proxy_read_timeout 30s` (status 200, but 40,930 of 154,594 bytes).

## 2. The drill: `tests/chaos/chaos.test.ts`, "chaos R17" block (helpers in `tests/chaos/lbDrill.ts`)

It is opt-in with `CHAOS_LB=1`. Without it, the block is skipped, so the default suite stays hermetic.

**Steps:**

1. **Preflight:** nginx and both instances answer, and both are seen through nginx.
2. **Incident through the LB:** replay scenario A, confirm the attribution, have a `platform-engineer` approve `ACT-1-1` (the Git revert). The incident is now EXECUTING. Settings are restored if the drill changes them.
3. **Background UI traffic:** 2 loops through nginx over `/api/livez`, `/api/readyz`, `/api/incidents/{id}`, `/api/slo`, `/slo` and `/incidents`. Each sample records status, upstream and whether the page completed.
4. **Deterministic mid-action kill.** The drill locks only rows owned by its own run or incident and sends the execute POST directly to the victim. It waits until the key is IN_PROGRESS or DONE **and** the victim's backend is waiting on the lock. Then it runs `taskkill /T /F` on the victim and releases the lock.
   - **Variant 1:** lock `sim_cluster_objects`, so the kill lands after the PR is opened, CI passes and the merge is done, while the GitOps sync is being written. The `git_pr` lease is 180 s.
   - **Variant 2:** lock the incident row, so the kill lands after the effect and the idempotency record are committed, before `complete_execution`.
5. **Retry the same key through the LB** until the answer is not `IN_PROGRESS` and not a transport error. Then check the ledger: PRs, cluster changes, idempotency record, events and status.
6. **Restart** with `node scripts/serve-cluster.mjs start <port>`, wait until nginx routes to it again, and build the routing report.

## 3. Runs

| Run | Build | Result | Evidence |
|---|---|---|---|
| 1 | 1 | Bug in my drill (a temporal-dead-zone error in `holdLock`), so the drill hung before any kill. Fixed. Left INC-502. | `drill-run-1.log` |
| 2 | 1 (HEAD) | **LB PASS:** 1,578 requests in 184 s, 0 non-2xx, 0 answered by the dead instance. 25 attempts on it, all failed over inline. Back in rotation 15.9 s after restart. **V1 FAIL (defect 1).** **V2 FAIL (defect 3).** | `drill-run-2.log`, `r17-kill-mid-action-INC-513.json`, `r17-kill-after-effect-INC-518.json` |
| 3 | 2 | **LB FAIL (defect 2):** 126 of 1,671 GETs got 502, from +127 s to +135 s. The recovery POST's last answer was a 502. V2 FAIL. | `drill-run-3.log`, `r17-kill-mid-action-INC-537.json`, `r17-kill-after-effect-INC-538.json` |
| 4 | 2 + nginx fix | **Preflight PASS, V1 PASS, V2 FAIL** (defect 3). | `drill-run-4.log`, `r17-kill-mid-action-INC-555.json`, `r17-kill-after-effect-INC-571.json` |

**Run 4, V1 (INC-555), observed:**

- **Traffic:** 1,434 requests between kill and restart (180 s): 0 non-2xx, 0 incomplete pages, 0 answered by the dead instance. Its 21 attempts were all retried inline on 3002, and they are periodic re-probes, about 1 per 10 s `fail_timeout` per worker. p50 46 ms, p95 439 ms. Back in rotation 3.1 s after restart.
- **At the kill:** PR #86 `merged`, no cluster change, key IN_PROGRESS. The in-flight POST got `ECONNRESET`.
- **Immediate retry through the LB:** `409 IN_PROGRESS`, upstream `3001, 3002`. It stayed 409 for 175 s, so the survivor never ran the action while the dead executor's lease was live.
- **At +180.05 s:** `201 applied`, `leaseRecovered: true`. The saga reused PR #86 ("CI already passed on PR #86") and synced it. The replay got `200 replayed` with the original outcome.
- **Final:** 1 PR (synced); 1 change per field (`maxConnections 20→200`, `http1MaxPendingRequests 10→1024`); `action_executed` 1; 28 `action_replayed`; key DONE with `lease_recovered` 1; incident VERIFYING.

**Run 4, V2 (INC-571), observed:** at the kill, PR #89 was synced, both changes were recorded and the key was DONE. The retry went to 3001 and got `200 replayed`. Still 1 PR and 1 change per field, so **not duplicated**. But `action_executed` = 0 and the incident stays **EXECUTING**.

## 4. Defects

### Defect 1 (FIXED): half a revert, unrecorded, after a kill mid-sync

- **Where:** `packages/adapters/src/remediation/simulatedCluster.ts` and `gitPullRequest.ts`.
- **What happened:** the victim was blocked on its first cluster write. Postgres still committed that autocommit statement after the client died, so `maxConnections` became 200 while `http1MaxPendingRequests` stayed 10. No `sim_cluster_changes` row was written, so the change cannot be undone. When the lease ran out, the survivor's precondition read "maxConnections is 200 on the cluster, expected 20; the world changed since the plan": `409 PRECONDITION_FAILED`, and INC-513 was escalated. The key stayed IN_PROGRESS for good.
- **Fix:**
  - New `atomically()` helper: `sql.begin`, or a savepoint inside the worker's transaction.
  - `SimulatedCluster.set` commits the value and its change record together.
  - `mergeAndSync` applies every diff field and the `synced` mark in one transaction, through the new `SimulatedCluster.withSql(tx)`.
  - Postgres now aborts the dead client's open transaction, so lease recovery passes the precondition and finishes the sync once (run 4).
- **Regression test:** `tests/contracts/gitops-sync-atomic.contract.test.ts`. It kills the executor's pool from the client side mid-sync, then asserts no partial values, no orphan records and the PR still `merged`. It then asserts the next executor completes the sync exactly once.
- **Proof:** with HEAD's two adapter files restored, the test fails (`expected '200' to be '20'`).

### Defect 2 (FIXED): with one instance dead, nginx ejected the healthy survivor

- **Where:** `infra/nginx/nginx.conf`.
- **What happened:** nginx logged "upstream timed out (110) while connecting to upstream …:3002" twice within 10 s, against a 1 s `proxy_connect_timeout`. That reached `max_fails=2`, so nginx marked the survivor down, and one worker answered "no live upstreams" (502) for about 8 s. Connects through Docker Desktop's host gateway to a busy Node process can take more than 1 s.
- **Fix:** `proxy_connect_timeout` 1 s → 5 s, and `/api/readyz` read timeout 2 s → 5 s. Failover speed is unchanged: a killed instance refuses the connection at once.
- **Applied live** with `nginx -t && nginx -s reload`.
- **Verified** by run 4: 0 errors in 1,434 requests.

### Defect 3 (NOT FIXED: owned by another agent): a replay of a DONE key never completes the incident

- **Where:** `apps/web/src/server/incidents/commands.ts`, `executeAction`, step 3, the replay branch.
- **Problem:** if the instance dies after `store.complete()` but before the step-7 `incidents.append`, the replay only appends `action_replayed`. Nothing records `action_executed` / `complete_execution`, so the incident stays EXECUTING with an applied effect that is not in its history.
- **Current mitigation:** the new `apps/worker/src/stallTimeout.ts` (another agent's work in progress) escalates such incidents after 15 min. It escalated INC-502 and INC-518. That is safe, but the history still lacks the execution.
- **Suggested fix:** in the replay branch, when the record is DONE with `outcome.status === "applied"`, the incident is EXECUTING, and there is no `action_executed` for this action/key, apply step 7 (`complete_execution` plus outbox) with the recorded outcome. Never re-run the effect.
- **The test that fails today and will verify the fix:** variant 2 of the drill.

## 5. Drill artefacts in the demo DB

The drill creates scenario-A runs and incidents, as `check-api.ts` does. Each belongs only to its own `RUN-A-…` run.

| Incident | State | Why |
|---|---|---|
| INC-502 | ESCALATED | Run 1 aborted |
| INC-513 | ESCALATED | Defect 1; its sim cluster is half reverted |
| INC-518, INC-538, INC-571 | EXECUTING or ESCALATED | Defect 3 |
| INC-537 | EXECUTING | Run 3 |
| INC-555 | VERIFYING | The passing run |

## 6. Files changed

**Added:**

- `tests/chaos/lbDrill.ts`
- `tests/contracts/gitops-sync-atomic.contract.test.ts`

**Modified:**

- `tests/chaos/chaos.test.ts`: the R17 `it.todo` is replaced by the `CHAOS_LB=1` drill; header comment updated.
- `packages/adapters/src/remediation/simulatedCluster.ts`: `atomically`, an atomic `set`, `withSql`.
- `packages/adapters/src/remediation/gitPullRequest.ts`: the sync is one transaction.
- `infra/nginx/nginx.conf`: the timeouts above.
- `infra/README.md`: the R17 section notes the real drill and its command.

**Not touched:** `next.config.ts`, `commands.ts`, `liveRemediations.ts`, `liveAuth.ts`, `demo-mesh/runtime/*`, migrations.

## 7. Re-run

```bash
env -u NODE_ENV pnpm --filter web build          # safe while `next dev` runs (dev uses apps/web/.next/dev)
node scripts/serve-cluster.mjs --no-worker
node scripts/serve-cluster.mjs status
CHAOS_LB=1 CHAOS_LB_EVIDENCE_DIR=reports/test-evidence/load-balancer env -u NODE_ENV pnpm exec vitest run tests/chaos/chaos.test.ts -t R17   # about 4.5 min (180 s lease)
env -u NODE_ENV pnpm exec vitest run tests/contracts/gitops-sync-atomic.contract.test.ts tests/contracts/remediation.contract.test.ts tests/r11-wiring.test.ts tests/chaos/chaos.test.ts   # 30 passed, 3 skipped, 1 todo
```

**Optional:** `CHAOS_LB_TERMINATE_SESSIONS=1` also terminates the victim's blocked DB session. It was not run.

## 8. Instances left running

They are left running because they do not interfere with :3000 or the worker. The drill started both, detached, as its restart step, and they serve build 2.

| Instance | Supervisor | Server |
|---|---|---|
| api-3001 | pid 23212, `node scripts/serve-cluster.mjs start 3001` | pid 11120, `next start -p 3001` |
| api-3002 | pid 22476, `node scripts/serve-cluster.mjs start 3002` | pid 21368, `next start -p 3002` |

- **Logs:** `api-300{1,2}-restart.log`.
- **Stop:** `node scripts/serve-cluster.mjs kill 3001` and `kill 3002`, or `taskkill /PID <pid> /T /F`.

## 9. Limitations

- **Passive health checks only:** open-source nginx has no active probes. "Within its health-check interval" is read as `max_fails=2` within `fail_timeout=10s`, with the dead instance never serving and its attempts retried inline.
- **Re-probes are per worker:** each nginx worker keeps its own failure state, because the upstream has no `zone`.
- **The kill is timed with a row lock:** the process kill and the client disconnect are real.
- **Build 2 contains other agents' unfinished code.** The R17 path under test (`executeAction`, the idempotency store, the adapters) was the same as HEAD, apart from my fix and another agent's live-target guard, which does not apply to scenario A.
- **Unexplained instance deaths:** after run 3, both restarted instances exited with 0xC000013A (Ctrl+C / console close). The cause was not found. The instances for run 4 survived.
