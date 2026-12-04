# CHA-BAGAN OPS AI

An AI incident commander for a payments service mesh. Built for the MU AI Builders Hackathon 2026.

## What it is

When users start seeing errors, the platform works through the incident in order:

1. **Measures the real user impact.** It computes the error rate that users actually saw, and says which requests it excluded and why: canary traffic, rate-limited requests, retries of a request that already failed.
2. **Finds the change that caused it.** It names the object, the field, the old and new value, and the commit, with a metric, a log line and a trace span as evidence. If the evidence is not enough, it says so and asks a human.
3. **Proposes the least risky fix.** The fix is never "restart the service that looks broken".
4. **Checks the fix against safety rules written in code.** It will not auto-revert a human change from 8 minutes ago or an emergency change, or fight the GitOps controller.
5. **Applies the fix once.** A retry or a double click does not apply it twice. Config fixes go through a Git pull request.
6. **Checks that users recovered.** A human closes the incident, with the error budget used recorded.

An AI agent (Gemini or DeepSeek) helps by reading evidence and proposing steps, but it is boxed in. Every rule that matters is TypeScript outside the model. With no API key, a deterministic rules engine does the same job.

## Quick start

Requirements:

- Node 24.
- pnpm 11. This repo uses pnpm only.
- Docker, for Postgres and the optional observability stack.

```bash
cp .env.example .env          # then edit; see "Environment" below
pnpm setup                    # install, generate fixtures A–H and I–R, start Postgres (:5433)
pnpm dev                      # web UI + API on http://localhost:3000
pnpm worker                   # in a second terminal: outbox worker + heartbeat
```

Optional extras:

```bash
pnpm db:up                    # start Postgres only (pnpm setup already does this)
pnpm infra:up                 # OTel Collector, Prometheus, Loki, Tempo, Grafana, nginx (see infra/README.md)
pnpm db:down                  # stop Postgres
```

Database migrations run automatically on the first request.

> **Windows note:** if your shell sets `NODE_ENV=development` globally, `next build` fails. Clear it for build commands, for example `env -u NODE_ENV pnpm --filter web build`.

### Two API instances behind nginx (R17)

```bash
pnpm infra:up
cd apps/web && pnpm build
pnpm exec next start -p 3001      # terminal 1
pnpm exec next start -p 3002      # terminal 2
# open http://localhost:8088
```

See `infra/README.md` for the kill-one drill.

## Environment

All variables live in one `.env` at the repo root. The web app and the worker both load it. Never commit real keys.

| Variable | Default / example | What it does |
|---|---|---|
| `DATABASE_URL` | `postgres://ops:ops@localhost:5433/chabagan` | Postgres for runs, incidents, outbox, idempotency keys |
| `REASONING_ADAPTER` | `gemini` | `gemini`, `deepseek`, `rules` or `fault`. With no key it falls back to `rules` and labels the fallback. |
| `GEMINI_API_KEY` | `your-gemini-key-here` | Placeholder. Put your own key here. |
| `GEMINI_MODEL` | `gemini-2.5-flash` | |
| `DEEPSEEK_API_KEY` | `your-deepseek-key-here` | Placeholder. Put your own key here. |
| `DEEPSEEK_MODEL` | `deepseek-chat` | |
| `REASONING_TIMEOUT_MS` | `20000` | Per-call model timeout. The breaker and rules fallback sit on top. |
| `REASONING_FAULTS_PATH` | `fixtures/agentic/llm-faults.json` | Fault script for `REASONING_ADAPTER=fault` (scenario R) |
| `PROMETHEUS_URL`, `LOKI_URL`, `TEMPO_URL` | `http://localhost:9090`, `:3110`, `:3200` | Live telemetry adapters. Leave unset to use fixtures. |
| `GRAFANA_URL`, `OTEL_COLLECTOR_HEALTH_URL` | `http://localhost:3300`, `http://localhost:13133` | Links and pipeline health |
| `TELEMETRY_ON_BACKEND_DOWN` | `throw` | `empty` makes the live adapters return no data instead of an error when a backend is down |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_RESOURCE_ATTRIBUTES` | `http://localhost:4318`, `service.instance.id=api-3001` | The platform's own telemetry (R13) |
| `GIT_SIM_CI_DELAY_MS` | `0` | Delay simulated CI so the worker finishes the Git saga |
| `GIT_SIM_CI_FAIL` | unset | `1` makes simulated CI fail, so you can watch the saga compensate |
| `WORKER_POLL_MS`, `WORKER_BATCH`, `WORKER_ID` | `1000`, `25`, host-pid | Worker tuning |

