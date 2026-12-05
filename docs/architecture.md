# Architecture

CHA-BAGAN OPS AI is an incident commander for a service mesh. It reads telemetry, finds the change that broke the edge, proposes the least risky fix, applies it only when the safety rules allow, checks that users recovered, and lets a human close the incident.

This page covers:

1. The system in context (C4 level 1).
2. The containers (C4 level 2).
3. The hexagonal core: ports and the adapters behind them.
4. The eight-stage pipeline.
5. The design patterns and where they live.

Decisions are explained in the ADRs in `docs/adr/`.

---

## 1. System context (C4 level 1)

```mermaid
C4Context
  title System context: CHA-BAGAN OPS AI

  Person(sre, "On-call engineer", "Confirms attributions, approves plans, sets autonomy, closes incidents")
  Person(judge, "Judge / reviewer", "Replays scenarios A–R, changes the SLO config, swaps adapters")

  System(ops, "CHA-BAGAN OPS AI", "Measures the edge SLI, attributes the failure to a config change, plans and gates remediation, verifies recovery")

  System_Ext(mesh, "Payments service mesh", "payments-api, ledger-service, fx-rates … behind an Envoy edge (simulated from fixtures)")
  System_Ext(git, "Config repository + GitOps controller", "infra/mesh in Git; argocd-mesh syncs it, self-heal on")
  System_Ext(otel, "Observability stack", "OpenTelemetry Collector → Prometheus, Loki, Tempo")
  System_Ext(llm, "LLM providers", "Gemini (default), DeepSeek")

  Rel(sre, ops, "Uses", "Browser / HTTP")
  Rel(judge, ops, "Drives demo", "Browser / HTTP")
  Rel(mesh, otel, "Emits metrics, logs, traces", "OTLP")
  Rel(ops, otel, "Queries evidence; emits its own telemetry", "PromQL / LogQL / TraceQL, OTLP")
  Rel(ops, git, "Reads change history; opens revert PRs", "Git")
  Rel(git, mesh, "Syncs merged config", "GitOps")
  Rel(ops, llm, "Asks for explanations and proposals", "HTTPS JSON")
```

The platform never writes to the live mesh behind the GitOps controller's back. Fixes go through Git (ADR 0002).

## 2. Containers (C4 level 2)

```mermaid
C4Container
  title Containers: CHA-BAGAN OPS AI (local, all free)

  Person(sre, "On-call engineer")

  System_Boundary(ops, "CHA-BAGAN OPS AI") {
    Container(ui, "Web UI", "Next.js 16, React 19", "Overview, incidents, SLO, changes, topology pages")
    Container(lb, "Load balancer", "nginx :8088", "Round-robin, passive health, retry on the other instance")
    Container(api1, "API instance 1", "Next.js route handlers :3001", "IncidentCommand: /api/incidents/*, /api/slo, /api/settings, /api/readyz …")
    Container(api2, "API instance 2", "Next.js route handlers :3002", "Same code, same database")
    Container(worker, "Worker", "Node + tsx", "Drains the outbox (SKIP LOCKED), continues delayed Git sagas, writes a heartbeat")
    ContainerDb(pg, "Postgres 17", ":5433 chabagan", "Scenario runs, observations, incident_events, incidents projection, idempotency_keys, outbox, config versions, settings, simulated cluster, PRs")
    Container(core, "@ops/core", "TypeScript library, zero deps", "All decisions: SLI, burn ladder, attribution, blast radius, safety chain, lifecycle, remediation, agent, guardrails")
    Container(adapters, "@ops/adapters", "TypeScript library", "Postgres, fixtures, Prometheus/Loki/Tempo, Gemini/DeepSeek/rules/fault, simulated cluster, Git PR")
  }

  System_Boundary(obs, "Observability stack (infra/docker-compose.observability.yml)") {
    Container(col, "OpenTelemetry Collector", ":4317 / :4318, health :13133", "memory_limiter, resource, transform, tail_sampling, batch")
    ContainerDb(prom, "Prometheus", ":9090", "Metrics, recording + alert rules")
    ContainerDb(loki, "Loki", ":3110", "Logs")
    ContainerDb(tempo, "Tempo", ":3200", "Traces")
    Container(graf, "Grafana", ":3300", "Optional viewer")
  }

  System_Ext(llm, "Gemini / DeepSeek", "HTTPS")

  Rel(sre, lb, "HTTP")
  Rel(lb, api1, "HTTP")
  Rel(lb, api2, "HTTP")
  Rel(ui, api1, "fetch / server components")
  Rel(api1, core, "calls")
  Rel(api2, core, "calls")
  Rel(worker, core, "calls")
  Rel(api1, adapters, "builds from env")
  Rel(worker, adapters, "builds from env")
  Rel(adapters, pg, "SQL")
  Rel(adapters, prom, "PromQL")
  Rel(adapters, loki, "LogQL")
  Rel(adapters, tempo, "TraceQL")
  Rel(adapters, llm, "JSON over HTTPS, breaker + timeout")
  Rel(col, prom, "metrics")
  Rel(col, loki, "logs")
  Rel(col, tempo, "traces")
  Rel(prom, api1, "scrapes /api/metrics")
```

