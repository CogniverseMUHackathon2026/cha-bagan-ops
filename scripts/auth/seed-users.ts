// Creates the local demo accounts (engineer, admin), or resets their passwords with --reset.
// Run: pnpm users:seed [--reset]
// Passwords: DEMO_ENGINEER_PASSWORD / DEMO_ADMIN_PASSWORD (from the environment or the root .env), else the README's
// local-development defaults. Refuses when NODE_ENV=production. Never prints a password.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createDb, migrate } from "../../packages/adapters/src/db/client";
import { seedDemoUsers } from "../../packages/adapters/src/db/authStore";

const root = resolve(import.meta.dirname, "../..");
if (existsSync(resolve(root, ".env"))) process.loadEnvFile(resolve(root, ".env"));
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set (copy .env.example to .env at the repository root)");
  process.exit(1);
}

const sql = createDb(url);
try {
  await migrate(sql, resolve(root, "packages/adapters/src/db/migrations"));
  const r = await seedDemoUsers(sql, process.env, { reset: process.argv.includes("--reset") });
  if (!r.created.length) {
    console.log(`No demo users written: ${r.skipped}${r.skipped === "users already exist" ? " (use --reset to reset the demo passwords)" : ""}`);
    if (r.skipped.includes("production")) process.exitCode = 1;
  } else {
    console.log(`Demo users ready: ${r.created.join(", ")}`);
    if (r.usedDefaults.length) console.log(`  ${r.usedDefaults.join(", ")}: README local-development password (set DEMO_ENGINEER_PASSWORD / DEMO_ADMIN_PASSWORD to choose your own)`);
  }
} finally {
  await sql.end({ timeout: 2 });
}