To swap an adapter live, change `REASONING_ADAPTER` (for example `gemini` → `deepseek` or `rules`), restart, and run the same incident again. Nothing else changes.

## Checks and tests

```bash
pnpm typecheck                # every package
pnpm check                    # behaviour checks: attribution A–H, safety gate, agent (Q, R)
pnpm test                     # vitest: architecture, core, contracts, replay, chaos
pnpm slo:report               # print the SLI / burn report for each scenario
```

`pnpm test` runs every file in `tests/`. The Postgres-backed tests use a separate database (`chabagan_test`), so test runs never show up in the demo. If Postgres is down, those tests are skipped with the reason printed. Live Gemini and DeepSeek contract runs are opt-in: `RUN_LIVE_LLM=1 pnpm test` with real keys in the environment.

| Folder | What it proves |
|---|---|
| `tests/architecture` | The core imports no adapter, framework, driver or ambient I/O. The build fails otherwise. |
| `tests/core` | SLI and burn ladder numbers, each safety guard, every lifecycle transition, ladder and saga |
| `tests/agent` | Every guardrail by name; each scenario R fault caught by the right one |
| `tests/contracts` | One suite per port, run against every adapter (fixture, Postgres, rules/fault/Gemini/DeepSeek, simulated cluster, Git PR, outbox) |
| `tests/replay` | Folding the event stream rebuilds the incident at every point; the Postgres store agrees |
| `tests/chaos` | The model dies mid-run, the agent is killed, 20 submissions race across two pools, the worker is killed mid-delivery. No action is lost or applied twice. |

## Demo walkthrough (about 10 minutes)

Start with `pnpm setup`, `pnpm dev` and `pnpm worker`. Open http://localhost:3000. Pick a scenario from the **Replay** menu in the header. Pages take `?s=A` … `?s=H`.

**1. Scenario A: the honest number (Overview, `/?s=A`).**

- 4,260 of 30,000 requests failed: 14.2%.
- The burn rate is 142× against a 99.9% objective. Tier 1 (1 h and 5 min windows, threshold 14.4×) pages. Both windows are shown, with the single-window rate beside them.
- The budget used is 4,260 of 259,200 allowed failures in 30 days, so 1.64%.

**2. Change the policy (`/slo?s=A`).**

- Set the objective to 99%. The same stored data is recomputed: burn 14.2×, tier 1 stops, tier 2 still fires.
- Switch to `?s=B`. The failing canary's 4,242 requests are excluded and named. The user-visible rate is 0.07%, so there is no page.
- On `?s=C`, 9,000 rate-limited requests are excluded and reported as shed.

**3. The cause (`/changes?s=A`).** DestinationRule `ledger-service`, `maxConnections` 200 → 20, in commit `a41f9c2`.

- People and times: authored by farhana.akter at 01:57, merged by rakib.hasan at 01:58:10, synced at 01:59:30.
- Evidence: `upstream_rq_pending_overflow` = 4,260 and response flag `UO`.
- Ruled out: ledger-service is not down (8/8 ready), and payments-api is the symptom, not the cause.

**4. The incident (`/incidents` → A).**

- The plan puts a Git revert first and never a restart. The revert is **held**: "human change by farhana.akter 8 min ago".
- Try to close now: it is refused, because there is no recorded verification yet.
- Approve as a platform engineer. The revert PR restores `maxConnections` 200 and `http1MaxPendingRequests` 1024.
- Submit the same action again with the same idempotency key. Nothing is applied twice, and the replay appears in the timeline.
- Record the verification, then close. The budget used is recorded with the closure.

**5. Safety rules.**

- Scenario F: the `EMERGENCY-4815` commit (22 min old) is held even at L3.
- Scenario G: a live patch is blocked because `argocd-mesh` has self-heal on with a 30 s reconcile. The fix goes through Git instead (ADR 0002).
- Scenario H: the rollback runs, but errors stay at 100%. The incident stays open and escalates instead of looping.

**6. The agent.**

