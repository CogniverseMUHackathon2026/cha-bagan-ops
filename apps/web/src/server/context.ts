// Composition root for the API: wires adapters to ports once per server process.

import {
  createDb,
  fixtureChangeSources,
  FixtureChangeFeed,
  loadPlatformConfig,
  migrate,
  PgAuditStore,
  PgConfigStore,
  PgObservationStore,
  PgScenarioStore,
  seedDemoUsers,
  type Sql,
} from "@ops/adapters";
import type { ChangeEventSource, Clock, ScenarioRun } from "@ops/core";
import { repoPath } from "./paths";
import { selectTelemetry, type TelemetrySelection } from "./telemetry/select";

export interface Ctx {
  sql: Sql;
  config: PgConfigStore;
  scenarios: PgScenarioStore;
  observations: PgObservationStore;
  audit: PgAuditStore;
  clock: Clock;
  /** Metrics, logs and traces ports: fixture rows by default, Prometheus/Loki/Tempo with TELEMETRY_ADAPTER=live. */
  telemetry: TelemetrySelection;
}

const g = globalThis as unknown as { __opsCtx?: Promise<Ctx> };

/** Lazily connects, migrates and seeds; cached across hot reloads. A failed start is retried on the next call. */
export function getCtx(): Promise<Ctx> {
  if (!g.__opsCtx) {
    g.__opsCtx = init().catch((err) => {
      g.__opsCtx = undefined;
      throw err;
    });
  }
  return g.__opsCtx;
}

async function init(): Promise<Ctx> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set (copy .env.example to .env at the repository root)");
  const sql = createDb(url);
  await migrate(sql, repoPath("packages/adapters/src/db/migrations"));

  const config = new PgConfigStore(sql);
  const audit = new PgAuditStore(sql);
  const seeded = await config.seedIfEmpty(loadPlatformConfig(repoPath("config/platform.json")), "system");
  if (seeded !== null) {
    await audit.append({
      entityId: "platform-config",
      eventType: "config_seeded",
      actor: "system",
      payload: { version: seeded, source: "config/platform.json" },
    });
  }

  // Local development only: the demo engineer and admin, when nobody can sign in yet (never in production).
  const demo = await seedDemoUsers(sql, process.env);
  if (demo.created.length) {
    console.warn(
      `[auth] created demo users ${demo.created.join(", ")}` +
        (demo.usedDefaults.length ? ` (${demo.usedDefaults.join(", ")} with the README's local-development passwords; set DEMO_ENGINEER_PASSWORD / DEMO_ADMIN_PASSWORD to choose your own)` : ""),
    );
  }

  const scenarios = new PgScenarioStore(sql);
  const observations = new PgObservationStore(sql);
  const telemetry = selectTelemetry({ fixture: observations, scenarios });
  return { sql, config, scenarios, observations, audit, clock: { now: () => Date.now() }, telemetry };
}

/**
 * R10 change-event sources for one run: one ChangeEventSource adapter per source instance (Git repositories, the
 * GitOps controller, the Kubernetes audit log, the flag service), for the core's searchChangeSources. In replay the
 * run's stored config_revisions play each vendor's API (FixtureChangeFeed) and the run's declared inventory
 * (context.change_sources) decides which instances exist and which are unreachable; a live deployment wires
 * readers for the real Git / Argo CD / API-server / flag-service clients here instead. (A function of the context,
 * not a field, so a context cached across hot reloads picks it up.)
 */
export async function changeSourcesFor(ctx: Pick<Ctx, "observations">, run: ScenarioRun): Promise<ChangeEventSource[]> {
  const feed = new FixtureChangeFeed().add(run.id, { context: run.context, revisions: await ctx.observations.listChanges(run.id) });
  return fixtureChangeSources(feed, run.id);
}
