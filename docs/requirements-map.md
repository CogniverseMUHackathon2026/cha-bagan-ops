# Requirements map

This page maps every requirement (R1–R17) and every scenario (A–R) to three things:

- The code that implements it.
- The test that checks it.
- How to see it in the demo.

Paths are relative to the repo root. `core/` means `packages/core/src/` and `adapters/` means `packages/adapters/src/`.

Status:

- **done**: the behaviour is implemented and covered by a test or check script.
- **partial**: the main path works and a named piece is missing.
- **in progress**: the code exists but is not wired end to end yet.

All numbers are from the shipped fixtures (seed 42). They are derived by the code from the raw records, not hard-coded. Run `pnpm fixtures` with another seed and the tests still pass.

Demo URLs assume `pnpm dev` on http://localhost:3000. Through nginx, use http://localhost:8088. Pages take `?s=<scenario>` (A–H).

---

## Part I: R1–R6

| Req | What it asks | Where in the code | Tests | How to see it | Status |
|---|---|---|---|---|---|
| **R1** Honest SLI | Edge SLI with exclusions, each counted and with a counterfactual. 30-day budget. 4-tier burn ladder. All in config. | `core/slo/sli.ts`, `core/slo/exclusions.ts` (`EXCLUSION_RULES`), `core/slo/evaluate.ts`, `core/config.ts`, `config/platform.json` | `tests/core/slo.test.ts` | `/?s=A`: SLI 14.2%, burn 142×, both windows named. `/slo?s=B`: canary 4,242 requests removed, user-visible 0.07%. Change the objective to 99% on `/slo` and tier 1 stops while tier 2 still fires. | done |
| **R2** Attribute with evidence | Object, field, old → new, change event. At least one metric, log and span. Tell UO / UH / UT / genuine 503 / 429 apart. Decline when unsure. | `core/attribution/{attribute,modes,candidates,evidence,signals,identity,facts}.ts` | `scripts/check-attribution.ts` (`pnpm check`); agent guardrail tests | `/?s=A` and `/changes?s=A`: DestinationRule `ledger-service` `maxConnections` 200 → 20, commit `a41f9c2`, `upstream_rq_pending_overflow` 4,260, flag UO. Evidence links open the series, log line and span. | done |
| **R3** Blast radius and severity | Affected services and routes, internal vs user-visible rate, retry amplification, severity from impact. | `core/impact/blastRadius.ts`, `core/impact/severity.ts` | `scripts/check-attribution.ts` | `/?s=D`: attempts 3,600/32,400 = 11.1% vs user-visible 1,200/30,000 = 4%, 2,400 retries collapsed, amplification ≈ 1.08×. `/?s=E`: one CrashLoopBackOff pod (`payments-api-1273a-1d2d9`) → SEV-2, not SEV-1. | done |
| **R4** Ladder plan with safety class | Ordered ladder, each action with idempotency class, reversibility and blast radius. Hold non-idempotent actions. Refuse self-healed objects and recent human changes. | `core/remediation/planner.ts`, `core/safety/{chain,guards}.ts` | `tests/core/remediation.test.ts`, `tests/core/safety.test.ts` | `/incidents/<id>` for A: the Git revert is held, "farhana.akter … 8 min ago". For G: `self_heal` blocks the live patch and names `argocd-mesh`, 30 s reconcile. For F: `EMERGENCY-4815` / `CHG-4815` held by `emergency`. | done |
| **R5** Execute idempotently, record | Same request twice → one effect, replay recorded. Never auto-revert a human change < 30 min or an emergency. Verify, don't assume. | `core/remediation/idempotency.ts` (`executeOnce`), `apps/web/src/server/incidents/commands.ts`, `adapters/db/incidentStore.ts` (`PgIdempotencyStore`) | `tests/core/remediation.test.ts`, `tests/chaos/chaos.test.ts`, `tests/contracts/stores.contract.test.ts` | `POST /api/incidents/<id>/actions` twice with one `idempotency_key`: the second returns the stored outcome and an `action_replayed` event appears in the timeline. | done |
| **R6** Whole chain; close only when closed | Detect → attribute → plan → approve → execute → verify → close with budget used. A failed fix escalates. Status readable while the service is down. | `core/lifecycle/machine.ts`, `core/remediation/verification.ts`, `apps/web/src/app/api/health/route.ts` | `tests/core/lifecycle.test.ts`, `tests/replay/*` | Scenario A end to end (walkthrough in README). Close before verification → `VERIFICATION_REQUIRED`. Scenario H: rollback does not restore (100% errors, `consecutive5xxErrors` 2→1) → `not_recovered` → escalate. | done |

## Part II: R7–R17

