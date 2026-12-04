// The platform controls (Section 20): the kill switch and the autonomy level, checked at the moment work runs.
// Work that was queued, delayed or requested before a human pressed the kill switch or lowered the level must
// re-read the controls when it runs; an authorisation taken earlier does not carry over.

import { AUTONOMY_ORDER, type AutonomyLevel } from "../agent/types";

export interface PlatformControls {
  /** The configured level; any value outside L0-L3 fails closed. */
  autonomy: string;
  killSwitch: boolean;
}

export type ControlDecision =
  | { allowed: true; effective: AutonomyLevel }
  | { allowed: false; code: "KILL_SWITCH" | "AUTONOMY"; effective: string; reason: string };

/**
 * Whether work that needs at least `minLevel` may run under `controls` now. The kill switch forces L0; a level
 * outside L0-L3 (missing, corrupt, a typo) is refused, never read as permissive.
 */
export function controlGate(controls: PlatformControls, minLevel: AutonomyLevel, what: string): ControlDecision {
  if (controls.killSwitch) {
    return { allowed: false, code: "KILL_SWITCH", effective: "L0", reason: `Kill switch is on: every incident is at L0 (observe only); ${what} needs ${minLevel}` };
  }
  const level = controls.autonomy;
  if (!Object.hasOwn(AUTONOMY_ORDER, level)) {
    return { allowed: false, code: "AUTONOMY", effective: String(level), reason: `Unknown autonomy level "${String(level)}": ${what} refused (failing closed)` };
  }
  if (AUTONOMY_ORDER[level as AutonomyLevel] < AUTONOMY_ORDER[minLevel]) {
    return { allowed: false, code: "AUTONOMY", effective: level, reason: `Autonomy ${level}: ${what} needs ${minLevel}` };
  }
  return { allowed: true, effective: level as AutonomyLevel };
}
