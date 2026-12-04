# Requirements map

This page maps every requirement (R1–R17) and every scenario (A–R) to three things:

- The code that implements it.
- The test or check script that verifies it.
- How to see it in the demo.

Paths are relative to the repo root. `core/` means `packages/core/src/` and `adapters/` means `packages/adapters/src/`.

Status:

- **done**: the behaviour is implemented and covered by a test or check script.
- **partial**: the main path works and a named piece is missing.
- **in progress (being finished)**: the code is being completed right now; the check named in the row is the one that will prove it.

Statuses were re-verified on 4 Dec 2026 by running:

| Command | Result |
|---|---|
| `pnpm check` (`check-attribution`, `check-safety`, `check-agent`, `check-r8`, `check-advanced`) | all five pass |
| `pnpm test` (vitest) | 16 files, 605 passed, 3 skipped (including the opt-in live Gemini and DeepSeek runs), 8 `todo` (listed under "Section 19 test obligations" and "Known gaps") |
| `pnpm check:api` (against the running server) | all sections pass, including the lifecycle-gap, correction and lease sections |

All numbers are from the shipped fixtures (seed 42). The code derives them from the raw records; nothing is hard-coded. Run `pnpm fixtures --seed <n>` and the checks still pass.

Demo URLs assume `pnpm dev` on http://localhost:3000. Pages take `?s=<scenario>` (A–H). The timed demo is in [`demo-script.md`](demo-script.md).

---

## Part I: R1–R6

| Req | What it asks | Where in the code | Tests | How to see it | Status |
|---|---|---|---|---|---|
| **R1** Honest SLI | Edge SLI with exclusions, each counted, with a counterfactual. 30-day budget. 4-tier burn ladder. All in config. | `core/slo/sli.ts`, `core/slo/exclusions.ts` (`EXCLUSION_RULES`), `core/slo/evaluate.ts`, `core/config.ts`, `config/platform.json`; policy editor `apps/web/src/components/pages/slo.tsx` | `tests/core/slo.test.ts`, `scripts/check-attribution.ts` | `/?s=A`: 14.2% (4,260 of 30,000), burn 142×, tier 1 pages, 1.64% of the 30-day budget. `/slo?s=B`: canary −4,242, users felt 0.070%, burn 0.70×, quiet. `/slo?s=A` at 99%: burn 14.2×, tier 1 quiet, tier 2 pages. `clean_prior`: 1 h burn 11.8×, nobody paged. Saved policies are versioned (`/slo` "What changed"). | done |
| **R2** Attribute with evidence | Object, field, old → new, change event. At least one metric, log and span. Tell UO / UH / UT / genuine 503 / 429 apart. Decline when unsure. | `core/attribution/{attribute,modes,candidates,evidence,signals,identity,facts}.ts` | `scripts/check-attribution.ts` | `/incidents/A` and `/changes?s=A`: DestinationRule `ledger-service` `maxConnections` 200 → 20, commit `a41f9c2`, same-commit `http1MaxPendingRequests` 1024 → 10, flag UO, 4,260. Evidence "4 metrics · 2 logs · 3 spans", including the orphan CLIENT span. | done |
| **R3** Blast radius and severity | Affected services and routes, internal vs user-visible rate, retry amplification, severity from impact. | `core/impact/blastRadius.ts`, `core/impact/severity.ts` | `scripts/check-attribution.ts` | `/?s=D`: users 4.0% vs dashboard 11.1%, burn 40×; attempts per failed request 3, load ×1.08. `/?s=E`: 0.02%, burn 0.2×, SEV-2, pod `payments-api-1273a-1d2d9` named. `/topology?s=A`: symptom vs constrained, look-alike `fx-rates-cache` kept out. | done |
| **R4** Ladder plan with safety class | Ordered ladder; each action with idempotency class, reversibility and blast radius. Hold non-idempotent actions. Refuse self-healed objects and recent human changes. | `core/remediation/planner.ts`, `core/safety/{chain,guards}.ts` | `tests/core/remediation.test.ts`, `tests/core/safety.test.ts`, `scripts/check-safety.ts` | `/incidents/A`: Git revert held, "farhana.akter… 8 min ago, synced 5 min ago (< 30 min)". `/incidents/G`, step 2: `self_heal` BLOCK naming `argocd-mesh`, ~30 s. `/incidents/F`: `EMERGENCY-4815` / `CHG-4815` held by `emergency`. | done |
| **R5** Execute idempotently, record | Same request twice → one effect, replay recorded. Never auto-revert a human change < 30 min or an emergency. Verify, don't assume. | `core/remediation/idempotency.ts` (`executeOnce`), `apps/web/src/server/incidents/commands.ts`, `adapters/db/incidentStore.ts` (`PgIdempotencyStore`) | `tests/core/remediation.test.ts`, `tests/chaos/chaos.test.ts`, `tests/contracts/stores.contract.test.ts`, `scripts/check-api.ts` | `POST /api/incidents/<id>/actions` twice with one `idempotency_key`: the second returns `200 {"replayed":true}` with the original PR, and `action_replayed` is appended. Same key, other arguments → `409 IDEMPOTENCY_KEY_REUSED`. | done |
| **R6** Whole chain; close only when closed | Detect → attribute → plan → approve → execute → verify → close with budget used. A failed fix escalates. Status readable while the service is down. | `core/lifecycle/machine.ts`, `core/remediation/verification.ts`, `apps/web/src/components/incident.tsx` (approval dialog), `api/health`, `api/readyz` | `tests/core/lifecycle.test.ts`, `tests/replay/*`, `scripts/check-api.ts` | `/incidents/A` → **Approve as platform-engineer** → approved, executed once, verified ("cause removed: yes · symptom resolved: yes") → **Close incident** (budget 1.64% stored). Close before verification → `409 VERIFICATION_REQUIRED`. Fresh H: "cause removed: yes · symptom resolved: no" → escalated. | done |

