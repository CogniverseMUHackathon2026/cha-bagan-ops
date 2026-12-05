# Local infrastructure (R7, R9, R13, R17)

Everything here is a free, local stand-in. One compose file runs all of it:

```bash
docker compose -f infra/docker-compose.observability.yml up -d     # start (or: pnpm infra:up)
docker compose -f infra/docker-compose.observability.yml ps        # status
docker compose -f infra/docker-compose.observability.yml down      # stop (keeps data volumes)
docker compose -f infra/docker-compose.observability.yml down -v   # stop and wipe telemetry data
```

The app's own Postgres stays in the root `docker-compose.yml` (`pnpm db:up`).

## What runs, and where

| Piece | Image | Host port | Role |
|---|---|---|---|
| nginx | `nginx:1.27.3-alpine` | **8088** | R17 load balancer in front of two API instances on host ports 3001 and 3002 |
| OpenTelemetry Collector | `otel/opentelemetry-collector-contrib:0.116.1` | **4317** (OTLP gRPC), **4318** (OTLP HTTP), 8888 (its own metrics), 13133 (health) | R7: the one entry point for traces, metrics and logs |
| Prometheus | `prom/prometheus:v3.1.0` | **9090** | Metrics backend. Receives remote write from the collector, evaluates the alert rules in `prometheus/rules/` |
| Loki | `grafana/loki:3.3.2` | **3110** (container 3100; host 3100 is taken on this PC) | Logs backend (receives OTLP at `/otlp`) |
| Tempo | `grafana/tempo:2.6.1` | **3200** | Traces backend (receives OTLP gRPC from the collector) |
| Grafana | `grafana/grafana:11.4.0` | **3300** | Viewer, anonymous admin, three datasources, plus the provisioned dashboard **CHA-BAGAN OPS AI — live** |

Port 8080 is used by something else on this machine, so nothing here uses it.

## Collector pipelines (`otel/collector.yaml`)

- **Receivers:**
  - `otlp` (gRPC + HTTP)
  - `prometheus`, which scrapes the platform's own `/api/metrics` on `host.docker.internal:3001`, `:3002` (job `chabagan-api`) and the dev server on `:3000` (job `chabagan-dev`)
- **Processors:**
  - `memory_limiter` (400 MiB, applied first)
  - `resource` (adds `deployment.environment=hackathon-local` and `platform=cha-bagan-ops`)
  - `transform` normalises semantic conventions on spans, logs and metric points:
    - `http.status_code` → `http.response.status_code`
    - `http.method` → `http.request.method`
    - `net.peer.name` → `server.address`
    - `net.peer.port` → `server.port`
    - `http.url` → `url.full`

    Next.js itself still emits the old names, so the platform's own spans exercise this too.
  - `tail_sampling` keeps:
    - every ERROR-status trace
    - every trace with an HTTP status from 429 to 599
    - every trace slower than 1 s
    - every platform trace containing an `ops.stage`, `ops.tool` or `gen_ai.system` span
    - 10% of the rest
  - `batch`
- **Connectors:**
  - `forward/sampling` and `forward/platform` fan traces out
  - `spanmetrics` turns the platform's own spans (`service.name=cha-bagan-*`) into `traces_span_metrics_calls_total` and duration histograms, so the platform's SLO comes from its own traces
- **Exporters (one backend per signal):**
  - traces → Tempo
  - logs → Loki (native OTLP)
  - metrics → Prometheus via **remote write**, so replayed samples keep their own timestamps and exemplars

Prometheus scrapes the collector's own metrics **directly** (`otel-collector:8888`, every 5 s). When the collector dies, `up{job="otel-collector"}` turns 0. A dead collector cannot report its own death.

Backend settings that make faithful, idempotent replays of past data possible:

- **Prometheus:**
  - `out_of_order_time_window: 30d`
  - `--enable-feature=exemplar-storage`
  - 30 d retention
- **Loki:**
  - `ops.run` is an index label, so each replay run is its own stream
  - the ingester answers for any age
- **Tempo:**
  - blocks keep the span timestamps (`ingestion_time_range_slack: 720h`)
  - the ingesters are searched for 30 d
  - 30 d retention

## Fixture replay and live adapters (R7, R9)

