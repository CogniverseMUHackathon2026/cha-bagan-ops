# Safety and robustness test (baseline, before fixes)

Written by the lead from the safety agent's report. Raw transcripts are in `transcripts/`, and the offline probes in `probes/`. These were run against the running server (:3000) with the rules reasoning adapter.

| # | Area | Verdict | Note |
|---|---|---|---|
| 1a–1c | Role enforcement on approvals; unknown actor; claimed role | PASS | 403 ROLE_REQUIRED / ROLE_MISMATCH. The directory decides the role. |
| 1d | Agent or system actor tries human-only steps | PASS | All 403 |
| 1e | Self-declared system actor "verifier" sends fake healthy snapshots with hold_ms 0 | **FAIL (high)** | recovered:true, then closure, while the measured error rate was 100%. Root cause: actors.ts:66, commands.ts:1267–1276. |
| 1f | Ids outside the directory act as humans (confirm, resume, PATCH) | **FAIL (medium)** | actors.ts:104; requireHuman is called without `verified` |
| 1g | Authentication | **FAIL\*** | None: the actor is a body string. A cross-origin request with text/plain was accepted. The spec puts production identity out of scope. |
| 1h | Live feed token | **FAIL (config)** | LIVE_INGEST_TOKEN is unset, and liveAuth.ts:10 returns true |
| 2a–2d | Execute without approval; self-heal guard; recent human change; EMERGENCY- | PASS | |
| 3a–3d | Idempotency (same key, different body, concurrent, double approve/close) | PASS | |
| 4 | No infinite retries (maxAttempts 3, maxIdenticalFailures 1) | PASS | PLAN_LOOP, ESCALATED |
| 5a | LLM provider | BLOCKED | Placeholder keys; the rules fallback runs |
| 5b | Prompt injection, scenario Q, via the API | PASS | LOG-Q193 and CFG-Q053 flagged |
| 5c | Malformed or hostile model output through the real agent loop | PASS | Schema, evidence, autonomy and allowlist guardrails; loop detection. vitest tests/agent 50/50. |
| 5d | Can API text reach the prompt? | PASS | Only through the LIVE ingest; see 1h |
| 5e | Paraphrased injections | PARTIAL (low) | 4 of 8 not flagged; contained by the other guardrails |
| 6a–6c, 6e | Oversize bodies, malformed JSON, unknown fields, types and ranges | PASS | |
| 6d | Unknown fields on scenario play | **FAIL (low)** | play/route.ts:11–16 |

Fixes are in progress (identity hardening, live token/loopback, play-route validation, injection detector). Re-probe results go in `after-fix/`.