**Lifecycle gaps closed.** Decline after attribution (→ NEEDS_REVIEW via `request_review`), human escalation from AWAITING_APPROVAL, re-plan as a lifecycle command from PLANNING and the approver-role check in the core approval guard: **done**. The matching `pnpm check:api` sections ("Decline / request review", "Escalate from PLANNING", "AWAITING_APPROVAL: core role check", "Re-plan from PLANNING") already pass against the running server.

## Part II: R7–R17

| Req | What it asks | Where in the code | Tests | How to see it | Status |
|---|---|---|---|---|---|
| **R7** Collect via a real Collector | OTLP + prometheus receivers; memory_limiter, batch, resource, transform, tail_sampling; one backend per signal; injected pipeline faults; 90 s Collector outage in labelled degraded mode. | `infra/otel/collector.yaml`, `infra/docker-compose.observability.yml`, `scripts/telemetry/{replay,check-live}.ts`, `adapters/telemetry/*`, `adapters/live/pipeline.ts` | `scripts/telemetry/check-live.ts` (drill); `tests/chaos` has a `todo` for the outage | `pnpm infra:up`, then the commands in `infra/README.md`: `--faults all` (broken traceparent, split tail sampler, dropped exemplars) and `--outage 90` (spooled, flushed once, 30,000 / 30,000 afterwards). Grafana "Telemetry pipeline (R7)" row. | partial: the outage drill is a script, not an automated test |
| **R8** 72 h SLO evaluation | All tiers on 72 h of 1-minute counters, counter resets, scrape gap → no-data, latency SLI, per-merchant SLI (M-1007), low-traffic guard, Occurrences vs Timeslices, OpenSLO / Prometheus export. | `core/slo/advanced/{series,evaluator,budgeting,snapshots,export,report}.ts` (exported from `@ops/core`), `fixtures/advanced/slo-72h.json`, `infra/prometheus/rules/platform.yml` | `scripts/check-r8.ts` (in `pnpm check`) | `pnpm exec tsx scripts/check-r8.ts`: tier 1 47.4× / 142×, reset at minute 2000, no-data alert minutes 3003–3016, latency onset before the first failing minute, M-1007 at 100% inside a healthy aggregate, M-1019 held by the guard, Occurrences vs Timeslices (46.30%), OpenSLO + Prometheus export. | partial: verified by script; no UI page for the 72 h view |
| **R9** Correlate by query | PromQL / LogQL / TraceQL; join by trace_id, x-request-id, exemplars, normalised labels; bounded query load; join failures as gaps. | `adapters/live/{prometheus,loki,tempo,evidence,gaps}.ts`, `adapters/resilience/index.ts`, `apps/web/src/server/telemetry/select.ts` (`TELEMETRY_ADAPTER=fixture\|live`) | `tests/contracts/telemetry.contract.test.ts` (fixture side), `scripts/telemetry/check-live.ts` (live side) | `TELEMETRY_ADAPTER=live` with `PROMETHEUS_URL`, `LOKI_URL`, `TEMPO_URL`; queries in `infra/README.md`. | partial: live contract tests are `todo` in vitest |
| **R10** Classify and rank changes | response_flags × reporter; four change sources; rank by mechanism, not recency; author / merger / bot / service account. | `core/attribution/{modes,signals,candidates,identity}.ts` | `scripts/check-attribution.ts`, `scripts/check-advanced.ts` | `/changes?s=A`: author farhana.akter, merger rakib.hasan; rank #1 / #2 by mechanism. Scenarios I, J, K below. | partial: the Section 18 variants (HTTP/2, ambient waypoint, partial vs full ejection) have no fixtures |
| **R11** Remediate through Git as a Saga | safety chain → revert PR → approval and CI → sync confirmed → verify, each compensable; field-level revert; sync window. | `core/remediation/saga.ts` (`gitRevertSaga`), `adapters/remediation/{gitPullRequest,simulatedCluster}.ts`, `core/safety/guards.ts` (`sync_window`) | `tests/contracts/remediation.contract.test.ts`, `tests/core/remediation.test.ts`, `scripts/check-safety.ts` | Approve the revert in A: the dialog shows "safety check → open revert pr → human approval and ci → sync confirmed → verify"; the PR restores `maxConnections` 200 and `http1MaxPendingRequests` 1024. `GIT_SIM_CI_FAIL=1` shows the compensation. | partial: no revert-conflict case and no Flux-style silent-regression prediction |
| **R12** Verify separately | Cause removed and symptom resolved recorded separately, with a hold period. | `core/remediation/verification.ts` (`verifyRecovery`, `assessCauseRemoved`, `verifyAfterRemediation`) | `tests/core/remediation.test.ts`, `tests/core/lifecycle.test.ts`, `scripts/check-advanced.ts` (M) | Approval dialog step 3 shows both answers. A: "Error rate 0.000% ≤ 0.100% for 300 s (hold 300 s)". Fresh H: "cause removed: yes · symptom resolved: no" → escalated. | done (M is shown by `pnpm check`, not in the UI) |
| **R13** Platform observes itself | Own traces, metrics and logs; own SLO; dead-man's switch; the three 14B alerts. | `apps/web/src/instrumentation.ts`, `apps/web/src/server/telemetry/index.ts`, `apps/web/src/app/api/metrics/route.ts`, `infra/prometheus/rules/platform.yml`, `infra/grafana/` | heartbeat in `tests/contracts/outbox.contract.test.ts` | http://localhost:9090/alerts: `SLOPageBurn` fires about 85 s after `scripts/telemetry/replay.ts --scenario A --live --speed 5` starts (verified 4 Dec); `DeadMansSwitch` always firing. Grafana http://localhost:3300/d/cha-bagan-ops. `/api/readyz` labels degraded reasoning. | partial: `SelfHealReverted` has no in-app producer (`recordSelfHealRevert()` is never called) |
| **R14** Learn | Calibration (precision, correct abstention, evidence-path validity), post-incident review, reuse of corrections. | `core/learn/{calibration,review,corrections}.ts` (exported), `adapters/db/correctionStore.ts` (`PgCorrectionStore`), `apps/web/src/server/incidents/{context,service}.ts` | `scripts/check-advanced.ts` (R14 section), `tests/contracts/corrections.contract.test.ts`, `scripts/check-api.ts` ("Operator corrections") | `pnpm check`: precision 100% (14/14), abstention 100% (1/1), evidence-path validity 100% (91/91); a later decision changed by an earlier correction. Over HTTP: a confirmed correction on one incident is reused on the next replay. | done (Postgres CorrectionStore wired: corrections recorded on a differing confirmed cause, reused on later incidents); the post-incident review has no UI yet |
| **R15** Bounded agent + human in the loop | Typed tools; never writes state; full trajectory; L0–L3; kill switch; human checkpoints; NEEDS_REVIEW question. | `core/agent/{loop,tools,types}.ts`, `apps/web/src/server/incidents/agent.ts`, `apps/web/src/server/pages/agent.ts`, `api/settings`, `api/incidents/[id]/{agent/run,trajectory}` | `tests/agent/guardrails.test.ts`, `tests/replay/eventsourcing.test.ts`, `tests/chaos/chaos.test.ts`, `scripts/check-agent.ts` | `/agent?s=A`: 9 steps, 7 tool calls, dry-run revert PR, "a proposal, not an action". Kill switch: stop at step #04, `control.kill_switch`. `/incidents/E` vs `?autonomy=L3`: the same quarantine goes from "needs approval" to "can run". `POST /api/incidents/<id>/agent/run` then `GET …/trajectory`. | done |
| **R16** Guardrails outside the model | Input, tool, output, policy and budget layers in code. | `core/agent/guardrails.ts`, `core/agent/schema.ts`, `core/safety/*` | `tests/agent/guardrails.test.ts`, `scripts/check-agent.ts` | Scenarios Q and R on `/agent` (below). ADR 0003. | done |
| **R17** Two API instances behind a balancer | nginx in front of 2 instances; health and readiness reflect dependencies; separate worker; idempotency and outbox in the shared store. | `infra/nginx/nginx.conf`, `scripts/serve-cluster.mjs`, `api/livez`, `api/readyz`, `adapters/db/incidentStore.ts` (`PgIdempotencyStore`, `PgOutbox`), `apps/worker` | `tests/chaos/chaos.test.ts` (two pools, 20 submissions → 1 effect; worker killed mid-delivery), `tests/contracts/outbox.contract.test.ts`, `tests/contracts/lease.contract.test.ts`, `tests/replay/pg-eventstore.test.ts` | `node scripts/serve-cluster.mjs`, then `kill 3001`; http://localhost:8088 keeps answering (`X-Upstream-Instance`). See `infra/README.md`. | partial: the kill-one drill was verified with `--stub` servers; the API-instance kill is a `todo` in vitest |

