# Baseline summary (git 4e188be, branch live-demo-mesh, 2026-12-05 05:28–05:46 +06:00)

Written by the lead from the baseline agent's report (the agent could not write this file itself).

| Command | Exit | Result | Time |
|---|---|---|---|
| `pnpm typecheck` | 0 | core, adapters, web, worker clean | 30 s |
| `pnpm test --reporter=verbose` | 0 | 30 files; 893 passed, 0 failed, 5 skipped, 4 todo | 143 s |
| `pnpm check` (7 scripts) | 0 | 553 PASS, 0 FAIL | 65 s |
| `pnpm check:api` | 0 | 115 PASS, 0 FAIL, 0 SKIP | 94 s |
| `pnpm check:api-security` | 0 | 96 PASS, 0 FAIL | 117 s |
| `pnpm check:replay` | 0 | 144 PASS, 0 FAIL | 67 s |
| `pnpm exec tsx scripts/check-r11-api.ts` | 0 | 28 PASS, 0 FAIL | 34 s |

Logs: `typecheck.log`, `test.log`, `check.log`, `check-api.log`, `check-api-security.log`, `check-replay.log`, `check-r11-api.log`, `scenario-replay.log`, `worker.log` in this folder.

## Skipped and todo

- Skipped (3): the live Prometheus/Loki/Tempo telemetry contract. It needs `LIVE_TELEMETRY_RUN` and `pnpm infra:up`.
- Skipped (2): the live Gemini/DeepSeek reasoning contract. It needs `RUN_LIVE_LLM=1` and real keys, and no key is configured.
- Todo (4): the file-backed fixture telemetry adapter; the Collector outage (R7); killing an API instance (R17); Postgres down (14C).
- The Postgres contract tests ran against the separate database `chabagan_test` (tests/contracts/pg.ts). The app database is untouched.

## Worker

The worker was not running at the start: its heartbeat was 9,940 s old, with 41 outbox messages pending. It was started with `pnpm worker` and left running. The outbox drained to 0. The approval-timeout sweep escalated 7 old incidents.

## Scenarios A–R (POST /api/scenarios/{id}/play, then GET incident and plans)

13 PASS, 5 PARTIAL (H, K, M, N, R), 0 FAIL, 0 BLOCKED. Details are in `reports/scenario-results.csv` and `reports/test-evidence/scenarios/*.json`.

- H: a play stops at PLANNING. The escalate-after-failed-revert path is proven by check-api (INC-449, INC-452).
- K: the cause is correct, but the incident API does not list the sources searched (the core computes 5).
- M: "cause removed, symptom persists" and the held load-shedding step are not recorded through the API.
- N: the incident has no latency SLI and the slow pods are not named in the API. The core does this (check-advanced).
- R: the guardrail half is BLOCKED through the API: it needs `REASONING_ADAPTER=fault` and a server restart. It is covered offline by check-agent.
