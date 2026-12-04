# How we built CHA-BAGAN OPS AI — the thought process

A plain-English guide for the team. Read it top to bottom once; after that, use it as a map.

---

## Part 1 — The problem, in one breath

Kolapata Pay is a (made-up) payment company. Its system is about 22 small programs ("services") that talk to each other through a traffic controller (a "service mesh"). Engineers change the controller's settings all the time, through Git.

Sometimes one small change breaks payments. Example (scenario A): someone changed `maxConnections` from **200 to 20**, so 14% of payments started failing.

At 2 AM a tired engineer has to answer six questions fast:

| # | Question | Requirement |
|---|---|---|
| 1 | Is it really bad? Wake someone up? | R1 |
| 2 | Which change caused it? | R2 |
| 3 | Who is affected, how serious? | R3 |
| 4 | What is the safest fix? | R4 |
| 5 | Run the fix once, check it worked | R5 (+ R12) |
| 6 | Keep a record of everything | R6 |

**Our job:** build a tool that answers those six questions automatically, with proof, and never does anything risky without a human. Part II of the problem statement adds harder versions (R7–R17) and harder test outages (I–R).

We are **not** building a payment system. We build the **tool that watches it and helps fix it**.

---

## Part 2 — Where we started

### Step 0: Read everything first (before writing code)

- We extracted the PDF to text (`docs/problem-statement.txt`) so we could search it.
- We listed every requirement (R1–R17) and every scenario (A–R) in `docs/requirements-map.md`. That file became our checklist.
- We noticed Part II says "both parts are required" — so the real job is R1–R17, not just R1–R6.

**Why first?** If you start coding without the full list, you build the wrong thing and redo it later.

### Step 1: Set up the skeleton (one repo, four parts)

```
packages/core      ← the brain (pure logic, no database, no network)
packages/adapters  ← the hands (database, Git, telemetry, AI providers)
apps/web           ← the face (Next.js pages + the API)
apps/worker        ← the background helper (sends notifications, times out approvals)
```

Plus Postgres in Docker, and `fixtures/` with the outage data.

**Why split brain from hands?** The problem statement (Section 19) asks for a "hexagonal" design. In simple words: the brain never talks to the outside world directly; it asks through "ports" (plugs). So we can swap the hands — fake data today, real Prometheus tomorrow, Gemini or a rules engine — without touching the brain. It also makes the brain easy to test.

**Alternative we skipped:** putting the logic inside the API routes. Faster on day one, but impossible to test properly and against the rules.

### Step 2: Make the test data

The problem statement describes the outages but we need actual rows: requests, metrics, logs, traces, commits. We wrote a **generator** (`pnpm fixtures`) that builds each scenario from its description, using a random **seed**.

**Why a generator and not hand-written files?** Proof that we don't cheat. Change the seed → all numbers change → the tool still finds the right answer. Nothing is hard-coded like `if scenario == "A"`.

---

## Part 3 — The journey, step by step (and why each step came next)

The rule we followed: **build in the order the engineer thinks.** You can't find the cause before you know something is wrong; you can't fix before you know the cause.

### Step 3: R1 — "Is it really bad?" (first, because everything depends on it)

- Count good vs bad payments, **honestly**: one payment = one count even if it retried; skip test traffic (canary), internal traffic and deliberately rejected traffic.
- Compare with the promise (99.9%) → **burn rate** (how fast we use up the allowed failures).
- Use the **4-tier burn ladder** from the problem statement: tiers 1–2 wake someone (page), tiers 3–4 open a ticket.

**Why this way?** A simple "error count > X" alarm either screams all the time or misses real outages. Burn rate with two time windows (long + short) is the industry standard (Google SRE) and what the statement asks for.

**Where:** `packages/core/src/slo/` · pages: **Overview**, **SLO policy**.

### Step 4: Database + API (so results are stored and shareable)

- Postgres stores the replayed scenarios and their data.
- The API (`/api/...`) lets the UI and scripts ask questions: health, observations, SLO, play a scenario.