Notes:

- **Two API instances** share one Postgres. Idempotency keys, the event stream and the outbox live there. So any instance can serve any request, and a replayed action runs once even if the first instance died (R17).
- **Health:**
  - `/api/livez` says the process is up.
  - `/api/readyz` checks dependencies.
  - `/api/health` reports the platform's own status. It keeps working when the monitored service is fully down (R6).
- **Worker:** `apps/worker` runs separately from the API (`pnpm worker`). It claims outbox messages with `FOR UPDATE SKIP LOCKED`, so several workers never take the same one. It delivers notifications, continues Git sagas whose CI was delayed (`GIT_SIM_CI_DELAY_MS`), drives real GitOps PRs (section 4, "GitOps mode"), escalates stalled incidents (`STALL_TIMEOUT_MS`), and writes a heartbeat for the dead-man's switch.
- **Fixture mode:** without the observability stack, everything still runs from fixtures loaded into Postgres (`POST /api/scenarios/{id}/play`).

## 3. Hexagonal core: ports and adapters

The core (`packages/core`) has no dependencies and imports nothing outside itself. `tests/architecture/boundaries.test.ts` fails the build if that changes. Ports are declared in `packages/core/src/ports.ts`. Adapters live in `packages/adapters/src`.

| Port | Kind | Adapters | Selected by |
|---|---|---|---|
| `MetricsQuery` | driven | Fixture/Postgres replay (`db/stores.ts` `PgObservationStore`), Prometheus (`live/prometheus.ts`) | `PROMETHEUS_URL`; `createLiveTelemetry` in `live/index.ts` |
| `LogQuery` | driven | Fixture/Postgres replay, Loki (`live/loki.ts`) | `LOKI_URL` |
| `TraceQuery` | driven | Fixture/Postgres replay, Tempo (`live/tempo.ts`) | `TEMPO_URL` |
| `ChangeEvent` (+ `ChangeEventSource`, one per R10 source) | driven | Four source adapters, each normalising its vendor format at the boundary (`changes/native.ts`): `GitCommitSource` (commits + trailers), `GitOpsSyncSource` (controller sync operations), `KubernetesAuditSource` (audit.k8s.io/v1 events), `FeatureFlagSource` (flag audit log), all in `adapters/src/changes/*`, fixture-backed by `FixtureChangeFeed`. `MultiSourceChangeEvent` / `searchChangeSources` (`core/src/changes`) search every source, reject malformed records and report an unreachable source as unknown. Postgres replay (`PgObservationStore`). | the run's declared source inventory (`context.change_sources`; `fixtureChangeSources`) |
| `Remediation` | driven | `SimulatedClusterRemediation` (`remediation/simulatedCluster.ts`), `GitPullRequestRemediation` (`remediation/gitPullRequest.ts`) | action channel (`live_cluster` / `git_pr`) |
| `GitProvider` (`core/src/gitops/provider.ts`) | driven | `LocalGitProvider` (git CLI on a bare repo under `GITOPS_LOCAL_ROOT`), `GitHubProvider` (REST; `GITOPS_GITHUB_ENABLED=1`), in `adapters/src/git/*` | the GitOps connection's provider; `REMEDIATION_GIT_ADAPTER=simulated` forces the simulated PR |
| `Reasoning` | driven | `GeminiReasoning`, `DeepSeekReasoning`, `RulesReasoning`, `FaultReasoning`, all wrapped by `ResilientReasoning` (`reasoning/*`) | `REASONING_ADAPTER` |
| `Notification` (+ `Notifier`) | driven | `ConsoleNotifier` (JSON log line), `WebhookNotifier` (HTTP POST through `resilience`: timeout, retry budget, breaker, bulkhead; `Idempotency-Key`, optional HMAC), `OutboxNotifier` over `PgOutboxWriter` (stored in the caller's transaction; the worker relays with `relayOutboxNotification`), `MemoryNotifier`, `FanoutNotifier`; all in `adapters/src/notify/*`. Lifecycle events also reach the outbox through `PgIncidentStore.append`; `NotifyingSubscriber` forwards domain events to any notifier. | `NOTIFIER` = console / webhook (`NOTIFY_WEBHOOK_URL`) / outbox / memory (`notifierFromEnv`) |
| `AuditStore` | driven | `PgAuditStore` (`db/stores.ts`); the incident stream itself (`PgIncidentStore`) | `DATABASE_URL` |
| `Clock` | driven | System clock; scenario clock (evaluation time + elapsed) in `apps/web/src/server/incidents/service.ts` | — |
| `ScenarioStore`, `ObservationStore`, `ConfigStore` | driven | `PgScenarioStore`, `PgObservationStore`, `PgConfigStore` | `DATABASE_URL` |
| `IdempotencyStore` (`remediation/idempotency.ts`) | driven | `InMemoryIdempotencyStore` (core reference), `PgIdempotencyStore` | `DATABASE_URL` |
| `IncidentCommand` (+ `IncidentCommandHandler`, `CommandBus`) | driving | Declared in `core/src/ports.ts`. Pure handler `IncidentCommandDispatcher` / `decideIncidentCommand` (validation → idempotency → safety chain → State machine) and the reference `InMemoryCommandBus` in `core/src/pipeline/command.ts`. HTTP side: `apps/web/src/server/incidents/commands.ts` and the `/api/incidents/*` routes (not yet routed through the handler). | — |

Every outbound adapter goes through resilience code:

- `ResilientReasoning` (breaker, retry budget, timeout, rules fallback) for models.
- `packages/adapters/src/resilience` (Breaker, Bulkhead, RetryBudget) for Prometheus, Loki and Tempo.

The live adapters report every failed join as a gap (`live/gaps.ts`) and report backend health (`live/pipeline.ts`).

Contract tests (`tests/contracts/*`) run one suite per port against every adapter that is present.

## 4. The eight-stage pipeline (Pipes and Filters)

```mermaid
flowchart LR
  C[1 Collect] --> O[2 Observe] --> X[3 Correlate] --> A[4 Attribute] --> D[5 Decide] --> R[6 Remediate] --> V[7 Verify] --> L[8 Learn]
  A -. "decline: insufficient evidence" .-> H((Human review))
  D -. "block / hold" .-> H
  R -. "saga failed → compensate" .-> H
  V -. "not recovered" .-> H
```

Each stage takes typed input and returns typed output. Any stage can end the chain with a recorded reason: a decline, a block, a hold, a compensation or "not recovered". It never falls through silently.

| # | Stage | What it does | Main code | Scenario A (seed 42) result |
|---|---|---|---|---|
| 1 | **Collect** | Load fixtures into Postgres, or replay them as OTLP into the Collector. Normalise labels at the boundary. | `adapters/src/fixtures/loadScenario.ts`, `adapters/src/telemetry/*`, `scripts/telemetry/replay.ts`, `infra/otel/collector.yaml` | 30,000 requests, 02:00–02:05 |
| 2 | **Observe** | Honest SLI: apply exclusions (canary, rate-limited, retry attempts, off edge path), each with a count and a counterfactual. Multi-window burn ladder. 72-hour evaluator (R8). | `core/src/slo/{sli,exclusions,evaluate}.ts`, `core/src/slo/advanced/*` | 4,260/30,000 = 14.2%; burn 142×; tier 1 (60 m/5 m at 14.4×) pages |
| 3 | **Correlate** | Group an alert storm into one incident through the dependency graph. Join evidence by trace id, request id and exemplars. | `core/src/correlate/correlate.ts`, `adapters/src/live/evidence.ts` | One incident on payments-api |
| 4 | **Attribute** | Classify each 5xx/429 by response flag × reporter. Rank change candidates by mechanism, then timing. Name object, field, old → new, and change. Rule out alternatives, or decline. | `core/src/attribution/*` | DestinationRule `ledger-service` `maxConnections` 200 → 20, commit `a41f9c2`; evidence: `upstream_cx_overflow` 5,310, `upstream_rq_pending_overflow` 4,260, flag `UO` |
| 5 | **Decide** | Blast radius and severity. Plan from the recovery ladder (least invasive first, never restart the victim). Safety chain on each action. | `core/src/impact/*`, `core/src/remediation/planner.ts`, `core/src/safety/*` | SEV-1. Revert held for approval: human change by farhana.akter 8 min ago (30 min rule) |
| 6 | **Remediate** | Execute once per idempotency key. Multi-step changes run as a Saga with compensations. Git changes go as a revert PR. | `core/src/remediation/{idempotency,saga}.ts`, `adapters/src/remediation/*` | Revert PR restores 200 and 1024 after approval |
| 7 | **Verify** | Cause removed and symptom resolved are recorded separately, over a hold period. Loop detection escalates instead of retrying. | `core/src/remediation/verification.ts` | Close refused until verification is recorded |
| 8 | **Learn** | Calibration (precision, correct abstention, evidence-path validity). Post-incident review. Reuse of operator corrections. | `core/src/learn/*` (new; not yet exported from `@ops/core`) | Budget used recorded at close: 4,260 of 259,200 = 1.64% |

The agent (`core/src/agent/loop.ts`) walks stages 2–6 through typed tools under guardrails (ADR 0003). It proposes. Humans and the safety chain decide.

### Live feed (demo-mesh)

The scenarios A–R are recorded. The `LIVE` feed comes from `demo-mesh/`, five real Node services behind an Envoy-like sidecar (`pnpm mesh`). It goes through the same eight stages. Only Collect, Remediate and Verify differ:

```mermaid
flowchart LR
  M["demo-mesh<br/>(services, sidecar, change watcher)"] -- "snapshot of the last 5 min, every 30 s" --> P["POST /api/live/runs"]
  P --> RUN["Run of feed LIVE"] --> AN["Analysis<br/>(stages 2–5)"] --> INC["Incident<br/>/incidents/LIVE"]
  INC --> ACT["Approved action<br/>(right role, executed once)"] --> ORD["Live remediation order<br/>LRM-…, status pending"]
  ORD -- "GET /api/live/remediations (pull, every 3 s)" --> REM["demo-mesh remediator"]
  REM --> F["Reverts the real file<br/>(mesh JSON field or earlier code)"]
  REM -- "POST /api/live/remediations/{id}<br/>applied / failed" --> ORD
  F --> M
  M -- "next snapshots" --> V["Verify: recovery measured<br/>from snapshots after the fix"]
  V --> INC
```

- **Collect.** `POST /api/live/runs` takes a snapshot in the fixture format and stores it as a normal run (`apps/web/src/server/live.ts`). Failing snapshots with the same cause join the open incident instead of opening another.
- **Remediate.** The platform never writes demo-mesh's files. Executing an approved fix on a live incident records a remediation order (`packages/adapters/src/db/liveRemediationStore.ts`, migration `008_live_remediations.sql`). The mesh pulls it, like a GitOps agent, checks that the live value is still the bad one ("the world changed" otherwise), reverts the file and reports back. The revert is recorded as the platform's own change (`system:serviceaccount:payments:cha-bagan-ops`).
- **Verify.** Recovery is measured from the snapshots published after the execution (observation `measured`). "Cause removed" comes from the order's `applied` status.
- When `LIVE_INGEST_TOKEN` is set, every `/api/live/*` write and the order listing need `Authorization: Bearer <token>`. Unset, they accept only loopback callers (`apps/web/src/server/liveAuth.ts`); that check uses headers Next.js fills from the socket but a client can pre-set, so it is a guard for the local demo, not access control: set the token for anything reachable from other machines.
- An order names only a known kind (Deployment, DestinationRule, VirtualService, EnvoyFilter, ConfigMap) and a DNS-label name (`apps/web/src/server/liveTargets.ts`); the remediator resolves the file from its own mapping and refuses any path outside `demo-mesh/mesh/<kind>/` or `demo-mesh/services/`.

The wire format is in `demo-mesh/runtime/PROTOCOL.md`.

### GitOps mode: a real PR, synced by the controller (ADR 0006)

With `pnpm mesh --gitops`, a controller in demo-mesh (`demo-mesh-sync`) syncs a real Git repository to the mesh. When an enabled connection (`/settings/gitops`) owns the action's repository and path, a `git_pr` fix on a live feed takes the GitOps route (`apps/web/src/server/gitops/route.ts`). On that route the platform never writes live state: no remediation order, no simulated cluster. A direct live fix of an owned object is refused (`409 GITOPS_OWNED`). Everything else, including every replay A–R, keeps the simulated adapter.

```mermaid
sequenceDiagram
  actor H as Human (approver role)
  participant P as Platform (API)
  participant W as GitOps driver (worker every 5 s; the API also drives inline)
  participant G as Git repo (bare repo or GitHub)
  participant C as Controller (demo-mesh-sync)
  participant M as demo-mesh
  H->>P: approve plan, execute (git_pr)
  P->>G: open PR on ops/… (only the attributed field)
  P-->>H: 202 accepted, incident stays EXECUTING
  W->>G: run CI on the PR head (validate-mesh.mjs)
  H->>P: approve merge, bound to the head SHA
  W->>G: merge
  C->>G: fetch, sync the merge to the live mesh
  C->>P: POST /api/gitops/controllers/status (revision + fields)
  P->>P: synced only if the merge is in the revision and the fields match
  P->>P: complete_execution → VERIFYING
  M->>P: fresh snapshots after the sync
  H->>P: verify (measured recovery), then close
```

- **Pure decisions, imperative effects.** `core/gitops/machine.ts` decides each step of a remediation record (`opening → awaiting_approval_and_ci → merge_ready → merging → awaiting_sync → synced → verified`, plus failure states). `adapters/gitops/driver.ts` executes it against a `GitProvider` (`adapters/git/localGitProvider.ts` with the git CLI, or `githubProvider.ts` over REST) and records every transition (migration `010_gitops.sql`). The incident lifecycle is unchanged.
- **The worker is required.** `apps/worker/src/gitops.ts` drives due records every `GITOPS_DRIVER_MS` (CI polling, merge, sync deadlines). `/api/readyz` reports a stale driver as degraded.
- **Failures escalate** with evidence: CI failed or missing, merge conflict, approval timeout, sync timeout. A failure after merge proposes a compensating PR that needs its own approval.
- **Controller reporting** uses the live feed's token (`LIVE_INGEST_TOKEN`). The payload is in `demo-mesh/runtime/PROTOCOL.md`, "GitOps mode".

## 5. Design patterns and where they live

| Pattern | Used for | Where |
|---|---|---|
| Hexagonal (Ports and Adapters) | Whole system | `core/src/ports.ts`, `adapters/src/*`; enforced by `tests/architecture/boundaries.test.ts` |
| Pipes and Filters | The eight stages; stages 2–5 as one typed chain | Section 4; `core/src/pipeline/{stage,incident}.ts`: `Pipeline` (typed stages, stop with a recorded reason, skipped stages recorded, `StageRecord` timed by the `Clock` port, `onStageStart`/`onStage` hooks for spans) and `incidentPipeline` / `analyzeIncident` (measure → attribute → blast_radius → severity → plan → gate) |
| Strategy + Specification | Exclusion rules, budgeting method (Occurrences / Timeslices), ladder policy, autonomy level | `core/src/slo/exclusions.ts` (`EXCLUSION_RULES`), `core/src/slo/advanced/budgeting.ts`, `core/src/remediation/planner.ts`, `core/src/agent/types.ts` |
| Chain of Responsibility | Safety gate: human_recency → emergency → self_heal → sync_window → idempotency → blast_radius → autonomy → approval | `core/src/safety/{chain,guards}.ts` |
| State | Incident lifecycle; invalid transitions are refused by construction | `core/src/lifecycle/machine.ts` |
| Command + Saga | Incident commands (`IncidentCommand`); actions with idempotency key, precondition, execute, undo; Git revert saga | `core/src/pipeline/command.ts`, `core/src/remediation/{idempotency,saga}.ts` |
| Transactional Outbox | Notifications and queued work, written in the same transaction as the event | `adapters/src/db/incidentStore.ts`, `adapters/src/notify/outbox.ts` (`OutboxNotifier`, `PgOutboxWriter`, `InMemoryOutbox`), `migrations/002_incidents.sql` |
| Event Sourcing + CQRS | Incident history, audit, agent trajectories; `incidents` is a projection | `core/src/lifecycle`, `adapters/src/db/incidentStore.ts` |
| Anti-Corruption Layer | Old/new OTel attribute names, vendor formats (incl. Git / GitOps / Kubernetes audit / flag-service change records), raw model text | `infra/otel/collector.yaml` (transform), `adapters/src/live/*`, `adapters/src/changes/native.ts`, `core/src/agent/schema.ts` |
| Circuit Breaker, Bulkhead, Retry Budget | Every outbound adapter | `adapters/src/reasoning/resilient.ts`, `adapters/src/resilience/index.ts` (also wraps `adapters/src/notify/webhook.ts`) |
| Observer / Domain Events | Stage completion, state changes, human decisions | Lifecycle events → outbox, audit, UI; `InMemoryCommandBus.subscribe` → `NotifyingSubscriber` (`adapters/src/notify/subscriber.ts`); pipeline `onStage`; agent `onStep` |

## 6. Configuration

All policy lives in `config/platform.json`, not in code. A new version is stored in Postgres when saved from the SLO page (`PgConfigStore`). It covers:

- The objective (99.9% default) and the 30-day budget window.
- The four burn tiers: 60/5 min at 14.4×, 360/30 at 6×, 1440/120 at 3×, 4320/360 at 1×.
- The exclusion rules.
- The human-recency window (30 min) and the emergency pattern (`^EMERGENCY-`).

If you change the objective to 99%, the SLI, budget, burn and tiers are recomputed from the same stored data. In scenario A, tier 1 then stops firing and tier 2 still fires: 14.2× is under 14.4× but over 6×.
