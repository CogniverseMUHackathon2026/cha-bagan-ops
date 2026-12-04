// Postgres connection + idempotent SQL migrations.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

export type Sql = postgres.Sql;

export function createDb(url: string): Sql {
  return postgres(url, {
    max: 10,
    onnotice: () => {},
    // Timestamps come back as JS Dates; bigint seq as string is fine (we never do math on it).
  });
}

const MIGRATION_LOCK = 727_272;

/**
 * Applies every *.sql file in `dir` that is not yet recorded in schema_migrations, in name order.
 * Guarded by an advisory lock so two API instances starting together do not race.
 */
export async function migrate(sql: Sql, dir: string): Promise<string[]> {
  const applied: string[] = [];
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`;
    await tx`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`;
    const done = new Set((await tx<{ name: string }[]>`SELECT name FROM schema_migrations`).map((r) => r.name));
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      await tx.unsafe(readFileSync(join(dir, file), "utf-8"));
      await tx`INSERT INTO schema_migrations (name) VALUES (${file})`;
      applied.push(file);
    }
  });
  return applied;
}