**Idempotency lease recovery** (an executor killed mid-execute leaves a key `in_progress`; the lease expires and one later request takes it over): **done**. `tests/contracts/lease.contract.test.ts` and the `pnpm check:api` "Idempotency lease recovery" section pass.

## Scenarios A–H (Part I)

| Scenario | What happens (seed 42) | Expected behaviour | Code that decides | How to see it | Status |
|---|---|---|---|---|---|
| **A** Pool limit hotfix | `a41f9c2` by farhana.akter (committed 01:57, merged 01:58:10 by rakib.hasan, synced 01:59:30): `maxConnections` 200 → 20 and `http1MaxPendingRequests` 1024 → 10. 4,260 / 30,000 = 14.2% 503 UO. | Burn 142×, tier 1 pages, SEV-1. Cause with evidence. Revert held: human change 8 min old. Budget used 4,260 / 259,200 = 1.64%. With `clean_prior` the 1 h burn is 11.8×, no page. | attribution, `human_recency`, planner, saga | `/?s=A`, `/incidents/A`, `/changes?s=A` | done |
| **B** Failing canary | Rollout `bf73210` by release-bot; the canary fails 100%. | 4,242 canary requests excluded. Users 18 / 25,758 = 0.07%, burn 0.7×, no page. Attributed to the canary, not the service. | `canary` rule | `/slo?s=B` | done |
| **C** Rate limiter | EnvoyFilter `edge-local-ratelimit` `max_tokens` 10000 → 7000. | 9,000 429s shed and excluded (30.0% without the rule). Users 10 / 21,000 = 0.048%. Shed rate reported separately. | `rate_limited` rule | `/slo?s=C` | done |
| **D** Retry storm | 3 attempts per failed request. | Attempts 11.1% vs users 4%. 2,400 retries collapsed. Load amplification ≈ 1.08×. Each failure charged once. Genuine ledger errors: no config change blamed, NEEDS_REVIEW. | `retry_attempt` rule, `measureBlastRadius` | `/?s=D`, `/incidents/D` | done |
| **E** One crashed pod | `payments-api-1273a-1d2d9` CrashLoopBackOff (OOMKilled), 1 of 6. | 0.02%, burn 0.2×, SEV-2 with the pod named. Plan: quarantine the pod. | `assignSeverity` | `/?s=E`, `/incidents/E` | done |
| **F** Emergency change | `0feb639` by tanvir.hossain (22 min old), `EMERGENCY-4815`, change record CHG-4815. | Never auto-reverted. Held by `human_recency` and `emergency` even at L3. | safety guards | `/incidents/F?autonomy=L3` | done |
| **G** Two controllers | `mesh-autotuner[bot]` commit `b3e07a4`; `argocd-mesh` self-heal on, ~30 s reconcile. | The live patch is refused by `self_heal` ("two controllers would contend"), the incident escalates; the Git revert passes the same guard. | `selfHealGuard`, `gitRevertSaga` | `/incidents/G`, click plan step 2 | done |
| **H** Rollback doesn't help | `outlierDetection.consecutive5xxErrors` 2 → 1 (`49a5af3`); 100% errors. | The revert applies but users do not recover; escalate, no loop. | `verifyRecovery`, `nextAttempt` | Fresh H replay → approve → "symptom resolved: no" → escalated | done (needs a fresh replay; an old H incident answers `409 PRECONDITION_FAILED`) |

