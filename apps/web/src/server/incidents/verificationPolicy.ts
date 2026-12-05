// Who may state a verification's measurements, and for how long a recovery must hold (R6: recovery is observed over
// time, never assumed from one healthy sample). Pure, so the rules are unit-tested without a store.

import type { Actor } from "@ops/core";
import { requireHuman } from "./actors";
import { unprocessable } from "./errors";

export const VERIFICATION_HOLD = {
  /** A fixture (simulated) incident: the platform simulates 30 s buckets from the change to change + hold. */
  simulatedMs: 5 * 60_000,
  /** A live feed (demo-mesh): measured on the platform's own published telemetry. */
  liveMs: 2 * 60_000,
  /** The floor for a caller-supplied hold_ms: never shorter than the shortest hold the platform applies itself. */
  minMs: 2 * 60_000,
  maxMs: 24 * 3_600_000,
} as const;

/** The operational roles that may report measured snapshots (the people who watch the indicator). */
export const SNAPSHOT_REPORTER_ROLES = ["sre-on-call", "platform-engineer", "service-owner"];

/** hold_ms from a request body: undefined when absent; 422 when not a number in [minMs, maxMs]. */
export function parseHoldMs(body: Record<string, unknown> | null): number | undefined {
  if (body?.hold_ms === undefined) return undefined;
  const v = body.hold_ms;
  const { minMs, maxMs } = VERIFICATION_HOLD;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw unprocessable("INVALID_FIELD", "hold_ms must be a number (milliseconds)", `Between ${minMs} and ${maxMs}, e.g. 300000 for 5 minutes`, { field: "hold_ms" });
  }
  if (v < minMs || v > maxMs) {
    throw unprocessable(
      "INVALID_FIELD",
      `hold_ms must be between ${minMs} and ${maxMs}`,
      `A recovery must hold for at least ${minMs / 1000} s before it counts (R6); omit hold_ms for the platform's default (${VERIFICATION_HOLD.simulatedMs / 1000} s, live ${VERIFICATION_HOLD.liveMs / 1000} s)`,
      { field: "hold_ms", minMs, maxMs },
    );
  }
  return v;
}

/**
 * Reported snapshots are a person's statement about the indicator, so they come from a directory human holding an
 * operational role. Requests reach this only over HTTP, where no caller can be a system actor (actors.ts), and the
 * platform's own measurement needs no snapshots at all.
 */
export function requireSnapshotReporter(actor: Actor): void {
  requireHuman(actor, "Reporting measured snapshots for a verification", SNAPSHOT_REPORTER_ROLES);
}