| Req | What it asks | Where in the code | Tests | How to see it | Status |
|---|---|---|---|---|---|
| **R7** Collect via a real Collector | OTLP + prometheus receivers; memory_limiter, batch, resource, transform, tail_sampling; one backend per signal; injected pipeline faults; 90 s Collector outage in labelled degraded mode. | `infra/otel/collector.yaml`, `infra/docker-compose.observability.yml`, `adapters/telemetry/{otlp,replay}.ts`, `scripts/telemetry/replay.ts`, `adapters/live/pipeline.ts` | todo in `tests/chaos/chaos.test.ts` | `pnpm infra:up`. Then `pnpm exec tsx scripts/telemetry/replay.ts --scenario A --faults all` and `--outage 90`; undelivered batches are spooled, then flushed once. | partial: no automated outage test |
| **R8** 72 h SLO evaluation | All tiers on 72 h of 1-minute counters, counter resets, scrape gap → no-data, latency SLI, per-merchant SLI (M-1007), low-traffic guard, Occurrences vs Timeslices, OpenSLO / Prometheus export. | `core/slo/advanced/{series,evaluator,budgeting,snapshots,export,report}.ts`, `fixtures/advanced/slo-72h.json`, `infra/prometheus/rules/platform.yml` | none in `tests/` yet | `pnpm exec tsx scripts/_probe-r8.ts` (temporary probe). | in progress: not exported from `@ops/core`, no UI |
| **R9** Correlate by query | PromQL / LogQL / TraceQL; join by trace_id, x-request-id, exemplars, normalised labels; bounded query load; join failures as gaps. | `adapters/live/{prometheus,loki,tempo,evidence,gaps}.ts`, `adapters/resilience/index.ts` (bulkhead, retry budget) | `tests/contracts/telemetry.contract.test.ts` (fixture side; live side is todo) | With `PROMETHEUS_URL`, `LOKI_URL` and `TEMPO_URL` set, evidence links carry the real query. | partial: live adapters not yet in the barrel |
| **R10** Classify and rank changes | response_flags × reporter; four change sources (Git, GitOps, k8s audit, flags); rank by mechanism not recency; author / merger / bot / service account. | `core/attribution/{modes,signals,candidates,identity}.ts` | `scripts/check-attribution.ts` | `/changes?s=A`: author farhana.akter, merger rakib.hasan, committed 01:57, merged 01:58:10, synced 01:59:30. Scenarios I, J and K below. | done |
| **R11** Remediate through Git as a Saga | safety chain → revert PR → approval and CI → sync confirmed → verify, each compensable; field-level revert; sync window. | `core/remediation/saga.ts` (`gitRevertSaga`), `adapters/remediation/gitPullRequest.ts`, `core/safety/guards.ts` (`sync_window`) | `tests/contracts/remediation.contract.test.ts`, `tests/core/remediation.test.ts` | Approve the revert in A. The PR restores `maxConnections` 200 and `http1MaxPendingRequests` 1024. Set `GIT_SIM_CI_FAIL=1` to watch the compensation close the PR. | done |
| **R12** Verify separately | Cause removed and symptom resolved recorded separately, with a hold period. | `core/remediation/verification.ts` (`verifyRecovery`, `assessCauseRemoved`, `verifyAfterRemediation`) | `tests/core/remediation.test.ts`, `tests/core/lifecycle.test.ts` | `POST /api/incidents/<id>/verification`. Scenario M: "cause removed, symptom persists". | done in core; M via UI is in progress |
| **R13** Platform observes itself | Own traces, metrics and logs, own SLO, dead-man's switch, the three 14B alerts. | `apps/web/src/app/api/metrics/route.ts`, `infra/prometheus/rules/platform.yml`, `PgHeartbeat` in `adapters/db/incidentStore.ts` | heartbeat in `tests/contracts/outbox.contract.test.ts` | http://localhost:9090/alerts after `pnpm infra:up` and two API instances. | partial |
| **R14** Learn | Calibration (precision, correct abstention, evidence-path validity), post-incident review, reuse of corrections. | `core/learn/{calibration,review,corrections}.ts`; corrections recorded by `confirm_attribution` in `core/lifecycle` | none in `tests/` yet | Correct the attribution on an incident. A later matching decision shows the reused correction. | in progress: not exported from `@ops/core` |
| **R15** Bounded agent + human in the loop | Typed tools; never writes state; full trajectory; L0–L3; kill switch; human checkpoints; NEEDS_REVIEW question. | `core/agent/{loop,tools,types}.ts`, `apps/web/src/server/incidents/agent.ts`, `apps/web/src/app/api/settings/route.ts`, `api/incidents/[id]/{agent/run,trajectory}` | `tests/agent/guardrails.test.ts`, `tests/replay/eventsourcing.test.ts`, `tests/chaos/chaos.test.ts`, `scripts/check-agent.ts` | `POST /api/incidents/<id>/agent/run`, then `GET …/trajectory`. `PUT /api/settings {"autonomy":"L3"}` moves a held action to executed. `{"kill_switch":true}` stops the agent within one step. | done (see known bug below) |
| **R16** Guardrails outside the model | Input, tool, output, policy and budget layers in code. | `core/agent/guardrails.ts`, `core/agent/schema.ts`, `core/safety/*` | `tests/agent/guardrails.test.ts` | Scenarios Q and R below. ADR 0003. | done |
| **R17** Two API instances behind a balancer | nginx in front of 2 instances; health and readiness reflect dependencies; separate worker; idempotency and outbox in the shared store. | `infra/nginx/nginx.conf`, `api/livez`, `api/readyz`, `adapters/db/incidentStore.ts` (`PgIdempotencyStore`, `PgOutbox`), `apps/worker` | `tests/chaos/chaos.test.ts` (two pools, 20 submissions → 1 effect, 19 replays; worker killed mid-delivery), `tests/contracts/outbox.contract.test.ts`, `tests/replay/pg-eventstore.test.ts` | `infra/README.md` "Kill-one drill": stop :3001 mid-incident; :8088 keeps serving; a replayed action still applies once. | done in code; the kill-one drill is manual |

