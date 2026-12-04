// Root test runner. All tests live in tests/** (architecture, core, contracts, replay, agent, chaos).
// Run: pnpm test
// Written as CommonJS because the root package.json has no "type": "module" (keeps Vite's config loader quiet).
/** @type {import("vitest/config").UserConfig} */
module.exports = {
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // Fixture-backed tests load 30,000-row scenarios; give them room on a laptop.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Postgres-backed tests share one test database; run files one at a time to keep them independent.
    fileParallelism: false,
  },
};