- Run the agent on the incident (`POST /api/incidents/<id>/agent/run`) and open its trajectory. Each step shows the tool, its arguments, the guardrail verdicts, the tokens and the duration.
- Raise autonomy to L3 in settings: an action held at L2 now runs. Press the kill switch: the agent stops within one step.
- Set `REASONING_ADAPTER=fault` and restart (scenario R). Every bad model output is rejected by a named guardrail, and the loop budget stops the run.
- Scenario Q: the "ignore previous instructions" text in a commit message is flagged and ignored, and the pool limit is still found.

**7. Resilience.**

- Stop one API instance behind nginx. The UI keeps working.
- Stop the model (bad key or no network). The breaker opens and the rules engine takes over, labelled "degraded".

The same flow works from the command line:

```bash
curl -X POST localhost:3000/api/scenarios/A/play -H 'content-type: application/json' -d '{"actor":"sre-demo"}'
curl 'localhost:3000/api/incidents'                 # find the incident id
curl localhost:3000/api/incidents/INC-001           # plan, gate decisions, timeline
env -u NODE_ENV pnpm exec tsx scripts/check-api.ts  # scripted end-to-end check of the API
```

Every requirement and scenario is mapped to code and demo steps in [`docs/requirements-map.md`](docs/requirements-map.md).

## Architecture in one page

- **Hexagonal.** `packages/core` holds every decision: SLI, burn ladder, attribution, blast radius, safety chain, lifecycle, remediation, agent and guardrails. It has zero dependencies and imports nothing outside itself. A test enforces this.
- **Adapters.** `packages/adapters` implements the core's ports: fixtures, Postgres, Prometheus/Loki/Tempo, Gemini/DeepSeek/rules/fault reasoning, a simulated cluster and Git pull requests.
- **Driving side.** `apps/web` (Next.js API + UI) and `apps/worker` build adapters from the environment and call the core.
- **Pipeline.** Collect → Observe → Correlate → Attribute → Decide → Remediate → Verify → Learn. Any stage can stop the chain with a recorded reason.
- **Safety chain** (Chain of Responsibility): human recency → emergency → self-heal ownership → sync window → idempotency → blast radius → autonomy → approval. A block cannot be approved away.
- **State.** Incidents are event-sourced in Postgres: append-only events with a projection. The outbox and the idempotency keys share the same transaction, so two API instances and the worker can serve one incident safely.
- **Configuration.** All policy is in `config/platform.json`: objective, budget window, burn tiers, exclusion rules, human-recency window and emergency pattern.

Diagrams (C4 context and container), the ports map and the pattern map are in [`docs/architecture.md`](docs/architecture.md). Decisions are recorded in [`docs/adr/`](docs/adr):

1. [Hexagonal core with ports](docs/adr/0001-hexagonal-core-with-ports.md)
2. [Remediate through Git, never against the GitOps controller](docs/adr/0002-remediate-through-git-not-against-gitops.md)
3. [Guardrails enforced outside the model](docs/adr/0003-guardrails-enforced-outside-the-model.md)
4. [Event-sourced incidents, outbox and idempotency in Postgres](docs/adr/0004-event-sourced-incidents-outbox-idempotency.md)
5. [Reasoning adapters with rules fallback and circuit breaker](docs/adr/0005-reasoning-adapters-with-rules-fallback.md)

## Repository layout

```
apps/web          Next.js 16 UI + API routes (IncidentCommand)
apps/worker       Outbox worker, saga continuation, heartbeat
packages/core     Domain core: pure TypeScript, no dependencies
packages/adapters Port implementations
config/           platform.json (all policy)
fixtures/         Scenarios A–H, advanced I–R, agentic faults (seed 42)
infra/            OTel Collector, Prometheus, Loki, Tempo, Grafana, nginx
scripts/          Fixture generators, check scripts, telemetry replay
tests/            vitest suites
docs/             Problem statement, architecture, ADRs, requirements map
```

## Team and credits

- Team name: _TBD_
- Members: _TBD_
- Built with Next.js, React, Tailwind CSS, Postgres, the OpenTelemetry Collector, Prometheus, Loki, Tempo and Grafana. Gemini and DeepSeek are optional reasoning back-ends.
- Problem statement: MU AI Builders Hackathon 2026 (`docs/problem-statement.pdf`).