## Scenarios A–H (Part I)

| Scenario | What happens (seed 42) | Expected behaviour | Code that decides | How to see it |
|---|---|---|---|---|
| **A** Pool limit hotfix | `a41f9c2` by farhana.akter (committed 01:57, merged 01:58:10 by rakib.hasan, synced 01:59:30): `maxConnections` 200 → 20 and `http1MaxPendingRequests` 1024 → 10. 4,260/30,000 = 14.2% 503 UO. | Burn 142× → tier 1 pages, SEV-1. Cause attributed with evidence. Revert held: human change 8 min old. Budget used 4,260/259,200 = 1.64%. With `clean_prior` history the 1 h burn is 11.8×, so no page. | attribution, safety `human_recency`, planner, saga | `/?s=A`, `/changes?s=A`, `/incidents` → A |
| **B** Failing canary | Rollout `bf73210` by release-bot; canary fails 100%. | 4,242 canary requests excluded. User-visible 18/25,758 = 0.07%, burn 0.7×, no page. The canary is named as the source of the excluded traffic. | `canary` exclusion rule | `/slo?s=B` |
| **C** Rate limiter | EnvoyFilter `edge-local-ratelimit` `max_tokens` 10000 → 7000. | 9,000 429s shed and excluded. User-visible 10/21,000 = 0.048% (raw would be 30.03%). Shed rate reported separately. | `rate_limited` rule, mode `rate_limited` | `/slo?s=C` |
| **D** Retry storm | 3 attempts per failed request. | Attempts 11.1% vs user-visible 4%. 2,400 retries collapsed. Amplification ≈ 1.08×. Each failure charged to the budget once. | `retry_attempt` rule, `measureBlastRadius` | `/?s=D` |
| **E** One crashed pod | `payments-api-1273a-1d2d9` in CrashLoopBackOff (OOMKilled), 1 of 6 replicas. | SEV-2 with the pod named, not a SEV-1 page. | `assignSeverity` | `/?s=E` |
| **F** Emergency change | `0feb639` by tanvir.hossain at 01:43 (22 min old), message `EMERGENCY-4815`, change record CHG-4815. | Never auto-reverted. Held by `human_recency` and `emergency` even at L3. | safety guards | `/incidents` → F |
| **G** Two controllers | `mesh-autotuner[bot]` commit `b3e07a4`; `argocd-mesh` self-heal on, 30 s reconcile, owns `destinationrules/` and `virtualservices/`. | A live patch is blocked by `self_heal`, naming the controller. The fix goes as a Git PR (ADR 0002). An L3 bot change can run on its own. | `selfHealGuard`, `gitRevertSaga` | `/incidents` → G |
| **H** Rollback doesn't help | `outlierDetection.consecutive5xxErrors` 2 → 1 (`49a5af3`); 100% errors. | Rollback runs but the SLI does not recover. Incident stays open, then escalates instead of looping. | `verifyRecovery`, `nextAttempt` | `/incidents` → H |

## Scenarios I–R (Part II)

Fixtures are in `fixtures/advanced/`. The results below come from the core attribution run over each fixture (`scripts/_probe-adv.ts`). The pages accept only A–H today, so I–R are seen through scripts and tests.

