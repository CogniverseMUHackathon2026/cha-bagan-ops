// Background incident detection: every DETECT_MS the worker triages the newest untriaged run of each scenario with
// the same SLO and attribution logic the API uses (apps/web/src/server/incidents/service.ts triageRecentRuns), so an
// incident is opened, and its incident_detected notification queued, without anyone opening a page or calling the
// API. The API's lazy paths (the incident list, pages, a replay) stay: whoever reaches a run first creates its one
// incident (UNIQUE run_id under an advisory lock), the other finds it.
//
// Telemetry mode: the worker reads the same .env as the API, so TELEMETRY_ADAPTER (fixture replay or live
// Prometheus/Loki/Tempo) is the same in both; every detection records which one it used (incident_detected payload).

export interface DetectionDeps {
  /** Triage untriaged runs as the worker; returns the ids of incidents it created. */
  triage(limit: number): Promise<string[]>;
  /** The telemetry mode the triage reads ("fixture" or "live"). */
  mode(): Promise<string>;
  now(): number;
  log(msg: string, extra?: Record<string, unknown>): void;
}

export interface DetectionState {
  lastAt: number;
  runs: number;
  created: number;
  lastError: string | null;
}

export const newDetectionState = (): DetectionState => ({ lastAt: 0, runs: 0, created: 0, lastError: null });

/** DETECT_MS: default 10 s; 0 turns background detection off. */
export function detectionIntervalMs(env: Record<string, string | undefined>): number {
  if (env.DETECT_MS === undefined || env.DETECT_MS === "") return 10_000;
  const n = Number(env.DETECT_MS);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * One detection pass when due. Never throws: a failed pass is logged and retried at the next interval, so the
 * outbox relay and the heartbeat keep running.
 */
export async function detectIfDue(deps: DetectionDeps, state: DetectionState, intervalMs: number, limit = 6): Promise<string[]> {
  if (intervalMs === 0 || deps.now() - state.lastAt < intervalMs) return [];
  state.lastAt = deps.now();
  try {
    const created = await deps.triage(limit);
    state.runs++;
    state.created += created.length;
    state.lastError = null;
    if (created.length) deps.log("incidents_detected", { incidents: created, telemetryMode: await deps.mode(), detectedBy: "worker" });
    return created;
  } catch (e) {
    state.lastError = e instanceof Error ? e.message : String(e);
    deps.log("detection_error", { error: state.lastError });
    return [];
  }
}
