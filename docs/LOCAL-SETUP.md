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

Optional, in a **second terminal** (sends notifications, times out old approvals):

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

## 8. Check everything works (optional)

```bash
pnpm typecheck     # no errors expected
pnpm check         # 7 scenario checks
pnpm test          # ~900 tests
pnpm check:api     # needs pnpm dev running; writes test incidents to your DB
pnpm check:live    # needs pnpm dev and pnpm mesh; breaks the mesh, approves, checks the real revert
```

## 9. Optional: Grafana dashboards (R7, R13)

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
| Weird build errors | Clear `NODE_ENV` (step 5), then `pnpm dev` again |
| Want a clean database | `pnpm db:down`, then `docker volume rm cha-bagan-ops_pgdata`, then `pnpm db:up` |

## Daily use

```bash
git pull
pnpm install
pnpm dev
```
