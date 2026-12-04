# demo-mesh: a real system to break

The scenarios A–R are recorded data. **demo-mesh** is a small payments system that really runs on your laptop. You change its code or its mesh config, it really breaks, and the platform sees it live: real requests, metrics, logs, traces, and the real change (your edit or your Git commit).

```
load generator ──▶ gateway-edge :7100 ──▶ payments-api :7101 ──▶ ledger-service   :7102
   (~20 req/s)                                         ├──▶ kyc-service      :7103
                                                       └──▶ fx-rates-service :7104
```

Each service is its own Node process (one "pod"). Calls between services go through a small sidecar that enforces the mesh config the way Envoy/Istio would: connection pools, pending queues, timeouts, retries, outlier detection and the edge rate limiter. When a limit binds, it sets the same response flags Envoy sets (`UO`, `UH`, `UT`, `UF`, `RL`). The service ids are the platform's own (`config/platform.json`), so owners, dependencies and the edge path all apply.

## Run it

You need three terminals. Postgres must be up (`pnpm db:up`).

```bash
pnpm dev      # terminal 1: the platform on http://localhost:3000
pnpm worker   # terminal 2: optional (outbox, approvals sweep)
pnpm mesh     # terminal 3: the demo mesh
```

Open **http://localhost:3000/?s=LIVE**. The page refreshes itself. Every 30 seconds the mesh sends the platform a snapshot of the last 5 minutes. The first one arrives about 30 seconds after start. Each snapshot becomes a normal run, so every page works on it: Overview, Incidents (`/incidents/LIVE`), SLO, Changes, Topology, Agent.

Options:

```bash
node demo-mesh/start.mjs --rps 20 --every 30 --window 300 --platform http://localhost:3000
node demo-mesh/start.mjs --no-publish     # run the mesh only, publish nothing
node demo-mesh/start.mjs --no-remediate   # do not apply the platform's approved reverts to your files
```

`PLATFORM_URL` and `LIVE_INGEST_TOKEN` work too. If the platform sets `LIVE_INGEST_TOKEN`, the mesh must use the same one.

## What you can break

Save the file and the change takes effect within a second. You do not need to restart anything.

| You change | Where | What happens | What the platform should say |
|---|---|---|---|
| Lower the ledger connection pool: `maxConnections` to `1`, `http1MaxPendingRequests` to `0` | `mesh/destinationrules/ledger-service.json` | payments-api's sidecar refuses calls to ledger: fast `503 UO` | pool overflow; cause `DestinationRule/ledger-service trafficPolicy.connectionPool…` (scenario A, live) |
| Make the edge rate limiter tiny: `max_tokens` to `5`, `tokens_per_fill` to `5` | `mesh/envoyfilters/edge-local-ratelimit.json` | `429 RL` at the gateway | rate limited, excluded from the SLO; cause `EnvoyFilter/edge-local-ratelimit` (scenario C) |
| Shrink the ledger DB pool: `DB_POOL_SIZE` to `"1"` | `mesh/configmaps/ledger-service-config.json` | ledger answers its own 503 "Connection is not available" | genuine upstream error; cause `ConfigMap/ledger-service-config data.DB_POOL_SIZE` (scenarios K/L) |
| Lower the timeout: `http[0].timeout` to `"50ms"` | `mesh/virtualservices/payments-to-ledger.json` | `504 UT` | deadline exceeded; cause the VirtualService timeout |
| Throw an error in payments-api, e.g. `throw new Error("boom")` in the charge route | `services/payments-api.mjs` | `500` from payments-api's own handler | application error; cause `Deployment/payments-api …image` (your code change) |
| Throw an error or return 500 in ledger-service | `services/ledger-service.mjs` | ledger fails; payments relays it | genuine upstream error in ledger-service: needs its owner (the platform will not blame the mesh) |
| Add a syntax error to any service | `services/*.mjs` | the pod crashes at start and restarts with back-off (CrashLoopBackOff) | connect failure `UF`; the crashed pod named as the cause |
| Turn on aggressive outlier detection: `consecutive5xxErrors` to `1` (it is `0` = off by default), then cause a few ledger errors | `mesh/destinationrules/ledger-service.json` | the only ledger host is ejected: every call `503 UH` for `baseEjectionTime` | host ejection; cause `DestinationRule/ledger-service trafficPolicy.outlierDetection…` (scenario H) |
| Add `await ctx.sleep(4000)` in ledger-service | `services/ledger-service.mjs` | calls exceed the 3 s timeout: `504 UT` | deadline exceeded |

