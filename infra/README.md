# Local infrastructure (R7 + R17)

Everything here is a free, local stand-in. One compose file runs it all:

```bash
docker compose -f infra/docker-compose.observability.yml up -d     # start
docker compose -f infra/docker-compose.observability.yml ps        # status
docker compose -f infra/docker-compose.observability.yml down      # stop (keeps data volumes)
docker compose -f infra/docker-compose.observability.yml down -v   # stop and wipe telemetry data
```

The app's own Postgres stays in the root `docker-compose.yml` (`pnpm db:up`).

## What runs, and where

| Piece | Image | Host port | Role |
|---|---|---|---|
| nginx | `nginx:1.27.3-alpine` | **8088** | R17 load balancer in front of two API instances on host ports 3001 and 3002 |
| OpenTelemetry Collector | `otel/opentelemetry-collector-contrib:0.116.1` | **4317** (OTLP gRPC), **4318** (OTLP HTTP), 8889 (Prometheus exporter), 13133 (health) | R7: one entry point for traces, metrics, logs |
| Prometheus | `prom/prometheus:v3.1.0` | **9090** | Metrics backend (scrapes the collector on 8889) |
| Loki | `grafana/loki:3.3.2` | **3110** (container 3100; host 3100 is taken on this PC) | Logs backend (receives OTLP at `/otlp`) |
| Tempo | `grafana/tempo:2.6.1` | **3200** | Traces backend (receives OTLP gRPC from the collector) |
| Grafana | `grafana/grafana:11.4.0` | **3300** | Optional viewer, anonymous admin, three datasources provisioned |

Port 8080 is used by something else on this machine, so nothing here uses it.

## Collector pipelines (`otel/collector.yaml`)

- **Receivers:** `otlp` (gRPC + HTTP) and `prometheus`, which scrapes the app's own `/api/metrics` on `host.docker.internal:3001` and `:3002` (R13) plus the collector's own metrics.
- **Processors:**
  - `memory_limiter` (400 MiB, applied first)
  - `resource` (adds `deployment.environment=hackathon-local`, `platform=cha-bagan-ops`)
  - `transform` normalises semantic conventions:
    - `http.status_code` → `http.response.status_code`
    - `net.peer.name` → `server.address`
    - `http.method` → `http.request.method`
  - `tail_sampling` keeps every ERROR-status trace, every trace with an HTTP status of 429–599, every trace slower than 1 s, and 10% of the rest
  - `batch`
- **Exporters:**
  - traces → Tempo (`otlp/tempo`)
  - logs → Loki's native OTLP endpoint (`otlphttp/loki`)
  - metrics → Prometheus exporter on :8889, which Prometheus scrapes

## Two API instances behind nginx (R17)

nginx (`nginx/nginx.conf`) balances round-robin across `host.docker.internal:3001` and `:3002`:

- **Passive health:** `max_fails=2 fail_timeout=10s`. A failing instance leaves rotation for 10 s.
- **Failover:** `proxy_next_upstream error timeout http_502 http_503 http_504` with 2 tries, so a request that hits a dead instance is retried on the other one.
- **Headers:**
  - `X-Upstream-Instance` on every response shows which instance answered
  - `X-Request-Id` is forwarded to the app
- **Health routes:**
  - `GET /lb/health`: the balancer itself
  - `GET /api/readyz`: app readiness through the balancer. The app's readiness should check its dependencies (DB, outbox), not just that the process is alive.

Start the two instances on the host after a production build:

```bash
cd apps/web
env -u NODE_ENV pnpm build
pnpm exec next start -p 3001     # terminal 1
pnpm exec next start -p 3002     # terminal 2
# then use http://localhost:8088
```

Both instances share Postgres, so idempotency keys and the outbox live in one store and either instance can serve any request.

**Kill-one drill:** stop the 3001 process mid-incident. nginx stops routing to it (the first failed request is retried on 3002, then 3001 is skipped for `fail_timeout`). The UI keeps working through :8088, and a replayed action with the same idempotency key still applies once, because that check is in the shared DB.

## How the app sends telemetry

Standard OpenTelemetry SDK environment variables (Node SDK / `@vercel/otel` read these):

```bash
OTEL_SERVICE_NAME=cha-bagan-api                  # cha-bagan-worker for the worker
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf        # or http/json
OTEL_RESOURCE_ATTRIBUTES=service.instance.id=api-3001
```

Expose app metrics in Prometheus text format at `/api/metrics` so the collector's scrape job picks them up. Alternatively, push them over OTLP.

Query the backends directly (useful for evidence links):

```bash
curl -s localhost:3200/api/traces/<traceId>                                                 # Tempo
curl -s -G localhost:3110/loki/api/v1/query_range --data-urlencode 'query={service_name="cha-bagan-api"}'   # Loki
curl -s -G localhost:9090/api/v1/query --data-urlencode 'query=up'                          # Prometheus
```

## 90-second Collector outage drill (R7)

1. Note the time, then stop only the collector:
   `docker compose -f infra/docker-compose.observability.yml stop otel-collector`
2. During the outage:
   - OTLP exports from the app fail fast. The app must show a labelled **degraded** mode and keep its own state readable.
   - Prometheus records the scrape target `otel-collector:8889` as `up == 0`, so the gap is visible as a no-data period rather than zeros.
3. After 90 s, start it again:
   `docker compose -f infra/docker-compose.observability.yml start otel-collector`
4. **Expected:**
   - The collector reports "Everything is ready" in its logs.
   - Ingestion resumes, and there is a visible gap in Prometheus/Loki/Tempo for the outage window.
   - The platform does **not** double-count. The SLO evaluator treats the gap as missing data (no-data alert), and nothing is back-filled twice: the SDK drops spans it couldn't export rather than re-sending duplicates, and counters are cumulative, so a reset is handled by rate logic.
5. **Evidence to keep:** start/stop timestamps, `up{job="otel-collector-export"}` over the window, collector logs.

## Verified on this machine (2026-12-04)

- **All 6 containers running:** nginx is healthy, the collector logs "Everything is ready", and Loki/Tempo/Prometheus `/ready` return ready.
- **A test OTLP trace** (error status) → found in Tempo by trace id. `http.status_code` arrived renamed to `http.response.status_code` and `net.peer.name` to `server.address`. The resource attributes were added.
- **A test OTLP log** → found in Loki with `{service_name="infra-smoke"}` and the trace id attached.
- **A test OTLP metric** → found in Prometheus as `smoke_requests_total = 42`.
- **nginx with two stub servers:** requests alternate 3001/3002. After killing 3001, every request returns 200 from 3002.
