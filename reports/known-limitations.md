# CHA-BAGAN OPS AI: known limitations (final)

- **Tree:** branch `live-demo-mesh`, base `4e188be`, plus today's uncommitted fixes.
- **Evidence paths** are under `reports/test-evidence/` unless they start with a repo folder or `reports/`.
- **Labels:**
  - **SIMULATED:** a stand-in by design, which the spec allows if it is labelled (L1010).
  - **MOCKED:** tested only against a fake of an external API.
  - **NOT EXERCISED:** the code or a test exists, but it was not run against the real thing.
  - **GAP:** missing or weak behaviour.
  - **BLOCKED:** needs something this machine does not have.
- Items fixed today are listed at the end under **Fixed today**, with their evidence.

## A. Data and inputs

| # | Limitation | Label | Impact | Evidence | Exact next step |
|---|---|---|---|---|---|
| L-A1 | **The scenario fixtures are team-generated, not official.** The organisers shipped none. `fixtures/*.json` are built by `scripts/fixtures/generate.ts` and `generate-advanced.ts` (seed 42, errata-corrected), with extra columns. I–R are the team's reconstructions. | SIMULATED | Every A–R number (14.2%, 142×, calibration 14/14 …) is measured on our own reconstruction. `check-spec-columns` (strips the data to the Appendix A columns; part of `pnpm check`) lowers the risk from the extra columns. | `reports/initial-audit.md` §1; `final/check.log` ("ALL SPEC-COLUMN CHECKS PASSED (24 scenarios…)") | When official fixtures arrive, put them in `fixtures/` and run `pnpm check && pnpm check:replay && node reports/test-evidence/final/replay-scenarios.mjs`. Record the diffs. |
| L-A2 | Calibration (R14) uses self-generated ground truth. | SIMULATED | The precision and abstention rates are not independent measurements. | `final/check.log` (check-advanced R14) | Re-measure against the official ground truth if it is released. |
| L-A3 | Only seed 42 was exercised. | GAP | The "rephrasing changes the analysis" check (L947) has weak coverage. | `final/check.log` header lines | `pnpm fixtures` with 2–3 more seeds, then `pnpm check`. Save the logs. |

## B. Identity and access

| # | Limitation | Label | Impact | Evidence | Exact next step |
|---|---|---|---|---|---|
| L-B1 | **No login, sessions or authentication.** The actor is a directory id in the request body, and the role comes from the hardcoded 8-id directory (`apps/web/src/server/incidents/actors.ts`). The UI has an "Acting as" selector. The spec allows role switching (L186, L1122). Today unknown and reserved ids, CSRF and non-JSON bodies were closed (Fixed today F1–F3). | SIMULATED (spec-permitted) | Anyone who can reach the API can **claim** any directory id, for example `platform-demo`. The role checks are real but rest on that claim. | `safety/after-fix/01-identity.md`; `final/check:api-security.log` | Present it as "simulated identity". For production: OIDC or a session in Next middleware that derives `actor` from the session, never from the body. |
| L-B2 | **The live routes without a token are loopback-only, judged from headers.** Next 16 does not expose the socket address reliably. A client that forges both `Host` and `X-Forwarded-For` passes. | GAP (documented) | Fine on one machine. Not a security boundary on a shared network. | `fixes/SECURITY-AND-STUCK.md` §2; `apps/web/src/server/liveAuth.ts` | Set `LIVE_INGEST_TOKEN` (the same value for demo-mesh) whenever the platform is reachable from other machines. Bind the dev server to 127.0.0.1 for demos. |
| L-B3 | `GET /api/settings` publishes which ids hold which roles. | GAP (LOW, given L-B1) | It tells a caller which id to claim. | `reports/initial-audit.md` §5 | Remove it when real authentication exists. |

## C. AI and reasoning