Undo the change and the next snapshots show recovery. Once demo-mesh is committed, `git checkout -- demo-mesh/` undoes every edit at once. Before that, undo the edit by hand.

## Uncommitted edit vs Git commit

The mesh records every change it applies, the way a change source would:

- **Saved but not committed:** the change is reported as a Kubernetes audit event (`source: k8s_audit`, `kubectl apply …`, author = your `git config user.email`). This is the "change outside Git" case, as in scenario K.
- **Committed:** commit with `git commit`. Within a few seconds the same change is reported as a Git commit (`source: git`, with your commit's SHA, author, time and message).
- **Emergency:** a commit message starting with `EMERGENCY-` marks it as an emergency change. The safety gate then refuses to auto-revert it.

The safety rules are real here as well. A change a human made a few minutes ago is not auto-reverted (human-recency guard). In the console you approve the fix as the right role.

## How a live incident behaves

- A snapshot with failures opens an incident (`/incidents/LIVE`) right away.
- While that incident is open, later failing snapshots **caused by the same change** join it instead of opening new ones. A new change opens its own incident, even on the same file (you broke something else, or broke it again after a fix). Once a human closes it, or after an hour without activity, the next failure opens a new one.
- Each snapshot covers the last 5 minutes, so an old failure stays visible for up to 5 minutes after you fix it. Use `--window 120` for faster turnaround.

## The fix really reverts your file

An approved fix on a live incident changes the real file:

1. On `/incidents/LIVE`, approve the proposed revert or roll-back **as the right role** (for example the service owner).
2. Press **Execute**. The platform records a remediation order. It never writes your files itself.
3. Within about 3 seconds the mesh picks up the order and restores the file:
   - a mesh field (`mesh/**.json`) gets its old value back, with the JSON type kept;
   - a code change (`services/*.mjs`) gets the exact earlier file content back. The mesh keeps every content it has applied under `.state/blobs/`.

   The terminal prints a cyan line, for example `platform remediation LRM-000001: reverted CFG-L0001 (Deployment/payments-api image b1ae679 → 7b43ee3) for INC-435, approved by owner-demo`.
4. The revert is recorded as the platform's own change: source `k8s_audit`, author `system:serviceaccount:payments:cha-bagan-ops`. It is reported back to the platform with its revision id.
5. The next snapshots show the recovery. **Verify** on the incident measures it from those snapshots.
6. **Close** the incident.

Some things to know:

- The revert is a change to the file in your working tree, **not a Git commit**. `git status` shows it. Commit it yourself if you want it in history.
- If you change the same value again after the plan was made, the order fails with "the world changed since the plan" and nothing is touched.
- Each order is applied once, even if the platform lists it again.
- `--no-remediate` turns this off. You then undo changes yourself.

## Privacy note

Commit authors (your Git email) are stored in the platform's local Postgres. If you run the AI agent with a Gemini or DeepSeek key, the evidence it reads, change authors included, is sent to that model.

## Files

- `services/*.mjs`: the application code. Edit these.
- `mesh/**.json`: DestinationRules, VirtualServices, the EnvoyFilter and ConfigMaps. Edit these.
- `runtime/`: the plumbing (service host, sidecar, supervisor, change detection, collector, load generator, publisher). `runtime/PROTOCOL.md` explains how the pieces fit together.
