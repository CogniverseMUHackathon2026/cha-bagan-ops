// Health of the platform's OWN telemetry export (R13). If the Collector is down, exports fail; the
// app keeps serving and this state flips to "degraded" with a label the UI/readiness can show.
// Kept on globalThis so hot reloads and the SDK wrapper share one record.

export type SelfTelemetryState = "ok" | "degraded" | "starting" | "disabled";

export interface SelfTelemetryHealth {
  state: SelfTelemetryState;
  endpoint: string;
  serviceName: string;
  instanceId: string;
  lastOkMs?: number;
  lastErrorMs?: number;
  lastError?: string;
  failedExports: number;
  okExports: number;
  /** Per signal, so "traces ok, logs failing" is visible. */
  signals: Record<"traces" | "metrics" | "logs", { ok: number; failed: number; lastError?: string }>;
  label: string;
}

const g = globalThis as unknown as { __opsSelfTelemetry?: SelfTelemetryHealth };

export function healthRecord(): SelfTelemetryHealth {
  if (!g.__opsSelfTelemetry) {
    g.__opsSelfTelemetry = {
      state: "disabled",
      endpoint: "",
      serviceName: "",
      instanceId: "",
      failedExports: 0,
      okExports: 0,
      signals: { traces: { ok: 0, failed: 0 }, metrics: { ok: 0, failed: 0 }, logs: { ok: 0, failed: 0 } },
      label: "self-telemetry not started",
    };
  }
  return g.__opsSelfTelemetry;
}

export function markExport(signal: "traces" | "metrics" | "logs", ok: boolean, error?: string) {
  const h = healthRecord();
  const now = Date.now();
  if (ok) {
    h.okExports++;
    h.signals[signal].ok++;
    h.lastOkMs = now;
  } else {
    h.failedExports++;
    h.signals[signal].failed++;
    h.signals[signal].lastError = error;
    h.lastErrorMs = now;
    h.lastError = `${signal}: ${error ?? "export failed"}`;
  }
  // Degraded while the most recent export outcome was a failure.
  const failing = h.lastErrorMs !== undefined && (h.lastOkMs === undefined || h.lastErrorMs > h.lastOkMs);
  h.state = failing ? "degraded" : "ok";
  h.label = failing
    ? `DEGRADED: self-telemetry cannot reach the OpenTelemetry Collector at ${h.endpoint} (${h.lastError}); the platform keeps working, its own spans/metrics/logs for this period are a gap`
    : "self-telemetry exporting to the OpenTelemetry Collector";
}

/** Snapshot for /api/readyz, /api/metrics or a status panel. Never throws. */
export function telemetryHealth(): SelfTelemetryHealth {
  const h = healthRecord();
  return { ...h, signals: { traces: { ...h.signals.traces }, metrics: { ...h.signals.metrics }, logs: { ...h.signals.logs } } };
}
