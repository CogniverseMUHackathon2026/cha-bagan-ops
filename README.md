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

### URLs

| What | URL |
|---|---|
| Console (Overview, Incidents, SLO policy, Changes, Topology, Agent, Audit log) | http://localhost:3000 (pages take `?s=A` … `?s=H`) |
| Health, readiness, platform metrics | `/api/livez`, `/api/readyz`, `/api/metrics` |
| Grafana dashboard | http://localhost:3300/d/cha-bagan-ops |
| Prometheus alerts | http://localhost:9090/alerts |
| nginx in front of two API instances | http://localhost:8088 |

### Two API instances behind nginx (R17)

```bash
pnpm infra:up
env -u NODE_ENV pnpm --filter web build   # once; not while `pnpm dev` is using apps/web/.next
node scripts/serve-cluster.mjs            # api-3001 and api-3002 (next start) plus the worker
node scripts/serve-cluster.mjs kill 3001  # kill-one drill; http://localhost:8088 keeps answering
```

See `infra/README.md` for the full drill, the telemetry replay and the alert drills.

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
| `TELEMETRY_ADAPTER` | `fixture` | `fixture` (Postgres copy of the scenario) or `live` (Prometheus, Loki, Tempo). The indicator, attribution, health JSON and console read metrics, logs and traces through this port. In `live` mode a backend that cannot answer (breaker open, down, no data for the run, Collector down during the run) fails over to the Postgres copy for that signal, and `telemetry.degraded` / `telemetry.label` ("telemetry degraded: reading metrics from the Postgres copy ...") say so. Per-request rows always come from Postgres. |
| `PROMETHEUS_URL`, `LOKI_URL`, `TEMPO_URL` | `http://localhost:9090`, `:3110`, `:3200` | Backends for the live telemetry adapters |
| `GRAFANA_URL`, `OTEL_COLLECTOR_HEALTH_URL` | `http://localhost:3300`, `http://localhost:13133` | Links and pipeline health |
| `TELEMETRY_ON_BACKEND_DOWN` | `throw` | `empty` makes the live adapters return no data instead of an error when a backend is down |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_RESOURCE_ATTRIBUTES` | `http://localhost:4318`, `service.instance.id=api-3001` | The platform's own telemetry (R13) |
| `GIT_SIM_CI_DELAY_MS` | `0` | Delay simulated CI so the worker finishes the Git saga |
| `GIT_SIM_CI_FAIL` | unset | `1` makes simulated CI fail, so you can watch the saga compensate |
| `WORKER_POLL_MS`, `WORKER_BATCH`, `WORKER_ID` | `1000`, `25`, host-pid | Worker tuning |

To swap an adapter live, change `REASONING_ADAPTER` (for example `gemini` → `deepseek` or `rules`) or `TELEMETRY_ADAPTER`, restart, and run the same incident again. Nothing else changes.

## Checks and tests

```bash
pnpm typecheck                # every package
pnpm check                    # behaviour checks: attribution A–H, safety gate + lifecycle, agent (Q, R),
                              #   R8 72 h SLO evaluation, advanced scenarios I–R + R14 calibration
pnpm check:api                # HTTP end-to-end against the running server (BASE_URL=http://localhost:8088 for nginx)
pnpm test                     # vitest: architecture, core, agent, contracts, replay, chaos
pnpm slo:report               # print the SLI / burn report for each scenario
```

`pnpm check:api` opens about 20 test incidents in the demo database. Run the demo reset in [`docs/demo-script.md`](docs/demo-script.md) afterwards.

`pnpm test` runs every file in `tests/`. The Postgres-backed tests use a separate database (`chabagan_test`), so test runs never show up in the demo. If Postgres is down, those tests are skipped with the reason printed. Live Gemini and DeepSeek contract runs are opt-in: `RUN_LIVE_LLM=1 pnpm test` with real keys in the environment.

| Folder | What it proves |
|---|---|
| `tests/architecture` | The core imports no adapter, framework, driver or ambient I/O. The build fails otherwise. |
| `tests/core` | SLI and burn ladder numbers, each safety guard, every lifecycle transition, ladder and saga |
| `tests/agent` | Every guardrail by name; each scenario R fault caught by the right one |
| `tests/contracts` | One suite per port, run against every adapter (fixture, Postgres, rules/fault/Gemini/DeepSeek, simulated cluster, Git PR, outbox, operator corrections, idempotency lease) |
| `tests/replay` | Folding the event stream rebuilds the incident at every point; the Postgres store agrees |
| `tests/chaos` | The model dies mid-run, the agent is killed, 20 submissions race across two pools, the worker is killed mid-delivery. No action is lost or applied twice. |