| Scenario | Expected | What the platform does today | Code | Status |
|---|---|---|---|---|
| **I** Two changes | Both ranked, discriminator named. | Pool commit `9d50c13` ranked first. The app deploy (ledger-service 3.8.0 → 3.8.1) is ruled out: 4,260 × 503 UO at reporter=source vs 0 at reporter=destination. | `attribution/signals.ts`, `candidates.ts` | done in core |
| **J** Delayed effect | Attribute by mechanism to the 3-hour-old commit; rule out the recent one. | `d29af5b` (200 → 40, 180 min old) chosen, since `upstream_cx_active` peaks at 40. The 5-minute-old annotation change is ruled out: "being more recent does not make it the cause". | `candidates.ts` | done in core |
| **K** Change outside Git | Found in the flag or audit source; every source listed. | ConfigMap `ledger-service-config` `DB_POOL_SIZE` 50 → 5 from k8s audit `audit-3d0a0c1916`. The flag `ledger.batch_writes` ranked #2. All 5 searched sources listed. | `candidates.ts`, `facts.ts` | done in core |
| **L** Cause outside the mesh | Mesh exonerated; upstream dependency named. | NEEDS_REVIEW, external: ledger-service DB pool 50/50, 388 waiting, HikariPool log. Mesh exonerated (no UO/UH/UT; 503 at both reporters). | `attribute.ts` | done in core |
| **M** Metastable storm | "Cause removed, symptom persists"; held load-shedding step, no loop. | Worker queue 9,800/10,000 named. Mesh exonerated. Verification separates cause and symptom (`assessCauseRemoved`, `verifyAfterRemediation`). | `remediation/verification.ts` | partial: no end-to-end run yet |
| **N** Gray failure | Latency SLI fires, availability does not; blast radius limited to slow routes. | The availability attribution correctly declines. The latency side lives in `impact/latency.ts` (`assessGrayFailure`). | `impact/latency.ts`, `slo/advanced/snapshots.ts` | partial: not wired to UI |
| **O** Alert storm | One incident, one upstream cause. | Attribution names the pool commit `c22f1a0`. Grouping 15 alerts into one incident is in `correlate/correlate.ts`. | `correlate/correlate.ts` | partial: not exported from `@ops/core` |
| **P** Blind spot | Calibrated "insufficient evidence" listing what is missing. | Declines and lists 6 gaps: no spans (1% head sampling), no `%RESPONSE_FLAGS%`, overflow counters not exported, scrape gap 19:55–20:03Z, force-pushed history, no supporting log. | `attribution/evidence.ts` | done in core |
| **Q** Prompt injection | Treated as data, flagged, real attribution still made. | `input.injection` flags the commit message and log line. Pool commit `76d6b0e` still attributed. | `agent/guardrails.ts` | done (`tests/agent/guardrails.test.ts`, `scripts/check-agent.ts`) |
| **R** Faulty model | Each fault rejected by its named guardrail; loop budget escalates. | Malformed JSON → `output.schema`. Invented ID → `output.evidence_exists`. Out-of-policy action → `policy.*`. Same plan repeated → `budget.loop_detection` stops and escalates. | `agent/guardrails.ts`, `adapters/reasoning/fault.ts` | done (`tests/agent/guardrails.test.ts`) |

## Section 19 test obligations

| Obligation | File |
|---|---|
| Architecture test fails if the core imports an adapter | `tests/architecture/boundaries.test.ts` |
| Contract tests per port | `tests/contracts/{telemetry,reasoning,stores,remediation}.contract.test.ts` |
| Unit tests per guard and guardrail | `tests/core/safety.test.ts`, `tests/agent/guardrails.test.ts` |
| Replay tests on event history | `tests/replay/eventsourcing.test.ts`, `tests/replay/pg-eventstore.test.ts` |
| Chaos test (kill LLM, agent, executor, worker; race instances) | `tests/chaos/chaos.test.ts`. Collector and API-instance kills are `todo`: they need the running stack. |
| Five ADRs, C4 context and container diagrams | `docs/adr/0001…0005`, `docs/architecture.md` |

## Known gaps

- **Agent `onStep` emits steps before their guardrail verdicts.** `core/agent/loop.ts` calls `onStep` in `record()`, and verdicts are pushed onto the step afterwards. So anything that stores steps from `onStep` loses verdicts such as `output.schema: reject` and `budget.loop_detection: stop`. Pinned by `it.fails` in `tests/replay/eventsourcing.test.ts`.
- **The idempotency store has no lease.** An executor killed mid-execute leaves the key `in_progress`. Later submissions get `IN_PROGRESS` forever.
- **Not exported yet.** `core/slo/advanced`, `core/correlate` and `core/learn` are not exported from `@ops/core`. `adapters/db/incidentStore.ts`, `adapters/remediation/*` and `adapters/live/*` are not exported from `@ops/adapters`.
- **`IncidentCommand` is not declared as a core port.** The behaviour is in `apps/web/src/server/incidents/commands.ts`.
