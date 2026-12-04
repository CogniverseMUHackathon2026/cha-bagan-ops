// Postgres for tests: a separate database (<name>_test) on the same server, migrated with the real migrations.
// Test rows never appear in the demo database, so the UI's "latest run" is never a test run.

import { createDb, migrate, type Sql } from "@ops/adapters";
import { ADMIN_DATABASE_URL, TEST_DATABASE_URL, postgresReachable, repo } from "../helpers";

export interface TestDb {
  sql: Sql;
  url: string;
  close(): Promise<void>;
}

let reachable: Promise<boolean> | undefined;
export function pgAvailable(): Promise<boolean> {
  reachable ??= postgresReachable(ADMIN_DATABASE_URL);
  return reachable;
}

export const PG_SKIP_REASON = `Postgres not reachable at ${new URL(ADMIN_DATABASE_URL).host} (run \`pnpm db:up\`; or set DATABASE_URL / TEST_DATABASE_URL)`;

export async function openTestDb(): Promise<TestDb> {
  const dbName = new URL(TEST_DATABASE_URL).pathname.replace(/^\//, "");
  const admin = createDb(ADMIN_DATABASE_URL);
  try {
    const [{ exists }] = await admin<{ exists: boolean }[]>`SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = ${dbName}) AS exists`;
    if (!exists) await admin.unsafe(`CREATE DATABASE "${dbName.replace(/"/g, "")}"`);
  } finally {
    await admin.end({ timeout: 2 });
  }
  const sql = createDb(TEST_DATABASE_URL);
  await migrate(sql, repo("packages/adapters/src/db/migrations"));
  return { sql, url: TEST_DATABASE_URL, close: () => sql.end({ timeout: 2 }) };
}

/** Empties the scenario tables (and anything that references them). */
export async function resetScenarioTables(sql: Sql) {
  await sql.unsafe(
    "TRUNCATE scenario_runs, request_observations, metric_series, log_lines, trace_spans, config_revisions RESTART IDENTITY CASCADE",
  );
}
