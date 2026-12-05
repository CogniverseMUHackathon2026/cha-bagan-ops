# demo-mesh internal protocol

How the pieces of `demo-mesh/` talk to each other. Plain Node 24, ES modules (`.mjs`), no dependencies.

```
loadgen ──HTTP──▶ gateway-edge :7100 ──▶ payments-api :7101 ──▶ ledger-service :7102
                                                         ├──▶ kyc-service :7103
                                                         └──▶ fx-rates-service :7104
   every service = runtime/service-host.mjs <service-id>  (forked child process, one "pod")
   supervisor (runtime/supervisor.mjs) = control plane + collector + load generator + publisher
```

## Files

| Path | Owner | What |
|---|---|---|
| `runtime/topology.mjs` | shared | ports, upstreams, VirtualService names, cluster names |
| `runtime/service-host.mjs` | data plane | HTTP server for one service; loads `services/<id>.mjs`; inbound telemetry |
| `runtime/sidecar.mjs` | data plane | outbound calls with Envoy-like policy (pool, pending queue, timeout, retries, outlier detection, flags) |
| `services/*.mjs` | **students edit** | application code |
| `mesh/<plural>/<name>.json` | **students edit** | Kubernetes-like objects: DestinationRule, VirtualService, EnvoyFilter, ConfigMap |
| `start.mjs`, `runtime/supervisor.mjs`, `runtime/changes.mjs`, `runtime/collector.mjs`, `runtime/loadgen.mjs`, `runtime/publisher.mjs` | control plane | spawn/restart pods, detect changes, collect telemetry, drive traffic, publish snapshots |
| `runtime/gitops-controller.mjs`, `gitops-init.mjs` | control plane (GitOps mode) | sync a Git repo to the live directory, self-heal, report status (see "GitOps mode") |

## Mesh objects (`mesh/<plural>/<name>.json`)

```json
{ "apiVersion": "networking.istio.io/v1", "kind": "DestinationRule",
  "metadata": { "name": "ledger-service", "namespace": "payments" },
  "spec": { ... } }
```
ConfigMaps carry `data` (string values) instead of `spec`. The directory is the resource plural (`destinationrules`, `virtualservices`, `envoyfilters`, `configmaps`).

The supervisor reads every file into one **mesh state** and pushes it to every pod:

```js
{ DestinationRule: { "ledger-service": spec, ... },
  VirtualService:  { "payments-to-ledger": spec, ... },
  EnvoyFilter:     { "edge-local-ratelimit": spec },
  ConfigMap:       { "ledger-service-config": data, ... } }
```

Policy fields the sidecar reads (all optional; defaults in brackets):

- DestinationRule `<upstream>`: `trafficPolicy.connectionPool.tcp.maxConnections` [1024], `trafficPolicy.connectionPool.http.http1MaxPendingRequests` [1024], `trafficPolicy.outlierDetection.consecutive5xxErrors` [off], `.baseEjectionTime` ["30s"], `.maxEjectionPercent` [100].
- VirtualService (name from `VIRTUAL_SERVICES`): `http[0].timeout` ["15s"], `http[0].retries.attempts` [0], `http[0].retries.perTryTimeout`, `http[0].retries.retryOn` ["5xx,connect-failure"].
- EnvoyFilter `edge-local-ratelimit` (gateway inbound only): `local_rate_limit.token_bucket.max_tokens`, `.tokens_per_fill`, `.fill_interval` ["1s"].
- ConfigMap `<service>-config`: `data` handed to the service as `ctx.config`.

Field paths for change detection: everything under `spec` without the `spec.` prefix (e.g. `trafficPolicy.connectionPool.tcp.maxConnections`, `http[0].timeout`, `local_rate_limit.token_bucket.max_tokens`); ConfigMap fields as `data.<KEY>`; metadata as `metadata.labels.<k>` / `metadata.annotations.<k>`.

## IPC: supervisor → pod (`child.send`)

The pod is forked as `node runtime/service-host.mjs <service-id>` with env `POD_NAME`, `CODE_VERSION` (content hash of `services/<id>.mjs`). The supervisor sends, right after fork and again on every change:

| Message | Meaning |
|---|---|
| `{ type: "mesh", mesh }` | full mesh state (above) |
| `{ type: "endpoints", endpoints: { [service]: { port, pod, ready } } }` | where every service lives (EDS) |
| `{ type: "reload", version, pod }` | `services/<id>.mjs` changed: re-import it with `?v=<version>` (no downtime); new pod name |