```bash
# 1. Push scenario A into the collector, tagged ops_run="A". Original timestamps; safe to repeat.
pnpm exec tsx scripts/telemetry/replay.ts --scenario A
# 2. Read it back through the live adapters (PromQL / LogQL / TraceQL) and compare with the fixture.
pnpm exec tsx scripts/telemetry/check-live.ts --resend --breaker
# 3. The three R7 pipeline faults, and check that each one is NOTICED as a gap.
pnpm exec tsx scripts/telemetry/replay.ts --scenario A --run A-faults --faults all
pnpm exec tsx scripts/telemetry/check-live.ts --skip-happy --faults-run A-faults
# 4. Wall-clock replay at 5x: SLOPageBurn fires (142x on 5 m and 1 h), then clears about 5 min after.
pnpm exec tsx scripts/telemetry/replay.ts --scenario A --run A-live --live --speed 5
```

(Prefix `env -u NODE_ENV` on this machine.)

The replay records request observations as the cumulative counter `edge_requests_total`. Its labels are:

- `service`, `route`, `outcome`, `status_code`, `response_flags`
- `rollout`, `mesh_rejected`, `attempt`
- `ops_run`

It also attaches exemplars that link to the error trace, found through the x-request-id named in a log line.

Metric series become gauges (one sample at `window_end`, with `ops_window_start_ms`). Logs and spans keep their original ids, carried as `ops.orig_*`. Each run gets its own trace-id space, so runs never merge in Tempo, and the live adapter translates the ids back.

**Injected faults:**

| Fault | What the replay does | What the platform reports |
|---|---|---|
| `broken-traceparent` | Spans from the downstream service start a new trace id | `trace_incomplete` (logs name a service that has no span in the trace) and `orphan_span` (a re-rooted span's parent is missing) |
| `split-sampler` (simulated) | Half of each multi-span trace is dropped, as a second collector replica without trace-id-aware load balancing would | `orphan_span` / `trace_incomplete` |
| `dropped-exemplars` | The edge counters carry no exemplars | `exemplar_missing`; the join falls back to x-request-id |

The live adapters are in `packages/adapters/src/live/`:

- `PrometheusMetricsQuery`
- `LokiLogQuery`
- `TempoTraceQuery`
- `LiveEvidence` (joins by trace_id, x-request-id and exemplar)
- `PipelineHealth`

Every outbound call goes through `ResilientHttp` (`packages/adapters/src/resilience`):

- a circuit breaker
- a bulkhead (4 concurrent per backend)
- a retry budget (20% of attempts per minute)
- a 5 s timeout
- a query budget (240 queries per minute per backend), so the platform's own polling stays bounded

The adapters never return a silent `[]`:

- an unreachable backend raises `TelemetryDegradedError`
- an empty answer is recorded as a `no_data` gap
- results are labelled with a `collector_outage` gap while the collector is down

Each query is kept with a Grafana Explore link (`recentQueries()`) that opens the real query.

### What reads them: `TELEMETRY_ADAPTER=live` drives the analysis

`apps/web/src/server/telemetry/read.ts` (`readRunTelemetry`) is the only way the app reads a run's metrics, logs and traces. The run analysis (`server/incidents/analysis.ts`, which the incident API, the agent's tools and the console view all use) and the Health JSON (`server/health.ts`, `GET /api/health`) go through `ctx.telemetry`'s ports:

- `fixture` (default): the Postgres copy of the scenario. Results are identical to reading the store directly.
- `live`: PromQL, LogQL and TraceQL against Prometheus, Loki and Tempo. The run's `ops_run` key is its scenario id (`TELEMETRY_RUN_KEY=run` uses the run id), so replay the scenario first.

Per-request rows have no live port (the replay keeps only the `edge_requests_total` counter), so they always come from Postgres. Change events come from the `ChangeEvent` port on Postgres.

**Failover (Section 14C), per signal, automatic and labelled:**