## Demo (10 minutes)

The timed script, with who says what, exact clicks, expected numbers, backup plans and likely judge questions, is in [`docs/demo-script.md`](docs/demo-script.md). The live path:

1. **Overview** http://localhost:3000/?s=A: 14.2% of payments failing (4,260 of 30,000), burn 142× against 99.9%, tier 1 pages on both windows, 1.64% of the 30-day budget used. Every exclusion rule is listed with its count.
2. **Incident** http://localhost:3000/incidents/A: DestinationRule `ledger-service`, `maxConnections` 200 → 20 (and `http1MaxPendingRequests` 1024 → 10) in commit `a41f9c2`, flag UO, with metric, log and span evidence. The Git revert is held: a human changed it 8 minutes ago.
3. **Approve as platform-engineer** → the approval, one execution (revert PR → CI → sync → verify) and "cause removed: yes · symptom resolved: yes" → **Close incident**. Replaying the same idempotency key returns the stored outcome.
4. **Part II:** `/slo` (objective and exclusions recomputed live), `/changes`, `/topology`, `/agent` (trajectory, prompt injection Q, faulty model R, kill switch), `/audit`, Grafana and Prometheus alerts.

### Demo roles

Identity is demo-grade: the caller names itself in `actor`. These fictional identities carry a role:

| Actor | Role | Used in the demo for |
|---|---|---|
| `sre-demo` | sre-on-call | approving pod and default actions (scenario E), closing incidents, autonomy and kill switch |
| `platform-demo` | platform-engineer | approving mesh changes such as the DestinationRule revert in A, F, G and H |
| `owner-demo` | service-owner | approving Rollout, Deployment and feature-flag actions |
| `manager-demo` | engineering-manager | a human role with no default approvals |

Which role must approve an action comes from the safety policy (`core/safety/types.ts`), not from the UI. A human with the wrong role gets `403 ROLE_REQUIRED`. An agent id (`auto-agent`, `agent-*`, `*[bot]`) can never approve, confirm a cause, change autonomy or close: those calls return `403`.

### Reset and seed

```bash
pnpm fixtures [--seed 42]     # regenerate scenarios A–H (pnpm fixtures:advanced for I–R)
curl -s -X POST localhost:3000/api/incidents -H 'content-type: application/json' \
  -d '{"scenario_id":"A","actor":"sre-demo"}'          # a fresh scenario A incident
```

On the incident page, the approval dialog of a resolved incident offers **Replay as a fresh incident**. Incident history is append-only; replaying opens a new incident and never edits an old one. The full reset is in [`docs/demo-script.md`](docs/demo-script.md#2-reset-before-the-demo).

The same flow works from the command line:

```bash
curl -X POST localhost:3000/api/scenarios/A/play -H 'content-type: application/json' -d '{"actor":"sre-demo"}'
curl 'localhost:3000/api/incidents'                 # find the incident id
curl localhost:3000/api/incidents/INC-001           # plan, gate decisions, timeline
pnpm check:api                                      # scripted end-to-end check of the API
```

### Known limitations

Every requirement and scenario is mapped to code, tests and demo steps in [`docs/requirements-map.md`](docs/requirements-map.md), with the gaps listed honestly. In short: scenarios I–P are verified by `pnpm check` but have no page of their own; the incident page's `?autonomy=` switch is a preview (execution uses `PUT /api/settings`); the Collector-outage and API-instance-kill drills are scripts, not automated tests; and the mesh, cluster and Git remote are simulated.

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
docs/             Problem statement, architecture, ADRs, requirements map, demo script
```

## Team and credits

- Team name: _TBD_
- Members: _TBD_
- Built with Next.js, React, Tailwind CSS, Postgres, the OpenTelemetry Collector, Prometheus, Loki, Tempo and Grafana. Gemini and DeepSeek are optional reasoning back-ends.
- Problem statement: MU AI Builders Hackathon 2026 (`docs/problem-statement.pdf`).
