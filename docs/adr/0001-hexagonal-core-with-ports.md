# ADR 0001: A pure domain core behind ports (hexagonal architecture)

Status: accepted. Date: 2026-12-03.

## Context

The platform must make decisions that judges can check by hand: the SLI, the burn tiers, the attribution, the safety gate, the incident lifecycle. Those decisions must stay the same no matter where the data comes from. In the demo the data comes from fixture files. In the drill it comes from Prometheus, Loki and Tempo. The model behind the agent can be Gemini, DeepSeek, a rules engine or a fault replayer.

The problem statement (Section 19) asks for this explicitly. The core may not import a framework, a database driver, an HTTP client, an LLM SDK, a telemetry client, Git or Kubernetes. A judge must be able to swap one port to a second adapter by configuration only.

## Decision

- `packages/core` holds all decisions. It is plain TypeScript with no dependencies and relative imports only.
- The core owns its ports in `packages/core/src/ports.ts`:
  - Telemetry: `MetricsQuery`, `LogQuery`, `TraceQuery`, `ChangeEvent`.
  - Acting and reasoning: `Remediation`, `Reasoning`, `Notification`.
  - Platform state: `AuditStore`, `Clock`, plus the scenario, observation and config stores.
  - `IdempotencyStore` lives next to its only user, in `remediation/idempotency.ts`.
- `packages/adapters` implements the ports:
  - Fixtures, Postgres, Prometheus/Loki/Tempo.
  - Rules, Gemini, DeepSeek and fault reasoning.
  - The simulated cluster and Git pull requests.
- `apps/web` (Next.js API and UI) and `apps/worker` are the driving side. They build adapters from environment variables and pass them into core functions.
- Time is a port (`Clock`). Core functions take `nowMs` or a clock. They never read the wall clock, so a fixture replay at 02:05 gives the same answer on any day.
- An architecture test enforces the boundary: `tests/architecture/boundaries.test.ts`.
  - It fails if any core file imports `node:*`, a package, or a path outside `packages/core/src`.
  - It fails if any core file uses ambient I/O: `fetch(`, `process.env`, `WebSocket`, `XMLHttpRequest`.
  - It fails if adapters import from `apps/`.

## Consequences

- Every decision can be unit-tested with plain objects. The core suites run in about a second and need no database.
- Swapping an adapter is one environment variable. For example, `REASONING_ADAPTER=rules` replaces Gemini with no code change, and the same incident runs again.
- One contract test suite per port runs against every adapter, so a new adapter is checked against the same expectations (`tests/contracts/*`).
- Adapters do the translation work: label normalisation, vendor formats, raw model text. This is the Anti-Corruption Layer. The core never sees a Prometheus response or a raw LLM string, only typed values.
- Cost: some plumbing is repeated. Every route builds its context. The fixture adapter and the Postgres adapter both answer the same queries.

## Alternatives considered

- **Layered app inside Next.js, with logic in route handlers.** Faster to start. But the logic would depend on Next.js and `postgres`, the architecture test would be impossible, and an adapter swap would need code changes.
- **A dependency-injection framework.** It adds a runtime dependency to the core and hides wiring that should be explicit. Plain constructor arguments are enough at this size.
- **Core as a separate service called over HTTP.** It gives real isolation, but adds a network hop, a second deploy and a failure mode the platform would then have to monitor. A package boundary checked by a test gives the same guarantee for free.