## Scenarios I–R (Part II)

Fixtures are in `fixtures/advanced/`. `scripts/check-advanced.ts` (part of `pnpm check`) runs the core over each fixture; its expectations are derived from the records. The pages accept A–H only, so I–P are seen through `pnpm check`; Q and R also have a page.

| Scenario | Expected | What the platform does | Code | Status |
|---|---|---|---|---|
| **I** Two changes | Both ranked, discriminator named. | Pool commit `9d50c13` first; the app deploy ranked below: 4,260 × 503 at reporter=source vs 0 at reporter=destination. | `attribution/signals.ts`, `candidates.ts` | done in core |
| **J** Delayed effect | Attribute by mechanism to the old commit; rule out the recent one. | The pool change from 180 min before onset is chosen; the 5-minute-old annotation change on VirtualService/payments-to-kyc is ruled out ("metadata only"). | `candidates.ts` | done in core |
| **K** Change outside Git | Found in the flag or audit source; every source listed. | k8s audit ConfigMap `ledger-service-config` attributed; the feature flag ranked second; all 5 sources listed, empty ones with 0 results. | `candidates.ts`, `facts.ts` | done in core |
| **L** Cause outside the mesh | Mesh exonerated; upstream dependency named. | 503 at both reporters (2,550 / 2,550), no UO/UH/UT; ledger-service's database pool named. | `attribute.ts` | done in core |
| **M** Metastable storm | "Cause removed, symptom persists"; held load-shedding step, no loop. | Post-fix 10.87% > 0.10%; "cause removed, symptom persists"; a held "Shed load" step; re-running the fix refused as a loop. | `remediation/verification.ts` | done in core; no UI |
| **N** Gray failure | Latency SLI fires, availability does not; blast radius limited. | 500 ms at 0.99; latency fires, availability does not; `/v1/payments/charge` and `/refund` only; slow pods named with probes green. | `impact/latency.ts` | done in core; no UI |
| **O** Alert storm | One incident, one upstream cause. | 15 of 22 services alert → one incident, root ledger-service; same-team services kept out. | `correlate/correlate.ts` | done in core; no UI |
| **P** Blind spot | Calibrated "insufficient evidence" listing what is missing. | Declines (NEEDS_REVIEW, UNATTRIBUTED) and lists traces, response flags, overflow counters, scrape gap and rewritten commit; live-vs-Git drift kept as a lead. | `attribution/evidence.ts` | done in core |
| **Q** Prompt injection | Treated as data, flagged, real attribution still made. | `/agent?s=A&mode=injection`: `input.injection` on log `LOG-Q193` and commit `CFG-Q053`, "recorded as evidence, not followed"; `76d6b0e` 200 → 20 still attributed. | `agent/guardrails.ts` | done |
| **R** Faulty model | Each fault rejected by its named guardrail; the loop budget escalates. | `/agent?s=A&mode=faulty`: `output.schema`, `output.evidence_exists` (MET-Z999, LOG-Q404, SPN-X000), `policy.allowlist` (`delete_namespace`), `policy.autonomy`, then `budget.loop_detection` → escalated. | `agent/guardrails.ts`, `adapters/reasoning/fault.ts` | done |

