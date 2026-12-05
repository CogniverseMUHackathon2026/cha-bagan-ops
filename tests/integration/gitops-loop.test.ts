// End-to-end GitOps remediation loop (ADR 0006) against a running stack. Env-gated: it needs the platform (pnpm dev),
// the worker (pnpm worker) and demo-mesh in GitOps mode (pnpm mesh:gitops-init; pnpm mesh --gitops --self-heal), and
// takes 8–12 minutes. Run with GITOPS_E2E=1 pnpm vitest run tests/integration/gitops-loop.test.ts
// (the same checks as pnpm check:gitops, whose output is the evidence).

import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { repo } from "../helpers";

const E2E = process.env.GITOPS_E2E === "1";

describe("GitOps remediation loop (live stack)", () => {
  it.skipIf(!E2E)(
    "break via Git → incident → PR + CI → human merge approval → controller sync → measured recovery → close; self-heal ownership",
    () => {
      const r = spawnSync(process.execPath, ["--import", "tsx", repo("scripts/check-gitops-loop.ts")], { cwd: repo(), encoding: "utf8", env: process.env, timeout: 20 * 60_000 });
      if (r.status !== 0) console.log(r.stdout, r.stderr);
      expect(r.stdout).toContain("All GitOps-loop checks passed");
      expect(r.status).toBe(0);
    },
    20 * 60_000,
  );
});