## IPC: pod → supervisor (`process.send`)

| Message | When |
|---|---|
| `{ type: "ready", pod, version }` | module loaded and server listening (also after a successful reload) |
| `{ type: "crash", error }` | the module failed to load (syntax error, missing `handle` export, top-level throw): sent, then `process.exit(1)` — the supervisor treats it as CrashLoopBackOff |
| `{ type: "tel", requests, spans, logs, metrics }` | telemetry batch, flushed every 500 ms |

Telemetry records (timestamps are epoch ms):

```js
EdgeRow   { tsMs, route, service, outcome: "success"|"error", attempt, isCanary, meshRejected, latencyMs, statusCode, responseFlags, requestId, merchantId, pod }
Span      { tsMs, durationMs, traceId /*32 hex*/, spanId /*16 hex*/, parentSpanId /*or null*/, service, kind: "SERVER"|"CLIENT", statusCode, attributes }
Log       { tsMs, service, level: "info"|"warning"|"error", message, traceId /*or null*/ }
Metric    { tsMs, name, labels, value, agg: "sum"|"max" }
```

Only the gateway emits `EdgeRow`s (one per attempt it served; `outcome` is `error` for status >= 500 or 429; `service` is the service that produced the response — `payments-api` normally, `gateway-edge` when the gateway's own code failed; `meshRejected` is true for 429 RL; `pod` is the payments-api pod). The load generator adds an `EdgeRow` with `service: "gateway-edge"`, 503, `UF` when the gateway itself is unreachable.

Metrics the data plane emits:

| Name | Labels | agg | Who |
|---|---|---|---|
| `upstream_rq_total` | `reporter` (caller), `cluster` | sum | sidecar, per call |
| `upstream_rq_pending_overflow` | `reporter`, `cluster` | sum | sidecar (also `0` per call, so the series exists) |
| `upstream_cx_overflow` | `reporter`, `cluster` | sum | sidecar, a call had to queue because the pool was full |
| `upstream_cx_active` | `reporter`, `cluster`, `stat: "max"` | max | sidecar, concurrent calls in flight |
| `upstream_rq_timeout`, `upstream_rq_retry` | `reporter`, `cluster` | sum | sidecar |
| `outlier_detection_ejections_active` | `reporter`, `cluster` | max | sidecar (0 or 1 per call) |
| `istio_requests_total` | `reporter: "source"`, `source_workload`, `destination_workload`, `response_code`, `response_flags` | sum | sidecar |
| `istio_requests_total` | `reporter: "destination"`, same, `response_flags: "-"` | sum | callee host (caller from `x-ops-caller`) |
| `http_requests_total`, `http_requests_errors_total` | `reporter` = `service` = the service, `status` (errors only, 5xx) | sum | every host except the gateway, inbound |
| `envoy_http_local_rate_limited` | `reporter: "gateway-edge"`, `filter: "edge-local-ratelimit"` | sum | gateway host |
| anything via `ctx.metrics.gauge/count` | `{ service, ...labels }` (no `reporter`) | max / sum | service code |

The collector derives `http_requests_total` / `http_requests_errors_total` (reporter `gateway-edge`) from the edge rows, and `kube_*` metrics from pod state.

## HTTP headers between pods

Request: `x-request-id`, `x-attempt`, `x-merchant-id`, `traceparent` (`00-<trace>-<parent span>-01`), `x-ops-caller` (calling service).
Response: `x-envoy-response-flags` (flags to relay toward the edge, `-` if none), `x-served-by`, `x-served-by-pod`.

## Service module API (`services/<id>.mjs`)

```js
export async function handle(req, ctx) { return { status: 200, body: {...} } }
// req: { method, path, route /* pathname */, query, body, headers, requestId }
// ctx.service, ctx.pod, ctx.config          ConfigMap data (strings)
// ctx.call(service, method, path, body)     → { ok, status, body, flags, servedBy, pod, latencyMs }   (never throws)
// ctx.forward(service)                      → same method/path/body, returns a response that relays status + flags
// ctx.fail(result, message)                 → logs message (error), returns { status: 5xx, body, flags: result.flags }
// ctx.log.info/warn/error(message)          → a log line on this request's trace
// ctx.metrics.gauge(name, labels, value), ctx.metrics.count(name, labels, n)
// ctx.sleep(ms)
```
An exception thrown by `handle` becomes a 500 with an error log `Unhandled exception in <service>: <message>`.

## Real remediation: platform → demo-mesh (pull, like a GitOps agent)

The platform never writes demo-mesh's files. When an approved fix (roll back / revert / patch) is executed on an
incident of a live feed, the platform records a **remediation order**. The mesh's remediator pulls pending orders,
applies the revert to the real file, and reports the result. Both calls accept `Authorization: Bearer <LIVE_INGEST_TOKEN>`
(required when the platform sets that variable; without it the platform accepts these routes only from loopback callers).

`GET /api/live/remediations?feed=LIVE&status=pending` →

```json
{ "feed": "LIVE", "count": 1, "remediations": [ {
    "id": "LRM-000001", "feed": "LIVE", "status": "pending",
    "incidentId": "INC-435", "actionId": "ACT-1-1", "channel": "git_pr", "level": "roll_back",
    "revisionId": "CFG-L0001",
    "objectKind": "Deployment", "objectName": "payments-api",
    "field": "spec.template.spec.containers[payments-api].image",
    "fromValue": "registry.local/payments-api:b1ae679", "toValue": "registry.local/payments-api:7b43ee3",
    "approvedBy": "owner-demo", "actor": "owner-demo", "createdAt": "2026-12-05T...Z" } ] }
```

`fromValue` is the bad value that must be live now; `toValue` is what to restore. `revisionId` is the demo-mesh revision
id (`CFG-L…`) of the cause when the platform knows it (null otherwise: match by object + field + fromValue).
A forward-fix may carry several fields comma-joined in `field` / `fromValue` / `toValue` (same order).

`POST /api/live/remediations/{id}` with `{ "status": "applied" | "failed", "detail": "...", "revertRevisionId": "CFG-L0042" | null }` →
`200 { remediation }`. Only a `pending` order changes; repeating the same report is a no-op `200`; a different report for
a finished order is `409`.

The mesh applies an order exactly once:
- mesh field: set the JSON leaf back to `toValue` (number/boolean kept as such; `(absent)` deletes the leaf), write atomically;
- Deployment image: restore the exact previous file content (kept by content hash under `.state/blobs/`);
- if the live value is no longer `fromValue` (someone changed it since), report `failed` ("the world changed") and touch nothing.
- the file is chosen by the remediator, never by the order: `Deployment` → `services/<name>.mjs`, a mesh kind → `mesh/<plural>/<name>.json`. An unknown kind, a name that is not a DNS label (`^[a-z0-9][a-z0-9-]{0,62}$`), a field naming `__proto__`/`constructor`/`prototype`, or a path that would leave that folder is reported `failed` ("refused: …; nothing was touched"). The platform refuses to create or serve such an order too.

The resulting change is recorded as the platform's own revision: source `k8s_audit`, author
`system:serviceaccount:payments:cha-bagan-ops` (service_account), message `revert <revisionId> for <incidentId> (<actionId>, approved by <approvedBy>)`.

Verification of a live incident measures recovery from the feed's snapshots published after the execution
(`observation: "measured"`), and `causeRemoved` comes from the order's `applied` status.

## GitOps mode (`start.mjs --gitops`, `runtime/gitops-controller.mjs`)

Opt-in; without `--gitops` everything above is unchanged. Git is the source of truth and a controller syncs it to
the "cluster":

| Piece | Where |
|---|---|
| the remote (source of truth) | `--gitops <path|url>`; default `demo-mesh/.gitops/mesh.git` (`pnpm mesh:gitops-init`), objects at the repo root: `<plural>/<name>.json` |
| a work clone for humans | `demo-mesh/.gitops/work` (edit, commit, push) |
| the controller's mirror | `.state/gitops/mirror.git` (`git clone --mirror`, `git fetch --prune` every interval) |
| the live "cluster" | `.state/cluster/mesh/<plural>/<name>.json`: the change watcher's `meshDir`; the pods get what is here |
| cluster history | `.state/gitops/changes.json` (revision ids `CFG-G…`, apart from the working-tree mode's `CFG-L…`) |
| controller state | `.state/gitops/controller.json` (last synced revision, report sequence) |

Managed paths: `destinationrules`, `virtualservices`, `envoyfilters`, `configmaps` (repo-relative). `services/*.mjs`
stays in working-tree mode (a Deployment is not GitOps-owned).

**Reconcile.** Every second the controller ticks; Git is fetched every `--gitops-interval` seconds (argocd 30, flux 600).
- New revision on the branch: each first-parent commit in `<last synced>..<head>` touching a managed path gives one
  config revision per changed field: `source: "gitops"`, `repository` = `--gitops-repo-id`, `path` repo-relative,
  `commit_sha` the full 40-hex SHA, `author` (email, or the `…[bot]` name) with `author_kind` `bot` for a `[bot]` or the
  platform's `cha-bagan-ops[bot] <ops@cha-bagan.local>` else `human`; for a merge commit the change is the branch's last
  commit touching the file and `merged_by` the merge commit's author; `committed_at`, `merged_at` and `synced_at` are
  kept apart (errata 10); `is_emergency` from `^EMERGENCY-`. The files are then written atomically (deleted ones pruned).
- Drift (a live file differs from Git, compared field by field; formatting alone is not drift):
  - argocd + `--self-heal`: re-applied after a backoff of 5, 10, 20, 40 … s (capped at 180 s; it decays after 10 min
    without a self-heal). The out-of-band edit is first recorded (`k8s_audit`), then the re-apply is recorded as
    `gitops` by `demo-mesh-sync` (`bot`), message `self-heal: re-applied <sha7> over out-of-band change <CFG-G…>`, and
    reported in `self_heal_reverts` (with the overwritten revision id and its author: the platform's service account
    when the platform wrote it live, alert 3).
  - argocd without self-heal: left alone, reported in `drift`.
  - flux: every interval re-applies Git whatever the self-heal flag (`trigger: "interval"`, message `reconcile: …`, not a
    self-heal revert): a live patch silently regresses (errata 11).
- Sync window closed (`--sync-window-closed-for <s>`, or `setWindow`): no apply, no self-heal; it opens at `opens_at`.
- Paused (`--gitops-paused`): nothing fetched or applied, `health: "degraded"`, `context.gitops.auto_sync: false`.

**Status wire format.** After every sync / self-heal / re-apply (with `report`), and as a heartbeat (without it) at
least every `min(interval, 30 s)`: `POST /api/gitops/controllers/status`, `Authorization: Bearer <LIVE_INGEST_TOKEN>`
when set. Reports are queued (oldest first, at most 200) and retried; a 404 (platform without the route) backs off
30 s → 5 min and is logged once.

```json
{ "controller": "demo-mesh-sync", "repository": "local/demo-mesh-mesh", "branch": "main",
  "kind": "argocd", "self_heal": true, "reconcile_interval_seconds": 30,
  "sync_window": { "open": true, "reason": null, "opens_at": null },
  "health": "healthy", "revision": "<40-hex last synced>", "synced_at": "ISO",
  "drift": [ { "object": "DestinationRule/ledger-service", "field": "trafficPolicy.connectionPool.tcp.maxConnections", "live_value": "1", "git_value": "200" } ],
  "report": { "report_id": "demo-mesh-sync:<revision>:<seq>", "trigger": "new_revision" | "self_heal" | "interval",
              "changed": [ { "object": "DestinationRule/ledger-service", "path": "destinationrules/ledger-service.json",
                             "field": "trafficPolicy.connectionPool.tcp.maxConnections", "from": "20", "to": "200", "commit": "<40-hex>" } ],
              "objects": [ { "object": "DestinationRule/ledger-service", "path": "destinationrules/ledger-service.json", "fields": { "…": "200" } } ],
              "self_heal_reverts": [ { "object": "…", "field": "…", "live_value": "1", "git_value": "200", "reverted_revision_id": "CFG-G0003", "author": "…" } ] } }
```

`health`: `error` when the fetch fails or the branch is missing, `degraded` while paused, else `healthy`. `revision` is
the last *applied* revision (a revision waiting behind a closed window is not reported as synced).

**Snapshot context.** `context.gitops` comes from `controller.state()` (`collector.mjs gitopsContextOf`): `controller`,
`repository`, `kind`, `self_heal`, `auto_sync`, `reconcile_interval_seconds`, `last_reconcile_at`, `managed_paths`,
`sync_window` (null while open, else `"closed: <reason>"`), `sync_window_opens_at`, `branch`, `revision`, `synced_at`,
`health`. `change_sources` adds `{ source: "gitops", controller, repository, reachable }`.

**Remediation orders.** The remediator resolves files inside the live directory. A GitOps-owned mesh object is never
written live: with self-heal (argocd) the order is refused (`managed by demo-mesh-sync with self-heal …; change Git
instead (a pull request)`); otherwise refused too (`… its fix goes through a pull request, not a live write`) unless
`--gitops-allow-live-patch` (the silent-regression demo with `--gitops-style flux`). Deployment roll-backs are applied
as before. The platform's GitOps route opens a pull request on the mesh repo instead; merging it is what the
controller syncs.
