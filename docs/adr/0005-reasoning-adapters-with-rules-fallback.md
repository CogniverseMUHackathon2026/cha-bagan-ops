# ADR 0005: LLM reasoning behind a port, with a deterministic rules fallback and a circuit breaker

Status: accepted. Date: 2026-12-03.

## Context

The agent needs a model to read evidence, explain it and propose attributions and plans. But:

- Hosted models go down, rate-limit, hang and change behaviour. The platform must keep working during exactly the kind of incident where everything else is also failing.
- The demo must be reproducible. Judges may run it with no API key at all.
- Scenario R needs a model that is wrong on purpose and in a repeatable way.
- The problem statement asks for an LLM adapter, a rules adapter and a fault adapter, swappable by configuration (Section 19).

## Decision

- **One `Reasoning` port** (`packages/core/src/ports.ts`). It takes a typed task and returns `ReasoningOutput`: raw text plus parsed JSON. The task kinds are `classify_failure`, `judge_intent`, `attribute`, `narrate` and `plan`. The core validates the result itself (ADR 0003).
- **Adapters**, in `packages/adapters/src/reasoning/`:

  | Adapter | File | Use |
  |---|---|---|
  | `GeminiReasoning` | `gemini.ts` | Default LLM (`GEMINI_MODEL`, default `gemini-2.5-flash`). Plain `fetch`, no SDK. |
  | `DeepSeekReasoning` | `deepseek.ts` | Second LLM (`DEEPSEEK_MODEL`, default `deepseek-chat`). Used to show a live swap. |
  | `RulesReasoning` | `rules.ts` | Deterministic answers from the same evidence the core uses. Needs no key. |
  | `FaultReasoning` | `fault.ts` | Replays `fixtures/agentic/llm-faults.json` for scenario R. |

- **Selection by environment only.** `createReasoningFromEnv` (`factory.ts`) reads `REASONING_ADAPTER` = `gemini` | `deepseek` | `rules` | `fault`.
  - The default is `gemini` if a key exists, otherwise `rules`.
  - With a missing key or an unknown value, it falls back to rules. The adapter is then named `rules (degraded: GEMINI_API_KEY is not set)`, so the fallback is visible.
  - Keys are read in the factory and nowhere else. They are never logged.
  - Untrusted text is fenced in the prompt (`prompts.ts`) and scanned before the call.
- **Every LLM adapter is wrapped in `ResilientReasoning`** (`resilient.ts`):
  - A per-call timeout (`REASONING_TIMEOUT_MS`).
  - A retry budget for retryable HTTP errors.
  - A circuit breaker: it opens after N consecutive failures and lets one trial call through after a cooldown.
  - While the breaker is open, or after the retries are spent, the call goes to `RulesReasoning`. The answer is labelled `rules (degraded: <model> unavailable: <reason>)`, so the UI and the trajectory show the platform is degraded.
- **The same pattern guards the telemetry adapters.** `packages/adapters/src/resilience` provides the Breaker, Bulkhead and RetryBudget used by the live Prometheus, Loki and Tempo adapters. An LLM outage cannot block telemetry queries.

## Consequences

- The platform works with no key. Judges get the same trajectory every time with `REASONING_ADAPTER=rules`.
- A model outage mid-incident is a labelled degradation, not a failure. `tests/chaos/chaos.test.ts` kills the model after one call:
  - The breaker opens and rules take over.
  - The attribution and the plan are each proposed exactly once.
  - A hung model is cut off by the timeout.
- Swapping Gemini for DeepSeek is a one-line `.env` change and a restart. The same contract suite runs against every adapter (`tests/contracts/reasoning.contract.test.ts`). The live Gemini and DeepSeek runs are opt-in with `RUN_LIVE_LLM=1`, so tests stay free and offline.
- Because rules can answer every task, a model cannot be the only reason a decision was made. That is fine: the model's value here is the explanation and the operator question, not the arithmetic.
- Cost: prompts and parsing must be kept in step for two vendors. The breaker is per process, so two API instances may each trip it separately.

## Alternatives considered

- **Vendor SDKs (`@google/genai`, `openai`).** They add dependencies and their own retry logic, which would hide failures from our breaker. A single `fetch` call is easy to time out and test.
- **LLM only, no rules adapter.** The demo would depend on network access and a key, and an outage would stop the incident.
- **Rules only, no LLM.** Safe, but it misses the explanation quality and the "ask the operator one specific question" behaviour (NEEDS_REVIEW) the brief asks for. It would also leave the guardrails untested against a real model.
- **Let the model choose its fallback.** A failing component should not decide how to fail. The breaker is plain code.