| # | Limitation | Label | Impact | Evidence | Exact next step |
|---|---|---|---|---|---|
| L-C1 | **The LLM path was never exercised.** `GEMINI_API_KEY` and `DEEPSEEK_API_KEY` are placeholders, which `usableKey()` rejects. `readyz` reports `reasoning … GEMINI_API_KEY is not set`, and every agent run used the rules adapter. The live reasoning contract tests are skipped. | BLOCKED | "Agentic AI" in this build is deterministic and rule-based. The Gemini and DeepSeek adapters, breaker and timeout are untested against a real model. The guardrails were tested with the scripted `fault` adapter. | `reports/initial-audit.md` §7; `final/check:api.log` (readyz line); `final/test.log` (skips) | Put a real `GEMINI_API_KEY` or `DEEPSEEK_API_KEY` in `.env` (never commit it). Run `RUN_LIVE_LLM=1 pnpm exec vitest run tests/contracts/reasoning.contract.test.ts`, then `pnpm check` and a Q/R agent run over HTTP. Save the outputs. |
| L-C2 | The agent's tools are read-only views of the stored run. `open_revert_pr` is a dry-run preview. | SIMULATED (by design, R15) | The agent never changes state. Its "actions" are proposals. | `reports/initial-audit.md` §7 | None needed. Describe it this way. |
| L-C3 | **The emergency guard is case-sensitive** (`^EMERGENCY-`). `emergency-4815: …` executes autonomously at L3. | GAP (decision) | A lower-case emergency mitigation could be auto-reverted. | `safety/transcripts/02b-emergency-l3-core-probe.txt`; `config/platform.json` unchanged | Decide against the spec wording. If it is a gap, make `safety.emergencyPattern` case-insensitive and add a `check-safety` case. |
| L-C4 | **Scenario R over HTTP** runs with the rules adapter. The faulty-model guardrails are shown offline only. | NOT EXERCISED (over HTTP) | Scenario R is PARTIAL in the HTTP replay. | `final/scenarios/R.json`; `final/check.log` (check-agent) | Restart the server with `REASONING_ADAPTER=fault`, replay R and run the agent. Save the trajectory. |

## D. Telemetry and observability

| # | Limitation | Label | Impact | Evidence | Exact next step |
|---|---|---|---|---|---|
| L-D1 | **The running app reads telemetry from Postgres** (`TELEMETRY_ADAPTER` unset). The live PromQL, LogQL and TraceQL reader is proven against the real stack, but no incident in this session was attributed from it. | GAP (config) | R9 is PARTIAL. | `observability/r9-live-stack-vitest.txt` (13/13); `observability/SUMMARY.md` | Start the app with `TELEMETRY_ADAPTER=live`, replay A over OTLP, open the incident and save `/api/health` plus the incident JSON. |
| L-D2 | **demo-mesh bypasses the OTel Collector.** It pushes JSON snapshots over HTTP straight into Postgres. | GAP | The real system's telemetry never goes through the Collector, Prometheus, Loki or Tempo. R7 is shown on replayed telemetry. | `reports/initial-audit.md` §8 | Add OTLP export to the demo-mesh services, or document it as a deliberate shortcut. |
| L-D3 | **R13:** WorkerStalledOrQueueAged and SelfHealReverted were not driven fresh (history and promtool only). **No Alertmanager**, so "firing" means Prometheus `/api/v1/alerts`. | NOT EXERCISED | Two of the three 14B alerts were not shown live today. | `observability/r13-*.txt` | Stop the worker past the threshold and capture fire and clear. Run the GitOps self-heal step of `pnpm check:gitops` and capture SelfHealReverted. Add Alertmanager if paging is in scope. |
| L-D4 | Self-telemetry health (`telemetryHealth()`) is not exposed on `/api/readyz`. | GAP (LOW) | `readyz` cannot show that the platform's own telemetry export is degraded. | `observability/SUMMARY.md` "Not changed" | Add it to the `readyz` dependency list. |
| L-D5 | **The file-backed fixture adapter for the telemetry ports is missing** (`it.todo`). Fixture mode reads the Postgres copy. | GAP | Section 19 (L1416) is PARTIAL. | `tests/contracts/telemetry.contract.test.ts:219` | Implement it in `packages/adapters/src/fixtures`, or record the deviation in an ADR. |
| L-D6 | Exemplars were missing on an older Prometheus run A. A fresh replay has them. | GAP (data age) | Old runs cannot join metric to trace by exemplar. The gap is reported. | `observability/r9-check-live-existing-run-A.txt` | Use a fresh replay for demos. |