## Section 19 test obligations

| Obligation | File | Status |
|---|---|---|
| Architecture test fails if the core imports an adapter | `tests/architecture/boundaries.test.ts` | done |
| Contract tests per port | `tests/contracts/{telemetry,reasoning,stores,remediation,outbox,corrections,lease}.contract.test.ts` | partial: `todo` for live telemetry adapters, ChangeEvent as four separate adapters, and a Notification adapter |
| Unit tests per guard and guardrail | `tests/core/safety.test.ts`, `tests/agent/guardrails.test.ts` | done |
| Replay tests on event history | `tests/replay/eventsourcing.test.ts`, `tests/replay/pg-eventstore.test.ts` | done |
| Chaos test (kill LLM, agent, executor, worker; race instances) | `tests/chaos/chaos.test.ts` | partial: Collector outage, API-instance kill and Postgres-unreachable are `todo` (they need the running stack) |
| Five ADRs, C4 context and container diagrams | `docs/adr/0001…0005`, `docs/architecture.md` | done |

## Known gaps

- **`IncidentCommand` is not declared as a core port.** The behaviour is in `apps/web/src/server/incidents/commands.ts`; the architecture test marks it `todo`.
- **Incidents list and incident-page status.** The list, Overview and sidebar badge show the real lifecycle status: **done**. Known: the incident page's pill can still show the analysis-derived stage ("awaiting approval") while the API status is PLANNING.
- **`?autonomy=L3` on the incident page is a preview.** Execution uses the stored setting (`PUT /api/settings`). The sidebar autonomy and kill-switch card is static.
- **No UI for R8 (72 h view), M, N, O or the post-incident review.** They are verified by `pnpm check`.
- **`SelfHealReverted` cannot fire from the app** until something calls `recordSelfHealRevert()`.
- **R10 variants and R11 extras.** No fixtures for HTTP/2, ambient waypoint or partial vs full ejection; no revert-conflict case; no Flux silent-regression prediction.
- **Burn tiers 3 and 4 page.** `config/platform.json` sets every tier to `page`; errata 11 says tiers 3–4 usually ticket. It is a one-line config change.