**Why Postgres, not NoSQL?** We need "exactly once" and "all-or-nothing" (fix runs once; audit can't be lost). SQL transactions and locks give that. JSONB still gives flexible fields.

### Step 5: R2 + R3 — cause, damage, severity

- **Attribution (R2):** read the error flags (e.g. `UO` = "connection overflow"), list every recent change, and **match**: timing (change just before failures) + type (a connection-limit change explains overflow). Rule out the others and say why. Attach evidence IDs.
- If the proof is weak → **"declined"** (honest "I don't know"). If the cause is outside our system → **"external"**.
- **Blast radius (R3):** which users, routes, merchants, services are hit.
- **Severity:** SEV-1/2/3 from the burn rate and blast radius.

**Big decision — who finds the cause, code or AI?** We chose **code (a rules engine) finds the cause; the AI gives a second opinion.**
- Code is repeatable, explainable and never invents evidence.
- It works even with no AI key.
- The AI can still disagree, and a human picks.

**Alternative we skipped:** "ask the LLM what broke". It can hallucinate a commit that doesn't exist — dangerous in a safety tool.

**Where:** `packages/core/src/attribution/`, `impact/` · pages: **Changes**, **Topology**, incident page.

### Step 6: R4 — the safe fix plan

- A **ladder** of fixes, gentlest first: revert the bad change → shift traffic → shed load / circuit-break → escalate to a human. Never "restart everything" (the victim service isn't the cause).
- Every action passes a **safety chain** of guards (now 9): recent human change, emergency change, self-healing controller, sync window, already-done check, blast radius, autonomy level, human approval, and silent-regression prediction.
- **Autonomy levels L0–L3** decide how free the AI is. We run at **L2**: every fix needs a human.

**Why guards in code, outside the AI?** If the rules lived in the AI's prompt, a clever input could talk it out of them (scenario Q). Code can't be talked out of anything.

**Where:** `packages/core/src/safety/`, `remediation/` · incident page → **Recommended plan**.

### Step 7: The incident itself — an event diary (R5, R6)

Every incident is stored as a **list of events** ("detected", "cause confirmed by X", "approved by Y", "executed", "verified", "closed"). The current status is computed from that list.

**Why events instead of one status row?**
- The **audit log (R6) comes for free** — it *is* the list.
- Nothing is overwritten, so history can't be changed.
- Two people clicking at once can't corrupt it (version check).

**The lifecycle** (from Section 9 of the statement): Detected → Attributed → Planning → Awaiting approval → Executing → Verifying → Resolved, with side exits to Needs review and Escalated.

**Where:** `packages/core/src/lifecycle/`, `packages/adapters/src/db/incidentStore.ts` · page: **Audit log**.

### Step 8: R5 — run the fix exactly once, through Git

- Each fix has an **idempotency key**. The database remembers it, so a double click runs it once. A crashed run is taken over safely (lease + fencing).
- The fix goes through **Git as a saga**: safety check → open revert PR → CI → Argo CD syncs → verify. Each step can be undone.

**Why Git and not patch the live system?** The live config is owned by Argo CD. If we patch live, Argo puts the old value back (scenario G: "two robots fighting"). Fix the source (Git), and the robot applies it for us.

**Where:** `packages/adapters/src/remediation/` · ADR 0002.

### Step 9: R12 — "did it actually work?"

Two separate questions:
1. **Cause removed?** (is the setting back, did overflow errors stop?)
2. **Symptom resolved?** (are customers OK again, and does it hold for a while?)

Only both = yes → close. Scenario H: revert lands but customers still fail → **escalate**, don't loop. Scenario M: cause gone but retries keep it broken → hold a load-shed step for a human. No data never counts as "recovered".

### Step 10: The AI agent (R15, R16)

- A **bounded agent**: observe → plan → act through tools → reflect, with code-enforced limits (steps, tool calls, tokens, time).
- It can only use **allowlisted tools** (read metrics, logs, traces, changes; propose a cause/plan; draft a PR as a dry run).
- **Guardrails** check every output: evidence must exist, no prompt-injection obedience, no self-approval.
- Providers: **Gemini → DeepSeek → rules engine** (it never stops working).

**Why "agent that proposes" and not "agent that acts"?** The statement demands a human in the loop. The agent saves time; the human owns the decision.

**Where:** `packages/core/src/agent/`, `packages/adapters/src/reasoning/` · pages: **Agent**, incident page → **AI agent card**.

### Step 11: Part II — the harder stuff (R7–R14, R17, scenarios I–R)

| Req | What we did, simply |
|---|---|
| R7 | Telemetry flows through a real OpenTelemetry Collector into Prometheus (metrics), Loki (logs), Tempo (traces) |
| R8 | 72-hour SLO that survives counter resets and data gaps — **Reliability** page |
| R9 | Evidence is found by query; 15 alarms grouped into 1 incident (scenario O) |
| R10 | Rank suspicious changes; tricky mechanism variants |
| R11 | Git saga; if a revert conflicts with a later commit → propose a "forward-fix" instead of forcing it |
| R12 | Separate cause/symptom verification (Step 9) |
| R13 | Our tool monitors itself (its own metrics, traces, alerts in Grafana) |
| R14 | Blameless review after each incident + accuracy score over 15 replays |
| R17 | Two copies of the API behind a load balancer |

### Step 12: The UI

First two designs were rejected as "too basic". We redesigned with a **Stripe-dashboard level of polish but our own tea-green brand**, light + dark themes. Every page shows its R-number in the sidebar so judges can map features to requirements.

### Step 13: Prove it (tests and checks)

- ~900 automated tests (math, every guard, every lifecycle step, every adapter contract, chaos tests).
- `pnpm check` runs 7 scenario scripts; `check:api`, `check:api-security`, `check:replay`, `check-r11-api` hit the running app.
- An **architecture test** fails if the brain ever imports the hands.

### Step 14: Review, harden, repeat

We ran independent reviews (bugs, security, spec gaps) and fixed what they found: e.g. a request could claim someone else's role (now the role comes from the directory), "no data" was treated as "healthy" (now it isn't), a fix could theoretically run twice after a crash (now fenced). Then speed: pages went from ~17 s to under 1 s with caching.

---

## Part 4 — One incident from start to finish (scenario A)

1. **Replay** scenario A → 30,000 requests land in Postgres.
2. **R1:** 14.2% of payments fail → burn 142× → Tier 1 → **page**.
3. **R2:** errors say `UO` (overflow) → matches commit `a41f9c2` (`maxConnections` 200 → 20) → others ruled out → evidence attached.
4. **R3:** payments-api is the victim, ledger-service is constrained → **SEV-1**.
5. **R4:** plan = revert through Git first; safety chain → **needs approval by a platform-engineer** (we're at L2).
6. **Human** reviews, writes a reason, approves.
7. **R5:** fix runs once → revert PR → CI → Argo sync.
8. **R12:** cause removed ✓, customers OK ✓ → **resolved**.
9. **R6:** every step above is in the **Audit log**, with who/what/when/why.
10. **R14:** a blameless review is generated.

---

## Part 5 — Big decisions at a glance

| Decision | We chose | Instead of | Because |
|---|---|---|---|
| Code layout | Hexagonal core + adapters | Logic in API routes | Required by spec; testable; swappable |
| Test data | Seeded generator | Hand-written files | Proves nothing is hard-coded |
| Finding the cause | Rules engine + AI second opinion | AI alone | No hallucinated evidence; works offline |
| Safety rules | Code guards outside the AI | Rules in the prompt | AI can't be tricked out of them |
| Incident storage | Event list (event sourcing) | One status row | Free audit; no lost history |
| Database | Postgres | NoSQL | Exactly-once + all-or-nothing |
| Fixing | Git revert saga | Patch live cluster | GitOps would undo a live patch |
| Done means | Cause removed **and** customers OK | "Fix ran" | A fix can run and still not help (H, M) |
| AI providers | Gemini → DeepSeek → rules | One provider | Never stops working |
| Autonomy | L2 (human approves all) | Full auto | Spec demands human in the loop |

---

## Part 6 — Where things live

| You want to see… | Page | Code |
|---|---|---|
| Is it bad? (R1) | Overview, SLO policy | `core/src/slo` |
| What caused it? (R2) | Changes, incident page | `core/src/attribution` |
| How big? (R3) | Topology | `core/src/impact` |
| Safe plan (R4) | Incident page → plan | `core/src/safety`, `core/src/remediation` |
| Fix + verify (R5, R12) | Incident page → Approve | `web/src/server/incidents`, `adapters/src/remediation` |
| Record (R6) | Audit log | `core/src/lifecycle`, `adapters/src/db` |
| AI agent (R15, R16) | Agent, incident AI card | `core/src/agent`, `adapters/src/reasoning` |
| Part II (R8, R14, M/N/O) | Reliability | `core/src/slo/advanced`, `core/src/learn`, `core/src/correlate` |
| Telemetry (R7, R13) | Grafana :3300 | `adapters/src/telemetry`, `infra/` |

---

## Part 7 — Tiny glossary

- **SLI** — health score (% good payments). **SLO** — the promise (99.9%). **Error budget** — allowed failures (0.1%).
- **Burn rate** — how fast the budget is used (142× = way too fast).
- **Page / ticket** — wake someone now / fix in work hours.
- **Attribution** — finding the change that caused it.
- **Blast radius** — who and what is affected.
- **Guard** — a code rule that can pass, hold (needs a human) or block an action.
- **Autonomy L0–L3** — how much the AI may do alone.
- **Idempotent** — doing it twice has the same effect as once.
- **Saga** — a multi-step process where each step can be undone.
- **GitOps / Argo CD** — Git is the source of truth; a robot copies it to the live system.
- **Fixture** — recorded fake data for a scenario.
- **Escalate** — hand it to a human because the tool can't safely continue.
