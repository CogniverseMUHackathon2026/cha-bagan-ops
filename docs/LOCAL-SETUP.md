# Run CHA-BAGAN OPS AI on your laptop

About 20 minutes the first time. Written for Windows; Mac/Linux use the same commands.

## 1. Install these once

| Tool | Get it | Check it works |
|---|---|---|
| **Git** | https://git-scm.com | `git --version` |
| **Node.js 22 or newer** | https://nodejs.org (LTS) | `node --version` |
| **pnpm 11** | run `corepack enable` (comes with Node) | `pnpm --version` |
| **Docker Desktop** | https://www.docker.com/products/docker-desktop — open it and wait until it says "running" | `docker --version` |

Use **pnpm only**, never `npm` or `npx`.

## 2. Get the code

```bash
git clone https://github.com/CogniverseMUHackathon2026/cha-bagan-ops.git
cd cha-bagan-ops
pnpm install
```

## 3. Create your `.env`

```bash
copy .env.example .env        # Mac/Linux: cp .env.example .env
```

- The database line already works — don't change it.
- AI key: put a Gemini key in `GEMINI_API_KEY` if you have one. **No key is fine:** the app uses its built-in rules engine and labels it "rules · degraded".
- Never commit `.env` and never paste keys in chat.

## 4. Start the database and make the test data

```bash
pnpm db:up               # starts Postgres in Docker (port 5433)
pnpm fixtures            # scenarios A–H
pnpm fixtures:advanced   # scenarios I–R
pnpm fixtures:variants   # R10/R11 variants (needed by pnpm check)
```

## 5. Start the app

**Important (Windows):** if your PC has a global `NODE_ENV` set, clear it first or the app misbehaves:

```powershell
Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue    # PowerShell
```

Then:

```bash
pnpm dev
```

Open **http://localhost:3000**. The first visit to each page is slow (it compiles); after that it's fast.

Optional, in a **second terminal** (sends notifications, times out old approvals; **required** for GitOps mode, section 8):

```bash
pnpm worker
```

## 6. Take the tour

Open these in order — each sidebar item shows its requirement number:

1. **Overview** `/` — is it bad? (R1)
2. **Incidents** → open **A** — cause, plan, AI agent card, Approve (R2–R6)
3. **Changes** — which change did it (R2)
4. **Topology** — who is affected (R3)
5. **Agent** — the AI's step-by-step reasoning (R15, R16)
6. **Reliability** — harder failures M, N, O and the 72-hour SLO (R8, R14)
7. **Audit log** — everything that happened (R6)

Switch scenarios with **Replay** (top right). Read `docs/build-guide.pdf` for the why behind each page, and `docs/demo-script.md` for the 10-minute demo.

## 7. Optional: the live mesh (a real system to break)

`demo-mesh` is a small payments system that really runs on your laptop. You break its code or config and the platform sees it live. See `demo-mesh/README.md` for what to break.

Before you start:

- **Node 24.** The mesh needs Node 24 (`node --version`).
- **Ports 7100–7104 must be free.** The five services listen there.
- `pnpm dev` must be running (step 5).

In a **third terminal**:

```bash
pnpm mesh
```

It prints the services and their ports, then one status line every 30 s. Healthy looks like this, with **`errors 0.00%`**:

```
04:37:39 LIVE 20.0 rps · errors 0.00% (1 min) · p50 98 ms · pods ok · last change: none · RUN-LIVE-… · no incident
```

Open **http://localhost:3000/?s=LIVE** (and `/incidents/LIVE`). The page refreshes itself. Stop the mesh with Ctrl+C.

## 8. Optional: GitOps mode (real pull requests)

Here the mesh config lives in a real Git repository. A controller syncs it to the mesh, and the platform fixes config by opening a pull request, never by writing files. What it does and why: README, "GitOps mode (real PRs)".

You also need **Git** on the PATH of the machine running `pnpm dev` and `pnpm worker`.

1. **Create the local mesh repo** (once):

   ```bash
   pnpm mesh:gitops-init
   ```

   This makes `demo-mesh/.gitops/mesh.git` (the "remote") and `demo-mesh/.gitops/work` (your clone). Both are gitignored. `--reset` starts over.

2. **Start the worker. In this mode it is required**, not optional: it moves each PR through CI, merge and sync every 5 s.

   ```bash
   pnpm worker
   ```

   Check: `curl -s localhost:3000/api/readyz` shows `"gitops":{"ok":true,…}` once a connection exists.

3. **Start the mesh in GitOps mode**, instead of plain `pnpm mesh` (stop that one first):

   ```bash
   pnpm mesh --gitops --self-heal
   ```

   The startup lines include `gitops argocd controller demo-mesh-sync syncs …`. Add `--gitops-interval 10` for faster demos.

4. **Connect the repo.** Open **http://localhost:3000/settings/gitops** → **Connect a repository**:
   - Provider: local. Repository id: `local/demo-mesh-mesh`. Target branch: `main`. Controller: `demo-mesh-sync`.
   - Bare repository path: the full path of `demo-mesh/.gitops/mesh.git` (it must be under `GITOPS_LOCAL_ROOT`).
   - Managed paths: `destinationrules, virtualservices, envoyfilters, configmaps`.
   - Acting as `platform-demo`, with a reason. **Validate**, then **Save connection**.

