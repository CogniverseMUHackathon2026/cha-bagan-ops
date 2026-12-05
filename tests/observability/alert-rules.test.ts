// R13 / Section 14B: the alert rules in infra/prometheus/rules/platform.yml fire AND clear.
// Runs promtool's rule unit tests (infra/prometheus/tests/platform.test.yml) in the same Prometheus image the stack
// uses. Synthetic input series (test data, not measurements) drive each alert through firing and recovery.
// Opt-in because it needs Docker:
//
//   OBS_DOCKER=1 pnpm exec vitest run tests/observability/alert-rules.test.ts
//
// The same rules firing and clearing on the RUNNING stack is shown by scripts/telemetry/check-alerts.ts.

import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { repo } from "../helpers";

const ON = process.env.OBS_DOCKER === "1";
const IMAGE = process.env.PROMETHEUS_IMAGE ?? "prom/prometheus:v3.1.0";

function promtool(...args: string[]): { code: number; out: string } {
  try {
    const out = execFileSync("docker", ["run", "--rm", "--entrypoint", "promtool", "-v", `${repo("infra/prometheus")}:/p:ro`, IMAGE, ...args], {
      encoding: "utf-8",
      stdio: "pipe",
      timeout: 120_000,
      // Git Bash on Windows would otherwise rewrite "/p/..." into a Windows path.
      env: { ...process.env, MSYS_NO_PATHCONV: "1" },
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? 1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

describe.skipIf(!ON)("R13 alert rules fire and clear (promtool rule unit tests) [OBS_DOCKER=1]", () => {
  it("the rule file is valid", () => {
    const r = promtool("check", "rules", "/p/rules/platform.yml");
    expect(r.out).toMatch(/SUCCESS/);
    expect(r.code).toBe(0);
  }, 120_000);

  it("SLOPageBurn, WorkerStalledOrQueueAged (all three arms), SelfHealReverted (both counters), TelemetryCollectorDown, PlatformHeartbeatMissing and DeadMansSwitch fire and then clear", () => {
    const r = promtool("test", "rules", "/p/tests/platform.test.yml");
    expect(r.out, r.out).toMatch(/SUCCESS/);
    expect(r.code).toBe(0);
  }, 120_000);
});