## E. Remediation, Git and GitOps

| # | Limitation | Label | Impact | Evidence | Exact next step |
|---|---|---|---|---|---|
| L-E1 | **The GitHub provider is tested only against a mocked GitHub API.** There are no credentials, no `gh` CLI and no `GITHUB_TOKEN` on this machine. | MOCKED | The real GitHub path (PR, checks, merge, App tokens) is not live-verified. | `gitops/wp2.txt` (14 passing `[MOCKED GitHub API]` tests) | Create a fine-grained token limited to one throwaway repository. Set `GITOPS_GITHUB_ENABLED=1` and reference the token by env var name. Connect the repository in `/settings/gitops` and run the loop against it. Never commit the token. |
| L-E2 | **Replays A–R still use the simulated Git-PR adapter:** a PR is a DB row, CI is canned, and the merge SHA is random. Working-tree live mode with no GitOps connection also falls back to it for `git_pr` actions, so a live record can still show a simulated "PR #… in k8s-audit/payments". | SIMULATED | The real Git path applies only when an enabled connection manages the target (`apps/web/src/server/gitops/route.ts`). | `reports/gitops-design.md` §0, §11; `final/check:api.log` ("PR #… opened on revert/…") | Label the simulated PR as "simulated" in the UI and API. For live demos, run demo-mesh with `--gitops`, or set `REMEDIATION_GIT_ADAPTER=real` so that an unconnected `git_pr` is refused, not simulated. |
| L-E3 | **The real GitOps loop was run end to end on one path only:** the local provider, one object (`DestinationRule/ledger-service` connection pool) and the happy path. Two runs passed (INC-580; INC-647 on the finished tree). The CI-failure compensation, the stale or moved head, and merge conflicts are covered by contract tests against real local git, not by the e2e script. | NOT EXERCISED (e2e for the failure paths) | The failure paths have not been shown through the running app and controller. | `final/check-gitops.log`; `gitops/e2e-check-gitops.log`; `gitops/wp2.txt` (driver contract: CI failure closes the PR, deletes the branch and escalates) | Extend `scripts/check-gitops-loop.ts` with a CI-failing break (a planted invalid value) and a conflicting commit pushed after approval. Save the logs. |
| L-E4 | **Working-tree mode:** the demo-mesh remediator rewrites the live file in place, with no commit, and reverts only the attributed leaves (only if the value still equals `fromValue`). In GitOps mode, live writes to managed objects are refused (`GITOPS_OWNED`), and the PR reverts the commit's sibling fields too. | SIMULATED (documented) | In working-tree mode "never mutate live directly" is not met, and an unattributed field of the same bad change stays broken. | `demo-mesh/runtime/remediator.mjs`; `gitops/wp3.txt`; `gitops/e2e-check-gitops.log` §4, §8; `final/check-live.log` §5 (after the order: "http1MaxPendingRequests is 0 (the order reverts the attributed field only)") | Use GitOps mode (`pnpm mesh:gitops-init`, `pnpm mesh --gitops --self-heal`) for demos of R11. |
| L-E5 | In live mode the `k8s_audit` and `flags` sources are synthetic labels on real file edits. There is no Kubernetes, Argo CD, Flux or flag service. The GitOps controller is a local stand-in (`demo-mesh-sync`, Argo- or Flux-style) syncing a local bare repository. | SIMULATED (spec allows a local stand-in, L292–293) | R10 and R11 run against stand-ins, not real cluster controllers. | `reports/initial-audit.md` §9; `gitops/wp3.txt` | Label it in demos. Wire real readers only if a cluster is in scope. |
| L-E6 | The self-heal flap (about 0.7% ↔ 14% with growing backoff, errata #9) is never produced. The platform refuses, and the controller re-applies Git after one backoff. | SIMULATED | Scenario G proves the refusal and a single self-heal, not the oscillation. | `final/check:api.log` (INC-605); `gitops/wp3.txt` | Acceptable. Say so. |
| L-E7 | The Istio/Envoy mesh is emulated (`demo-mesh/runtime/sidecar.mjs`). The mesh config is Istio-like JSON. | SIMULATED (spec-allowed) | Response flags and pool behaviour are emulated, though measured. | `reports/initial-audit.md` §13 | None. Describe it this way. |
| L-E8 | No fixture has a closed sync window. The closed-window behaviour is shown by the demo-mesh controller test and unit tests only. | GAP (LOW) | "Sync window recognised" has no scenario-level demonstration. | `gitops/wp3.txt` ("a closed sync window defers both sync and self-heal") | Add a variant fixture with a closed window, plus a `check-variants` assertion. |

## F. Platform, API and UI behaviour

| # | Limitation | Label | Impact | Evidence | Exact next step |
|---|---|---|---|---|---|
| L-F1 | **GET creates incidents:** `GET /api/incidents` (`triageRecentRuns`) and the incident page (`ensureIncidentForRun`) do lazy triage. | GAP (MEDIUM) | Crawlers, prefetches and monitors can open incidents. It also slows cold renders (L-F2). | `reports/initial-audit.md` §4 | Move triage to snapshot ingest or the worker, and make GETs read-only. |
| L-F2 | **A cold `/incidents` render is slow:** about 14–24 s in dev (23.6 s recorded) because 19 scenarios are analysed on a cache miss, plus the GET-side triage. 30–56 s cold in production through nginx, where the 30 s `proxy_read_timeout` cut one response. Warm: 0.2–0.5 s. | GAP (MEDIUM, demo risk) | First page loads time out or look hung. | `ui/browser/SUMMARY.md`; `load-balancer/SUMMARY.md` §1 | Cache or precompute the scenario analyses. Fix L-F1. Warm the pages before a demo. |
| L-F3 | **R17 routing under a kill is flaky.** Run 4: 0 non-2xx of 1,434. The last run: 314 non-2xx of 3,232 (4 × 504, then about 300 × 502 while the cold-started survivor stopped answering for about 20 s). Open-source nginx has passive health checks only. | GAP (flaky) | R17 is PARTIAL. The UI can see 502s during failover if the survivor stalls. | `fixes/replay-recovery-drill.log`; `load-balancer/drill-run-4.log` | Re-run `CHAOS_LB=1 … vitest run tests/chaos/chaos.test.ts -t R17` with both instances warmed. Profile the survivor's stall. Consider an upstream `zone` and a longer `fail_timeout`. |
| L-F4 | **14C, Postgres down → read-only mode labelled:** not verified (`it.todo`). | NOT EXERCISED | Fail-closed behaviour when the platform's own DB is down is unproven. | `tests/chaos/chaos.test.ts:351` | Implement the chaos test: stop the Postgres container and assert the labelled degraded `/api/health` and refused writes. |
| L-F5 | **The worker is a hard dependency:** outbox, approval and stall sweeps, and now the GitOps driver. | GAP (operational) | Without `pnpm worker`, notifications, escalations and the GitOps loop stop. `readyz` flags it. | `reports/initial-audit.md` §12; `gitops/e2e-check-gitops.log` §2 | Start the worker in every run script. Watch `WorkerStalledOrQueueAged`. |
| L-F6 | The append-only history is still partial: the app's DB role owns the tables (so it can drop triggers), and `incidents.state` is a mutable projection. TRUNCATE is now blocked. | GAP (LOW) | Tamper resistance is not absolute. | `fixes/SECURITY-AND-STUCK.md` §4 | Use a separate owner role. Grant the app INSERT and SELECT only on the history tables. |
| L-F7 | VERIFYING, PLANNING and NEEDS_REVIEW have no stall bound (they wait for people by design). | GAP (LOW) | An incident nobody re-checks can sit in VERIFYING. | `fixes/SECURITY-AND-STUCK.md` §3 "Not covered" | Extend `stallTimeout.ts` to VERIFYING if wanted. |
| L-F8 | Invalid `limit` query values are ignored (`limit=abc` → 200). | GAP (LOW) | Inconsistent with the strict body validation. | `safety/transcripts/06-input-validation.md` §6.36 | Return 422 `INVALID_FILTER` from `apps/web/src/app/api/incidents/route.ts`. |
| L-F9 | The notifier is console-only by default (the webhook needs `NOTIFY_WEBHOOK_URL`). | SIMULATED | Paging is a log line. | `reports/initial-audit.md` §12 | Set a webhook for the demo if needed. |
| L-F10 | No retention for live runs (one every ~30 s). `/audit` renders about 917 KB. | GAP (LOW) | DB growth and slow pages over long demos. | `reports/initial-audit.md` §6, §3 | Add retention and pagination. |
| L-F11 | No CI pipeline (`.github/` absent). `docs/gitops/validate-mesh.github-actions.yml` is a sample for the mesh repository, not this repo's CI. | GAP | Regressions can land unnoticed. | `reports/initial-audit.md` §17 | Add a workflow: typecheck, vitest with a Postgres service, `pnpm check`. |
| L-F12 | `IncidentCommand` does not drive the HTTP routes. | GAP (architecture) | Section 19 is PARTIAL. | `reports/requirement-matrix.md` §19 row | Route the commands through the bus, or record the deviation in an ADR. |
| L-F13 | UI cosmetics from the browser pass. The LIVE "quiet windows" footer, a wrapped chip, a squeezed cause card on INC-580, "LED…" on the topology, counts that differ across pages, and an unhelpful hint on `/?s=ZZZ` were **not re-checked one by one** after polish. | GAP (LOW) | Visual inconsistency in demos. | `ui/browser/SUMMARY.md`; `ui/browser/after-polish/` (0 errors, titles fixed) | Walk the list against the after-polish screenshots and fix the ones that remain. |
| L-F14 | Hygiene: a default DB password is committed in `docker-compose.yml` and as a test fallback. Commit-author emails appear in `/api/revisions`. | GAP (LOW) | Fine locally. Not for shared deployments. | `reports/initial-audit.md` §18.14 | Move them to env-only. Redact emails in API output. |

## G. Demo database state left by today's runs

| # | Limitation | Label | Impact | Evidence | Exact next step |
|---|---|---|---|---|---|
| L-G1 | Test and drill incidents remain in the demo DB: INC-502, 513, 518, 537, 538, 555, 571, 593, 594, plus the check-script incidents (INC-5xx–6xx). | GAP (LOW) | Lists and counts include test artefacts. | `load-balancer/SUMMARY.md` §5; `final/*.log` | Leave them (history is append-only), or filter by run id in demos. |
| L-G2 | Two GitOps connections share `local/demo-mesh-mesh`: one enabled, one disabled from the first test run. | GAP (LOW) | Confusing on `/settings/gitops`. | `ui/browser/SUMMARY.md` | Delete the disabled one through the connections API, or leave it disabled. |
| L-G3 | The api-3001 and api-3002 production instances were left running, serving the last build. | GAP (LOW, operational) | They serve an older build than the dev server if the code changes again. | `load-balancer/SUMMARY.md` §8; `fixes/api-300{1,2}-restart.log` | Run `node scripts/serve-cluster.mjs kill 3001` and `kill 3002` when done, or rebuild before the next drill. |
| L-G4 | **The `wp4-probe` controller-status row was left in the demo DB.** It shows "healthy" next to "stale" on `/settings/gitops`. Deleting it was blocked by permissions in the agent session. | GAP (LOW) | A phantom controller on the GitOps settings page. | `ui/browser/SUMMARY.md` | Run as the DB owner: `DELETE FROM gitops_controller_status WHERE controller = 'wp4-probe';` Optionally also `DELETE FROM gitops_sync_reports WHERE controller = 'wp4-probe';` (no foreign key links the two). |

---

## Fixed today (removed from the open list)

| Former limitation | Fix | Evidence |
|---|---|---|
| A self-named `verifier` could post fabricated healthy snapshots with `hold_ms:0`, and a human then closed a 100%-down incident | Reserved ids → 403 `RESERVED_ACTOR`; snapshots need a directory human; `hold_ms` floor of 120 s | `safety/after-fix/01-identity.md` #6–19 |
| Ids outside the directory (`mallory`, `gpt-4o`) acted as humans | 403 `UNKNOWN_ACTOR` at every human checkpoint | `safety/after-fix/01-identity.md` #20–31 |
| Cross-origin `text/plain` requests accepted (CSRF) | 415 for non-JSON bodies; 403 `CROSS_ORIGIN` | `safety/after-fix/01-identity.md` #32–39 |
| Live endpoints open to the LAN without a token | Loopback-only without a token (residual: L-B2) | `fixes/live-auth-curl.txt` |
| demo-mesh remediator path traversal | Target resolver, inside-folder check, server-side target validation | `fixes/SECURITY-AND-STUCK.md` §1; `gitops/wp3.txt` |
| Stuck EXECUTING and ATTRIBUTING incidents (INC-079, INC-098, INC-238) | Worker stall sweep | `fixes/stuck-incidents-recovered.txt` |
| TRUNCATE not blocked on the history tables | Migration 009 | `fixes/migration-009-apply.txt` |
| Unknown fields accepted on scenario play | 422 `UNKNOWN_FIELD` / `NOT_REPLAYABLE` | `safety/after-fix/01-identity.md` #40–41 |
| Paraphrased injections 4/8 unflagged | Detector extended (8/8) | `safety/after-fix/05d-injection-paraphrase-probe.txt` |
| K, M, N, O findings missing from the API incident | Part II stages persisted and served | `fixes/scenario-parity.txt`; `final/scenarios/{K,M,N,O}.json` |
| R7 outage drill never run; outage windows read as fully live | `tests/chaos/collector-outage.test.ts`; `read.ts` outage gap | `observability/r7-collector-outage-AFTER-fix.txt` |
| R9 live adapters never exercised | `tests/observability/live-stack.test.ts` 13/13 (the app default is still Postgres: L-D1) | `observability/r9-live-stack-vitest.txt` |
| R17: the load balancer returned 502 (no instances); kill drill not run; half-revert after a kill; survivor ejected by nginx; replay of a DONE key never completed the incident | Instances running; drill implemented; atomic sync; nginx timeouts; completion recovery (residual: L-F3) | `load-balancer/SUMMARY.md`; `fixes/replay-recovery*.{txt,log}` |
| R13 alerts never observed firing | SLOPageBurn fired and cleared live; promtool tests (residual: L-D3) | `observability/r13-*.txt` |
| Git PR, CI, merge and sync entirely simulated; no way to connect a repository | Real local GitOps loop, connections API and `/settings/gitops` (residual: L-E1, L-E2, L-E3) | `gitops/e2e-check-gitops.log`; `gitops/wp1–4.txt` |
| demo-mesh never emitted `gitops` change events | GitOps controller reports sync revisions with author, merger and separate times | `gitops/wp3.txt` |
| GitOps loop defects: grouping key ignored the revision; an overwritten revision ranked first; commit revert covered one field | `service.ts` causeKey; `candidates.ts` superseded ordering; `siblingRevertChanges` | `gitops/e2e-check-gitops.log`; `tests/core/candidates-superseded.test.ts` |
| UI: `/incidents/INC-nnn` not routable; `/agent?s=R8-72H` server error; misleading "fixture missing"; `/agent?s=LIVE` unavailable; generic tab titles | Scenario-state resolver and notices; per-page titles | `ui/after-fix/summary.csv`; `ui/browser/after-polish/` |