5. **Break it through Git:**

   ```bash
   cd demo-mesh/.gitops/work
   # edit destinationrules/ledger-service.json: maxConnections 1, http1MaxPendingRequests 0
   git commit -am "lower ledger pool" && git push
   ```

   The controller syncs it within one interval. The incident, PR card, approvals and verification are walked through in `docs/demo-script.md` ("GitOps segment").

6. **Check it end to end** (8–12 minutes; it restores `main` at the end):

   ```bash
   pnpm check:gitops
   ```

### New environment variables

Put them in `.env` and restart `pnpm dev` and `pnpm worker`. None is needed for the local demo.

| Variable | Default | What it does |
|---|---|---|
| `GITOPS_LOCAL_ROOT` | `demo-mesh/.gitops` | Every local bare repo you connect must be under this folder. |
| `GITOPS_LOCAL_CI_SCRIPT` | `demo-mesh/ci/validate-mesh.mjs` | The CI script run on each PR head. Set only here, never through the API. |
| `GITOPS_DRIVER_MS` | `5000` | How often the worker drives GitOps PRs. `0` turns it off (`/api/readyz` then says degraded while a connection is enabled). |
| `GITOPS_GITHUB_ENABLED` | unset (off) | `1` allows GitHub connections. The token goes in a `GITOPS_*` or `GITHUB_*` variable; the form takes only its name. |
| `REMEDIATION_GIT_ADAPTER` | unset (automatic) | `simulated` forces the old simulated PRs. `real` refuses a Git fix with no enabled connection (`409 CONNECTION_INVALID`) instead of simulating it. |
| `STALL_TIMEOUT_MS` | 15 min (or `safety.stallTimeoutMinutes` in the config) | The worker escalates an incident stuck in EXECUTING this long (it never re-runs the action) and sends one stuck in ATTRIBUTING to review. An incident waiting on an active GitOps PR is left alone. |
| `LIVE_INGEST_TOKEN` | unset | Shared secret for the live and controller routes; use the same value for `pnpm mesh`. See README, "Security notes". |

Also read by the code, rarely needed: `GITOPS_REPLAY=1` (route replays through a connection), `OPS_SECRET_KEY` (GitHub App flow).

## 9. Check everything works (optional)

```bash
pnpm typecheck     # no errors expected
pnpm check         # 7 scenario checks
pnpm test          # ~900 tests
pnpm check:api     # needs pnpm dev running; writes test incidents to your DB
pnpm check:live    # needs pnpm dev and pnpm mesh; breaks the mesh, approves, checks the real revert
pnpm check:gitops  # needs pnpm dev, pnpm worker and pnpm mesh --gitops --self-heal (section 8)
```

### Gated test suites

`pnpm test` skips these unless you set the variable. Run each with `<VAR>=1 pnpm exec vitest run <file>`.

| Variable | File | Needs | Proves |
|---|---|---|---|
| `OBS_LIVE` | `tests/observability/live-stack.test.ts` | `pnpm infra:up` | Evidence queries, joins and failover on real Prometheus, Loki and Tempo (R9) |
| `CHAOS_DOCKER` | `tests/chaos/collector-outage.test.ts` | `pnpm infra:up` | A 90 s Collector outage: labelled degraded, no double counting (R7) |
| `OBS_DOCKER` | `tests/observability/alert-rules.test.ts` | Docker | Every alert rule fires and clears (promtool, R13) |
| `CHAOS_LB` | `tests/chaos/chaos.test.ts -t R17` | nginx + two instances (`node scripts/serve-cluster.mjs`) | One API instance killed mid-action: nginx routes around it, the action runs once (R17) |
| `GITOPS_E2E` | `tests/integration/gitops-loop.test.ts` | the section 8 stack | The same loop as `pnpm check:gitops` (R11) |

## 10. Optional: Grafana dashboards (R7, R13)

```bash
pnpm infra:up
```

Grafana: http://localhost:3300 · Prometheus: http://localhost:9090. Needs about 3 GB of free RAM.

## When something goes wrong

| Problem | Fix |
|---|---|
| `docker: command not found` or DB connection refused | Open Docker Desktop and wait until it's running, then `pnpm db:up` |
| Page says "We couldn't load this replay" | Run `pnpm fixtures` and `pnpm fixtures:advanced`, then reload |
| "… is not a function" after pulling new code | Stop `pnpm dev` (Ctrl+C) and start it again |
| Port 3000 already in use | Close the other `pnpm dev` window, or restart your PC |
| `pnpm mesh` says a port 7100–7104 is in use | Another `pnpm mesh` is still running. Close it (Ctrl+C), or restart your PC |
| `/?s=LIVE` shows nothing | Is `pnpm mesh` running? The first snapshot arrives about 30 s after it starts |
| `pnpm mesh --gitops` says "no Git repository" | Run `pnpm mesh:gitops-init` first |
| GitOps: the PR card stays on "Opening a PR" or the incident stays EXECUTING | Is `pnpm worker` running? `curl -s localhost:3000/api/readyz` names the problem under `gitops` |
| GitOps: no PR, the fix is refused or simulated | Connect and enable the repo at `/settings/gitops` (section 8, step 4), and check the file's folder is in Managed paths |
| Weird build errors | Clear `NODE_ENV` (step 5), then `pnpm dev` again |
| Want a clean database | `pnpm db:down`, then `docker volume rm cha-bagan-ops_pgdata`, then `pnpm db:up` |

## Daily use

```bash
git pull
pnpm install
pnpm dev
```
