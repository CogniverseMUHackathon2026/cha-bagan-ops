// Composition root for the API: wires adapters to ports once per server process.

import {
  createDb,
  loadPlatformConfig,
  migrate,
  PgAuditStore,
  PgConfigStore,
  PgObservationStore,
  PgScenarioStore,
  type Sql,
} from "@ops/adapters";
import type { Clock } from "@ops/core";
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

  const scenarios = new PgScenarioStore(sql);
  const observations = new PgObservationStore(sql);
  const telemetry = selectTelemetry({ fixture: observations, scenarios });
  return { sql, config, scenarios, observations, audit, clock: { now: () => Date.now() }, telemetry };
}
