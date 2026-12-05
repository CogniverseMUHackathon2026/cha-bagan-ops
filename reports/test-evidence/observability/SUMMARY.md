# Observability: R7, R9, R13 (real stack)

Written by the lead from the observability agent's report. The raw evidence is in this folder.

| Req | Status | Evidence |
|---|---|---|
| R9 | PASS | `r9-live-stack-vitest.txt` (13/13), `r9-fresh-replay-and-check-live.txt` (26/26) |
| R7 | PASS (after fix) | `r7-collector-outage-AFTER-fix.txt`, `.timeline.json`, `r7-post-recovery-read-BEFORE-fix.json` / `-AFTER-fix.json` |
| R13 | PARTIAL | `r13-check-alerts-slo-page-burn.txt`, `r13-promtool-*.txt`, `r13-alerts-history-24h.txt`, `r13-worker-heartbeat-series.txt` |

## R9: evidence by query, joins and failover (PASS)

The test `tests/observability/live-stack.test.ts` replays scenario A over OTLP into the real Collector. It then reads the data back through the real Prometheus, Loki and Tempo adapters.

- **Queries match the fixture:** PromQL 8 of 8 series, LogQL 3 of 3, TraceQL 3 of 3.
- **Joins resolve:** the trace_id, x-request-id and exemplar joins all resolve.
- **Gaps are reported as gaps:** failures come back as gaps, never as zero.
- **Query budget is enforced.**
- **Failover:**
  - Prometheus down: metrics are served from the backup path, labelled degraded.
  - Both paths down: the read stops in read-only mode.
  - The circuit breaker recovers after a 15 s cooldown.
- **Mocked part:** the backup path is an in-memory stand-in, labelled in `tests/observability/stack.ts`.

## R7: 90 s Collector outage (PASS after fix)

The test `tests/chaos/collector-outage.test.ts` replaces the earlier `it.todo`. It stops the real otel-collector container for 90 s.

During the outage:
- The Collector is reported as DEGRADED, a gap and not zero.
- The backup path serves the data, labelled as such.
- The alert TelemetryCollectorDown fires.
- Batches are spooled.

After recovery:
- The spool drains exactly once.
- The counts are exact: 30000 of 30000 requests and 4260 errors, with no double counting.
- The alert clears.

**Defect fixed in `apps/web/src/server/telemetry/read.ts`:** the reader only checked whether the Collector was down at that moment. After the Collector came back, a run whose window included the outage was read as fully live, although only 7,000 of 30,000 requests had arrived. The reader now consults `pipeline.outages(window)` and records a `collector_outage` gap. Three mocked regression tests were added to `tests/telemetry/read.test.ts`; one of them failed before the fix.

## R13: alerts fire and clear (PARTIAL)

- **SLOPageBurn on the real stack:** it went pending at 23:51:55, fired at 23:52:57 (burn about 142×), and cleared at 23:59:08.
- **promtool rule tests** (`infra/prometheus/tests/platform.test.yml`): every alert fires and clears on synthetic data.
- **Real history from today:**
  - WorkerStalledOrQueueAged fired at 22:31 and cleared at 23:33.
  - SelfHealReverted fired at 23:34 and cleared at 23:47.
- **Not driven fresh:** worker-stall and self-heal. Driving them would mean stopping the shared worker or creating self-heal incidents in the shared database.
- **No Alertmanager is deployed:** "firing" means what Prometheus `/api/v1/alerts` shows.

## Not changed

Self-telemetry health is not exposed on `/api/readyz` (`telemetryHealth()` in `apps/web/src/server/telemetry/health.ts`).

## Re-run

```
OBS_LIVE=1     pnpm exec vitest run tests/observability/live-stack.test.ts
CHAOS_DOCKER=1 pnpm exec vitest run tests/chaos/collector-outage.test.ts
OBS_DOCKER=1   pnpm exec vitest run tests/observability/alert-rules.test.ts
pnpm exec tsx scripts/telemetry/check-alerts.ts --speed 2
pnpm exec vitest run tests/telemetry/read.test.ts
```