| Live path state | What is read | What the platform says |
|---|---|---|
| Healthy | the live backend | `telemetry.label = "live telemetry: metrics from Prometheus, logs from Loki, traces from Tempo"` |
| `TelemetryDegradedError`, breaker open, query budget spent | the Postgres copy (the independent, last-known path) | `telemetry.degraded = true`, `"telemetry degraded: reading metrics from the Postgres copy (last-known source) (Prometheus could not answer (circuit_open)) ..."`, plus a line in the attribution's `missingEvidence` |
| Backend answers but holds nothing for the run (`no_data`) | the Postgres copy | same, with the `no_data` reason |
| Collector down, outage starts inside the run's window | the Postgres copy | same, "the live copy may be partial" |
| Collector down after the run's window | the live backend (the run's data is complete) | `degraded = true`, the Collector label, and a `collector_outage` line in `missingEvidence` |
| Both paths fail | nothing: analysis stops | `TelemetryUnavailableError` (`readOnly: true`; the store's error code is kept, so an unreachable store answers 503) |

The `telemetry` object (adapter, degraded, label, per-signal `servedBy`/backend/reason, Collector state, gaps, Grafana Explore links of the queries behind the rows) is carried in `GET /api/health`, the run analysis and the console view model. Live gaps that do not trigger a failover (`orphan_span`, `trace_incomplete`, `truncated`, `exemplar_missing`) are added to the attribution's `unknowns`, never folded into zeros. A live analysis is cached 60 s (10 s while degraded), so an outage or a recovery shows on the next read.

Tempo holds the Collector's tail-sampled traces: every error, 429-599 or slow trace and 10% of the rest. For scenario A it returns the 3 spans of the failing trace, and the healthy 2-span trace is usually sampled out. The attribution and its evidence are the same, because the evidence lies in the failing trace.

**Verified 2026-12-04** (`replay.ts --scenario A`, then the run analysis built with `TELEMETRY_ADAPTER=live`):

- The attribution is the same as in fixture mode: `DestinationRule/ledger-service trafficPolicy.connectionPool.tcp.maxConnections: 200 -> 20`, pool_overflow, SEV-1, SLO decision page, the same evidence ids (MET-A592/593/598/599, LOG-A567/568, SPN-A186/187/188, orphan SPN-A188), 6 ruled out.
- The metrics and logs rows are equal to the fixture rows. The live spans are equal to their fixture rows.
- With `PROMETHEUS_URL` pointed at a dead port, metrics fail over to Postgres, and the result is labelled `telemetry degraded: reading metrics from the Postgres copy ...`. The attribution is unchanged.
- With the Collector stopped, the analysis reads `telemetry degraded: DEGRADED: OpenTelemetry Collector down since …`. The run's data stays live, because the run precedes the outage. A `collector_outage` line appears in `missingEvidence`.

## 90-second Collector outage drill (R7)

```bash
pnpm exec tsx scripts/telemetry/replay.ts --scenario A --run A-outage --outage 90
#   stops chabagan-infra-otel-collector-1 halfway through, spools the undelivered batches
#   (content-addressed files in %TEMP%/cha-bagan-otlp-spool/A-outage), restarts it after 90 s,
#   then forwards only the spooled batches.
# during the outage, in another terminal:
pnpm exec tsx scripts/telemetry/check-live.ts --outage --run A
# afterwards: exact counts (no double counting) plus the outage window as Prometheus recorded it
pnpm exec tsx scripts/telemetry/check-live.ts --run A-outage --outage-history
```

**Expected (verified 2026-12-04):**

- The live status reads `DEGRADED: OpenTelemetry Collector down since …`.
- Every query carries a `collector_outage` gap, and empty answers become `no_data` gaps instead of zeros.
- `TelemetryCollectorDown` fires and then clears.
- `up{job="otel-collector"}` shows the 100 s window.
- After the restart, run A-outage reads 30000 / 30000 requests, 8 / 8 series, 3 / 3 logs and 3 / 3 error-trace spans.
- Re-sending a whole run leaves every count unchanged.

**Limitation:** traces still waiting for a tail-sampling decision (5 s) exist only in collector memory and are lost if it dies. The drill stops the collector 8 s after the last accepted batch, so it does not mix the two effects.

## Alerts (`prometheus/rules/platform.yml`) — R13 and the three 14B alerts

Without Alertmanager, firing and clearing show at <http://localhost:9090/alerts> and as `ALERTS{alertname=…}`. The Grafana dashboard plots that history.

| Alert | Condition (window) | Recovery | Input |
|---|---|---|---|
| **SLOPageBurn** (14B-1) | Edge burn > 14.4x on 5 m **and** 1 h, held for 1 m | Either window drops below 14.4x | `edge_requests_total`, excluding canary, retries and 429 (`ops:edge_burn_rate:*`) |
| **WorkerStalledOrQueueAged** (14B-2) | Worker heartbeat older than 60 s, or oldest queued action older than 120 s, held for 30 s | Heartbeat fresh and queue age under 120 s | `/api/metrics`: `chabagan_worker_heartbeat_age_seconds` (seconds since the freshest worker heartbeat; `-1` = never, which also fires) and `chabagan_outbox_lag_seconds` (age of the oldest due, undispatched outbox message) |
| **SelfHealReverted** (14B-3) | Any self-heal revert of a platform action in the last 10 m (either series) | 10 m with no revert | `/api/metrics`: `chabagan_selfheal_reverts_total` (counted from the event store: `action_refused` events carrying `selfHealRevert`, written when the self_heal guard finds the GitOps controller reverts the platform's change, scenario G). Also `ops_selfheal_reverts_total`, pushed over OTLP by `recordSelfHealRevert()` at the same moment |
| PlatformSLOBurn | The platform's own 99% SLO burning > 14.4x on 5 m and 1 h | Either window below 14.4x | Spanmetrics of `cha-bagan-api` SERVER spans |
| DeadMansSwitch | Always firing (watchdog) | n/a: it is wrong if it ever stops | `vector(1)` |
| PlatformHeartbeatMissing | No `ops_platform_heartbeat_total` sample for 2 m | A heartbeat arrives | The OTel SDK in every API instance, every 15 s |
| TelemetryCollectorDown | `up{job="otel-collector"} == 0`, held for 15 s | The scrape succeeds | Prometheus' direct scrape of the collector |

**Verified firing → clearing on 2026-12-04:**

- `SLOPageBurn` (live replay A at 5x): 07:39:09 → 07:44:04
- `TelemetryCollectorDown`: 07:35:34 → 07:36:59
- `PlatformHeartbeatMissing`: cleared at 07:42:54 when the first heartbeat arrived
- `SelfHealReverted` (simulated revert): fired 07:45:38
- `SelfHealReverted` from the event-store counter: `pnpm check:api` refused scenario G's live patch (self_heal guard, evidence LOG-G081), `chabagan_selfheal_reverts_total` 1 → 2, alert fired 08:46:38 UTC; it clears 10 min after the last revert

## Platform self-telemetry (R13)

- `apps/web/src/instrumentation.ts` starts `@vercel/otel` with OTLP/HTTP exporters for traces, metrics and logs, using `service.name=cha-bagan-api` and `service.instance.id=api-<PORT>`.
- `apps/web/src/server/telemetry` provides:
  - `withStageSpan`, `withStageSpanSync`, `withToolSpan`, `withLlmSpan`, `recordAgentStepSpan`, `gateDecisionAttrs`, `recordLlmTokens`, `recordLog`, `recordSelfHealRevert`
  - `telemetryHealth()`, which returns `degraded` with a label when exports to the collector fail. The app never crashes because of this.
  - If the tracer itself fails, the work runs without a span. A telemetry failure never reaches the request.
- `OTEL_SDK_DISABLED=true` turns it off.

**Spans the platform emits** (service `cha-bagan-api`, children of the HTTP request span):

| Span | Where | Key attributes |
|---|---|---|
| `stage analyze` > `stage measure`, `stage attribute`, `stage blast`, `stage severity` | run analysis (`server/incidents/analysis.ts`), once per run, config version and adapter | `ops.stage`, `ops.run.id`, `ops.telemetry.adapter` / `.degraded` / `.label` / `.served_by` / `.gaps`, row counts, `ops.slo.decision`, `ops.attribution.kind` / `.object` / `.field` / `.unknowns`, `ops.blast.*`, `ops.severity` |
| `stage plan`, `stage gate` (one per action) | console view (`server/view.ts`) | `ops.plan.id` / `.digest` / `.actions`, `ops.action.id` / `.level`, `ops.autonomy`, `ops.kill_switch`, `ops.gate.outcome` / `.mode` / `.blocked_by` / `.held_by` / `.guards` (guard:outcome) / `.summary` |
| `stage agent` | agent run (`server/incidents/agent.ts`) | `ops.agent.run_id`, `gen_ai.system`, `ops.autonomy`, `ops.agent.status` / `.steps` / `.injection_flags`, `ops.telemetry.*` |
| `tool <name>` (query_metrics, query_logs, get_trace, list_changes, propose_attribution, propose_plan, open_revert_pr) | one per agent tool call, from the loop's `onStep` | `ops.tool`, `ops.agent.step` / `.stage` / `.input_digest`, `ops.guardrail.verdicts` (guard:verdict), `ops.guardrail.flags` / `.rejects`, `ops.outcome`; a `guardrail` event per verdict |
| `llm attribute`, `llm plan` | one per reasoning call, from `onStep` | `gen_ai.system` (adapter), `ops.llm.task`, `gen_ai.usage.input_tokens` / `.output_tokens` / `.total_tokens`, guardrail verdicts |
| `agent control`, `agent reflect` | kill switch, budget and guardrail-retry steps | guardrail verdicts |

The same calls feed `ops_stage_*`, `ops_tool_*` and `ops_llm_*` in Prometheus. Find them in Tempo:

```bash
curl -s -G localhost:3200/api/search --data-urlencode 'q={ resource.service.name = "cha-bagan-api" && (span.ops.stage != nil || span.ops.tool != nil || span.gen_ai.system != nil) }' --data-urlencode limit=10
```

Dashboard panels for these:

- **Pipeline stage duration (mean, p95)**. The mean comes from `_sum`/`_count`. The p95 uses the sub-second buckets set in `index.ts`, which take effect once the API process restarts.
- **Tool and LLM calls by outcome**.
- **LLM calls (1h)**.
- **Platform pipeline traces (Tempo)**: a TraceQL table of every trace that holds a stage, tool or LLM span.

## Two API instances behind nginx (R17)

nginx (`nginx/nginx.conf`) balances round-robin across `host.docker.internal:3001` and `:3002`:

- **Passive health:** `max_fails=2 fail_timeout=10s`
- **Failover:** `proxy_next_upstream error timeout http_502 http_503 http_504` with 2 tries
- **Response header:** `X-Upstream-Instance` shows which instance answered
- **Forwarded header:** `X-Request-Id`

```bash
env -u NODE_ENV pnpm --filter web build        # once; NOT while `next dev` is using apps/web/.next
node scripts/serve-cluster.mjs                  # api-3001, api-3002 (next start) + the worker
node scripts/serve-cluster.mjs status           # direct and through-the-balancer probes
node scripts/serve-cluster.mjs kill 3001        # kill-one drill (from another terminal)
node scripts/serve-cluster.mjs start 3001       # bring it back
node scripts/serve-cluster.mjs --stub           # stand-in servers: test nginx without a build
```

**Kill-one drill (verified with `--stub`, 2026-12-04):** after `kill 3001`, the first two requests failed over within the same request (`X-Upstream-Instance: …:3001, …:3002`, still 200). nginx then marked 3001 down and sent everything to 3002, with every response 200.

**Real kill-one drill (automated, opt-in, 2026-12-05):** with both `next start` instances up behind nginx, `tests/chaos/chaos.test.ts` (block "chaos R17") kills one instance while it is provably inside a Git-revert execution. It checks that nginx keeps every GET 2xx through the survivor, that the retry with the same key gets `409 IN_PROGRESS` until the dead executor's lease runs out, and that it is then applied exactly once (lease recovery). It then restarts the instance with `serve-cluster.mjs start`. Next 16 builds dev into `.next/dev`, so the production build no longer clashes with a running `next dev`. Evidence and results are in `reports/test-evidence/load-balancer/SUMMARY.md`.

```bash
CHAOS_LB=1 CHAOS_LB_EVIDENCE_DIR=reports/test-evidence/load-balancer env -u NODE_ENV pnpm exec vitest run tests/chaos/chaos.test.ts -t R17
```

## Query the backends directly (evidence links)

```bash
curl -s -G localhost:9090/api/v1/query --data-urlencode 'query=sum(max_over_time(edge_requests_total{ops_run="A"}[10m]))' --data-urlencode 'time=2026-12-02T20:06:00Z'
curl -s -G localhost:9090/api/v1/query_exemplars --data-urlencode 'query=edge_requests_total{ops_run="A",outcome="error"}' --data-urlencode 'start=2026-12-02T19:59:00Z' --data-urlencode 'end=2026-12-02T20:06:00Z'
curl -s -G localhost:3110/loki/api/v1/query_range --data-urlencode 'query={ops_run="A"}' --data-urlencode 'start=2026-12-02T19:55:00Z' --data-urlencode 'end=2026-12-02T20:10:00Z'
curl -s -G localhost:3200/api/search --data-urlencode 'q={ resource.ops.run = "A" && span.http.response.status_code = 503 }' --data-urlencode 'start=1796241300' --data-urlencode 'end=1796242200'
```

Grafana: <http://localhost:3300/d/cha-bagan-ops>
