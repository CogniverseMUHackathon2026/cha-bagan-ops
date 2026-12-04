import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { NextConfig } from "next";

// The monorepo keeps one .env at its root (next to pnpm-workspace.yaml); load it for the API.
(function loadRootEnv() {
  let dir = process.cwd();
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) {
      const file = join(dir, ".env");
      if (existsSync(file)) process.loadEnvFile(file);
      return;
    }
    const up = dirname(dir);
    if (up === dir) return;
    dir = up;
  }
})();

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  transpilePackages: ["@ops/core", "@ops/adapters"],
  serverExternalPackages: ["postgres"],
  // Every page reads request data inside its own <Suspense>; only segments that export `instant` are validated
  // (the implicit check misreports the client shell around the layout as dropping the page).
  experimental: { instantInsights: { validationLevel: "manual-warning" } },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
