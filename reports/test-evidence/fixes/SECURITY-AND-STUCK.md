# Security and stuck-incident fixes

Branch `live-demo-mesh`, working tree (not committed). Line numbers marked "HEAD" refer to commit `4e188be`; the others
to the working tree after these fixes. Other agents changed files at the same time (GitOps work, UI pages, core
severity); only the files listed under each fix were changed for it.

Evidence files in this folder:

| File | What |
|---|---|
| `vitest-regression-tests-verbose.txt` | Only the regression tests for these fixes, verbose (50/50) |
| `vitest-new-and-worker-replay.txt` | `tests/demo-mesh tests/web tests/worker tests/contracts/append-only tests/replay` |
| `vitest-contracts.txt` | All of `tests/contracts` (Postgres test DB `chabagan_test`) |
| `vitest-core-architecture-agent.txt` | `tests/core tests/architecture tests/agent` (one failure, not from these fixes; see the end) |
| `web-typecheck.txt` | `pnpm --filter web typecheck` (fails only in the other agent's in-progress GitOps files) |
| `web-typecheck-changed-files.txt` | `tsc` over the changed web files and everything they import (only error: the other agent's new `gitCli.ts`) |
| `worker-typecheck.txt` | `pnpm --filter worker typecheck` (clean) |
| `migration-009-apply.txt` | Migration 009 on the dev DB: recorded in `schema_migrations`, both triggers present |
| `stuck-incidents-recovered.txt` | INC-079, INC-098, INC-238 after the worker's sweep: API view, audit rows, notifications |
| `live-auth-curl.txt` | The live routes from localhost and from the LAN address |

---

## 1. Path traversal in the demo-mesh remediator (security, highest)

**Defect.** A remediation order's `objectKind`/`objectName` chose the file the remediator rewrites, with no check.

**Root cause.**
- `demo-mesh/runtime/remediator.mjs:130` and `:168` (HEAD): `const abs = rev?.abs ?? changes.codeFileOf(svc)` /
  `rev?.abs ?? changes.meshFileOf(order.objectKind, order.objectName)`. These go to
  `demo-mesh/runtime/changes.mjs:228` / `:232` (HEAD), which build the path with `join(meshDir, plural, \`${name}.json\`)` and
  `join(servicesDir, \`${service}.mjs\`)`. An `objectName` of `../../../x` leaves the folder. A `revisionId` naming a
  revision of another file also redirected the write, because `rev.abs` was used without a check.
- Server side: nothing checked the target. `apps/web/src/server/incidents/commands.ts:1084-1094` (HEAD) created the order from
  `action.target.kind/name`, which comes from ingested change revisions. `apps/web/src/server/liveRemediations.ts:25` (HEAD)
  served every row. Both routes were also open (defect 2).
- Related: the field path walk (`leafPath`/`setLeaf`) accepted `__proto__`, so a field could reach `Object.prototype` in the
  remediator process.

**Fix.**
- `demo-mesh/runtime/remediator.mjs`
  - New exported pure functions `resolveRemediationTarget(dirs, order)` (line 388) and `isInsideDir(dir, abs)` (line 368). The
    remediator uses only its own mapping: `Deployment` → `services/<name>.mjs`, a mesh kind → `mesh/<plural>/<name>.json` from
    `MESH_KINDS`. The name must match `/^[a-z0-9][a-z0-9-]{0,62}$/`. A field naming `__proto__`, `prototype` or `constructor` is
    refused. The resolved absolute path must stay inside that folder.
  - `apply()` (line 115) resolves the target before anything else. On refusal it reports the order `failed` with
    `refused: …; nothing was touched` and touches no file.
  - Deployment (line 150): always writes the resolved file. A revision recorded for another file is ignored.
  - Mesh (lines 191-192): the file (the revision's, the one found by `metadata.name`, or the resolved one) must be a `.json`
    inside that kind's own folder. A revision for a file elsewhere is ignored.
- `apps/web/src/server/liveTargets.ts` (new): `liveTargetProblem(kind, name, field)`. Kind must be one of `Deployment`,
  `DestinationRule`, `VirtualService`, `EnvoyFilter`, `ConfigMap`. The name uses the same DNS-label pattern. Reserved field keys are refused.
- `apps/web/src/server/incidents/commands.ts`: 1 import and two small guards.
  - In the execute **precondition**, a live-feed action with an invalid target fails as `PRECONDITION_FAILED`. Nothing is
    applied, and the existing path escalates the incident.
  - In `recordLiveOrder`, the same check runs before `liveRemediations.create`, so no such order is ever written.
- `apps/web/src/server/liveRemediations.ts`: the listing never serves an order with an invalid target. A pending one is
  closed as `failed` ("refused by the platform, not served …") with a `live_remediation_failed` audit event (actor
  `platform`). The audit write is shared with the report path (`auditReport`), which behaves as before.
- Docs: `demo-mesh/runtime/PROTOCOL.md` (how the target is resolved and refused), `docs/architecture.md`.

**Behaviour change, deliberate.** A live-feed action whose target kind the mesh cannot change (for example `Pod` or
`Rollout`) used to create an order the mesh was sure to fail ("unknown object kind"). It is now refused before anything is
applied, and the incident escalates. Valid kinds and names behave exactly as before. All existing `live_remediations` rows are valid
(checked: 1 row, `DestinationRule/ledger-service`).

**Regression tests.**
- `tests/demo-mesh/remediator-target.test.ts` (19 tests; imports the `.mjs`).
  - Each kind maps to its folder.
  - 13 hostile names are refused for 3 kinds: `../`, `..\`, absolute, drive letter, UNC, NUL, upper case, dots, 64 characters, and others.
  - Unknown, missing and non-string kinds and names are refused, and so are prototype keys.
  - `isInsideDir` rejects a sibling with the same prefix.
  - End to end: the real `startRemediator` loop runs against a fake platform serving three hostile orders: `../../../outside`, kind
    `Secret`, and a `revisionId` whose tampered revision points outside. All three are reported `failed`. `expectChange` is never called,
    the outside file is byte-identical, and no file is created.
  - Before the fix the same file fails 19/19, checked by running it against the HEAD remediator.
- `tests/web/live-security.test.ts`: `liveTargetProblem` accepts the demo-mesh objects and refuses traversal, unknown kinds
  and prototype keys. `listLiveRemediations` withholds invalid orders, fails the pending ones and audits them. A finished
  invalid order is only hidden.

## 2. Live endpoints open to the LAN

**Defect.** With `LIVE_INGEST_TOKEN` unset, `POST /api/live/runs`, `GET /api/live/remediations` and
`POST /api/live/remediations/{id}` accepted anyone. `next dev` binds every interface.

**Root cause.** `apps/web/src/server/liveAuth.ts:10` (HEAD): `if (!token) return true;`.

**What Next 16 exposes (researched).** A route handler gets a Web `Request`. `NextRequest.ip` no longer exists, and
`next/dist/server/web/spec-extension/request.d.ts` has no `ip`. Next's server fills the forwarding headers from the socket in
`node_modules/next/dist/server/base-server.js:617-620`:
`req.headers['x-forwarded-for'] ??= originalRequest.socket.remoteAddress` (same for `x-forwarded-host` from `Host`).
Because of `??=`, a client that sends its own `X-Forwarded-For` keeps it. The real remote address is therefore **not reliably
available**, and a header-based check stops accidental and casual access but not a client that forges the headers.

**Fix (minimal, keeps the zero-config demo).**
- `apps/web/src/server/liveAuth.ts`: with no token, `liveAuthorised` → `isLoopbackRequest` (line 35). It requires all of the following:
  - every `x-forwarded-for` hop is loopback (127/8, `::1`, `::ffff:127.x`); a missing header counts as not local;
  - `Host` and `x-forwarded-host` are loopback names (`localhost`, 127/8, `[::1]`);
  - any `Origin` is a loopback origin (`null` is refused), and `Sec-Fetch-Site` is not `cross-site`.

  The 401 message tells the caller how to fix it. The token path is unchanged.
- This stops other machines calling the LAN address, a remote client that forges only one header, and browser pages
  of other sites posting to localhost (CSRF, DNS rebinding). A client that forges both `Host` and `X-Forwarded-For`
  is **not** stopped. That limit is written in `liveAuth.ts`, `README.md`, `docs/architecture.md`, `demo-mesh/README.md`
  and `demo-mesh/runtime/PROTOCOL.md`, all of which now say to **set `LIVE_INGEST_TOKEN` whenever the platform is reachable from other machines**.
- `demo-mesh/start.mjs`: the startup banner now prints a `token` line. Without a token, it notes this is fine on one machine. If
  `--platform` is not loopback, it warns in yellow that the platform will refuse the calls. The mesh calls `http://localhost:3000` by default,
  so it keeps working. This was checked live: snapshots kept arriving after the change (`live-auth-curl.txt`).

**Regression test.** `tests/web/live-security.test.ts`:
- loopback callers are accepted (IPv4, IPv6 and mapped addresses; `localhost`, `127.0.0.1` and `[::1]` hosts);
- LAN callers are refused, including a forged XFF with the real Host, a forged Host with the real socket address, and a non-local hop;
- unknown addresses, cross-site `Origin`/`Sec-Fetch-Site`, `null` origin and look-alike hostnames are refused;
- with the token set, the bearer is required even from loopback.

**Live check** (dev server, token unset): localhost 200, 127.0.0.1 200, LAN address 401, LAN with forged XFF 401,
cross-site Origin 401 (`live-auth-curl.txt`).

## 3. Stuck incidents (INC-079, INC-098 in EXECUTING; INC-238 in ATTRIBUTING, about 14 h)

**State before** (from `GET /api/incidents/<id>` at 23:43Z):
- INC-079 EXECUTING since 08:44:47Z. The last events are `approval_decided` (approved ACT-1-2, by the test actor `autoagent`)
  and `status_changed → EXECUTING`.
- INC-098 EXECUTING since 08:48:56Z (same pattern).
- INC-238 ATTRIBUTING since 09:38:55Z. The last event is `incident_reopened` by `sre-demo` ("UO errors are back"), after it had resolved.
- `idempotency_keys`: none for INC-079 or INC-098, so the execute request never arrived. INC-238's earlier action key is `DONE`.

**Root cause.**
- `apps/web/src/server/incidents/commands.ts:633` `decideApproval` (HEAD) moves the incident to EXECUTING on approval
  (core `approve: AWAITING_APPROVAL → EXECUTING`, `packages/core/src/lifecycle/machine.ts:125`). The action itself only runs on a
  separate `POST /actions` (`executeAction`, `commands.ts:811`).
- `patchIncident` reopens to ATTRIBUTING (`machine.ts:135`). ATTRIBUTING is left only by `attribute`/`decline`, which
  only a human `POST /attribution` performs for a reopened incident.
- If that second request never comes (here: interrupted test runs), nothing moves the incident on.
- The only bounded wait in the worker was the approval sweep, `apps/worker/src/approvalTimeout.ts:74` (HEAD):
  `WHERE status = 'AWAITING_APPROVAL'`. The platform-owned states EXECUTING and ATTRIBUTING had no bound. This breaks the spec: "watch a
  failed remediation escalate … rather than retrying indefinitely", and "a queued action that is interrupted is retried
  without applying its side effect twice".

**Fix (reuses the existing sweep; no parallel mechanism).**
- `apps/worker/src/stallTimeout.ts` (new), `sweepStalledIncidents` (line 88). It follows the approval sweep's pattern exactly:
  - candidates by status; each in its own transaction;
  - `FOR UPDATE SKIP LOCKED` plus a status re-check;
  - the core lifecycle command through `dispatch()` on the folded stream;
  - `PgIncidentStore.append` with `expectedVersion`, which writes `history_events` (audit) and the on-call `outbox` notification in the same transaction;
  - actor `SCHEDULER` (imported from `approvalTimeout.ts`).
- What it does:
  - `EXECUTING` with no progress past the bound → core `escalate` → `ESCALATED`. The action is never re-run. The reason states
    what the idempotency record shows: never started, executor died with an expired lease (a retry with the same key
    takes the lease over and applies at most once), or ran but not recorded. It is skipped while an idempotency lease
    is live or a saga step is queued (in flight, not stalled).
  - `ATTRIBUTING` past the bound → core `decline` → `NEEDS_REVIEW`. This is the only platform exit from ATTRIBUTING; the core does
    not allow `escalate` from it, and the core was not changed. The reason names the earlier cause that was not re-confirmed.
  - The payload records `trigger: "stall_timeout"`, `stalledStatus`, `stalledMs`, `timeoutMs`, `lastProgressAt`, `actionId`, `finding`,
    the idempotency rows, and the worker id.
- Bound: wall time since the last recorded event (`incidents.updated_at`). Timeout comes from `STALL_TIMEOUT_MS`, else platform config
  `safety.stallTimeoutMinutes`, else 15 min. 15 min is well above the Git-PR lease of 180 s.
- `apps/worker/src/index.ts`: `sweepApprovals()` calls `sweepStalled()` (line 100) on the same tick, with the same
  `APPROVAL_SWEEP_MS`/`APPROVAL_SWEEP_INCIDENTS` controls. New stats `stallSweeps`, `stallRecoveries` and `stallTimeoutMs` go into the
  heartbeat, and a JSON log line `stall_timeout` is written per recovery.

While this work was going on, the GitOps agent added a skip to `stallTimeout.ts` for incidents whose real GitOps remediation is
still in progress. The GitOps driver bounds its own waits, so the sweep leaves those incidents alone.

**Regression test.** `tests/worker/stall-timeout.test.ts` (6 tests, real event store in `chabagan_test`). Incidents are
driven through the real core commands.
- An EXECUTING incident whose execution never started is left alone while fresh. Past the bound it is ESCALATED by the scheduler, with no
  `action_executed` event, plus the `history_events` row and one outbox notification. A second sweep changes nothing.
- An executor that died with an expired lease is named in the finding.
- A live lease leaves the incident EXECUTING.
- A reopened incident stuck in ATTRIBUTING goes to NEEDS_REVIEW, with the scheduler as the actor and an audit row.
- Three workers sweeping three incidents at once produce exactly one transition each.
- Timeout resolution.

**Demonstration on the real DB, done by the mechanism with no manual SQL** (`stuck-incidents-recovered.txt`). Saving
`apps/worker/src/index.ts` made the running `pnpm worker` (`tsx watch`) restart with the new sweep. Its first tick, at
2026-12-04T23:55:50Z, by worker `worker-munnamiraz-17820`:
- INC-079 EXECUTING → **ESCALATED**: "Execution of ACT-1-2 did not complete: no progress for 911 min (bound 15 min); the
  action was never started (no idempotency reservation exists) … the action was not re-run; a human resumes and re-plans."
- INC-098 EXECUTING → **ESCALATED** (same finding, 907 min).
- INC-238 ATTRIBUTING → **NEEDS_REVIEW**: "Attribution did not finish (the earlier cause EnvoyFilter/edge-local-ratelimit
  local_rate_limit.token_bucket.max_tokens was not re-confirmed): no progress for 857 min …".

Each has `history_events` rows by `scheduler` with `trigger = stall_timeout`, and an on-call notification that the worker has
already dispatched. INC-502 is in EXECUTING since 23:51Z. That is new work from another agent, still within the bound, and it was
correctly left alone.

**Not covered (follow-up).** VERIFYING, PLANNING and NEEDS_REVIEW wait for people by design and have no bound here.
An incident left in VERIFYING because nobody re-checks it is a candidate for the same sweep if the team wants that.

## 4. TRUNCATE on the append-only history tables

**Root cause.** `packages/adapters/src/db/migrations/001_init.sql:122` and `002_incidents.sql:31` (HEAD) install only
`BEFORE UPDATE OR DELETE … FOR EACH ROW` triggers. TRUNCATE fires no row trigger.

**Fix.** `packages/adapters/src/db/migrations/009_append_only_truncate.sql` (new):
`BEFORE TRUNCATE … FOR EACH STATEMENT` triggers on `history_events` and `incident_events`. They reuse the existing
`*_append_only()` functions, so the message is `"<table> is append-only: TRUNCATE is not allowed"`. The migration is idempotent
(`DROP TRIGGER IF EXISTS` / `CREATE TRIGGER`), like 001/002. It also documents what remains: the owner role can drop triggers.

**Applied to the dev DB.** Through the project's runner `migrate()`. By the time the scratchpad script ran (it calls `migrate()` on
a folder holding only 009, so no 010+ migration could be applied by it), `schema_migrations` already had
`009_append_only_truncate.sql` (applied_at 23:52:09Z). Another process's startup `migrate()` had picked it up first: the
worker or dev server, which also applied the other agent's `010_gitops.sql` at 23:50:10Z. Both triggers are present
(`migration-009-apply.txt`). No data was touched.

**Test DB cleanup.** `tests/contracts/pg.ts` `resetScenarioTables` truncates only the scenario tables with `CASCADE`. Neither
history table has a foreign key to them, so the cascade never reaches them, and the cleanup needed no change.

**Regression test.** `tests/contracts/append-only.contract.test.ts` (7 tests).
- 009 is recorded and both triggers exist.
- For each table, `TRUNCATE`, `TRUNCATE … RESTART IDENTITY CASCADE` and `TRUNCATE scenario_runs, <table> CASCADE` are refused.
  Each attempt runs in a transaction that is always rolled back, so a regression could not wipe the test DB.
- UPDATE and DELETE are still refused, and the rows survive.
- `resetScenarioTables` still works, checked inside a rolled-back transaction.

---

## Test results

See the files listed at the top. Summary:

- **Regression tests for these fixes: 50/50 pass** (`vitest-regression-tests-verbose.txt`): `tests/demo-mesh/remediator-target`,
  `tests/web/live-security`, `tests/worker` (approval-timeout, notify-relay, stall-timeout), `tests/contracts/append-only`.
- `tests/demo-mesh tests/web tests/worker tests/contracts/append-only tests/replay`: 85 passed, 2 failed
  (`vitest-new-and-worker-replay.txt`). Both failures are in `tests/demo-mesh/gitops-controller.test.ts`, the other agent's new,
  in-progress test file (30 s timeouts). The replay suite passes.
- `tests/contracts` (full): 252 passed, 5 skipped, 1 todo, 5 failed (`vitest-contracts.txt`). All 5 failures are in
  `tests/contracts/gitprovider.local.contract.test.ts`, the other agent's new GitOps provider test (30 s timeouts). Every existing contract
  test passes, and so does `append-only.contract.test.ts`.
- `tests/core tests/architecture tests/agent`: 604 passed, 1 failed. The failure is
  `tests/core/pipeline-split.test.ts > scenario N`, where the expected severity reason text differs. The new reason text ("Latency SLI …
  fires at tier 1 …") comes from `packages/core/src/impact/severity.ts`, which another agent is changing in the working tree.
  None of these fixes touch `packages/core`.
- `pnpm --filter web typecheck`: every error is in the other agent's in-progress GitOps files (`src/server/gitops/*`,
  `src/app/api/gitops/*`, `src/app/api/incidents/[id]/gitops/*`, `packages/adapters/src/git/gitCli.ts`). `tsc` over the
  files changed here and their imports reports only the `gitCli.ts` error. `pnpm --filter worker typecheck` is clean.

## Files changed for these fixes

- `demo-mesh/runtime/remediator.mjs`: target resolver and confinement
- `demo-mesh/start.mjs`: token banner and warning
- `demo-mesh/runtime/PROTOCOL.md`, `demo-mesh/README.md`, `README.md`, `docs/architecture.md`: docs
- `apps/web/src/server/liveTargets.ts` (new): kind and name validation
- `apps/web/src/server/liveAuth.ts`: loopback-only without a token
- `apps/web/src/server/liveRemediations.ts`: listing validation and the shared audit helper
- `apps/web/src/server/incidents/commands.ts`: 1 import and 2 guards (precondition and `recordLiveOrder`)
- `apps/worker/src/stallTimeout.ts` (new), `apps/worker/src/index.ts`: stall sweep on the existing tick
- `packages/adapters/src/db/migrations/009_append_only_truncate.sql` (new)
- Tests (new): `tests/demo-mesh/remediator-target.test.ts`, `tests/web/live-security.test.ts`,
  `tests/worker/stall-timeout.test.ts`, `tests/contracts/append-only.contract.test.ts`
