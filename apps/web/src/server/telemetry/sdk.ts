// Node-only OpenTelemetry SDK start for the platform's own telemetry (R13), via @vercel/otel as the
// Next.js docs recommend. Traces, metrics and logs go over OTLP/HTTP to the Collector.
//
// Failure behaviour: if the Collector is down the exporters fail (3 s timeout), batches are dropped
// by the SDK (never re-sent twice), the app keeps serving, and telemetryHealth() turns "degraded"
// with a label. Nothing here may throw into request handling.
//
// Env: OTEL_SDK_DISABLED=true turns it off. OTEL_SERVICE_NAME (default cha-bagan-api),
// OTEL_EXPORTER_OTLP_ENDPOINT (default http://localhost:4318), OPS_INSTANCE_ID (default api-<PORT>).

import { metrics } from "@opentelemetry/api";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BatchLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { registerOTel } from "@vercel/otel";
import { healthRecord, markExport } from "./health";

/** Structural copy of @opentelemetry/core ExportResult (0 = SUCCESS, 1 = FAILED). */
type ExportResult = { code: number; error?: Error };
type Exportable = { export(items: never, cb: (r: ExportResult) => void): void };

/** Wraps an exporter so every export outcome updates the self-telemetry health record. */
function tracked<T extends object>(signal: "traces" | "metrics" | "logs", inner: T): T {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "export") {
        return (items: never, cb: (r: ExportResult) => void) => {
          try {
            (target as unknown as Exportable).export(items, (r) => {
              markExport(signal, r.code === 0, r.error?.message);
              cb(r);
            });
          } catch (e) {
            markExport(signal, false, e instanceof Error ? e.message : String(e));
            cb({ code: 1, error: e instanceof Error ? e : new Error(String(e)) });
          }
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

const g = globalThis as unknown as { __opsOtelStarted?: boolean; __opsHeartbeat?: ReturnType<typeof setInterval> };

export function startTelemetry(): void {
  const h = healthRecord();
  if (process.env.OTEL_SDK_DISABLED === "true") {
    h.state = "disabled";
    h.label = "self-telemetry disabled (OTEL_SDK_DISABLED=true)";
    return;
  }
  if (g.__opsOtelStarted) return;
  g.__opsOtelStarted = true;

  const endpoint = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://localhost:4318").replace(/\/$/, "");
  const serviceName = process.env.OTEL_SERVICE_NAME ?? "cha-bagan-api";
  const port = process.env.PORT ?? "3000";
  const instanceId = process.env.OPS_INSTANCE_ID ?? `api-${port}`;
  h.endpoint = endpoint;
  h.serviceName = serviceName;
  h.instanceId = instanceId;
  h.state = "starting";
  h.label = "self-telemetry starting";

  const timeoutMillis = 3000;
  registerOTel({
    serviceName,
    attributes: {
      "service.instance.id": instanceId,
      "deployment.environment": process.env.OPS_ENVIRONMENT ?? "hackathon-local",
    },
    traceExporter: tracked("traces", new OTLPTraceExporter({ url: `${endpoint}/v1/traces`, timeoutMillis })),
    logRecordProcessors: [
      new BatchLogRecordProcessor({
        exporter: tracked("logs", new OTLPLogExporter({ url: `${endpoint}/v1/logs`, timeoutMillis })),
        scheduledDelayMillis: 2000,
        maxQueueSize: 2048,
      }),
    ],
    metricReaders: [
      new PeriodicExportingMetricReader({
        exporter: tracked("metrics", new OTLPMetricExporter({ url: `${endpoint}/v1/metrics`, timeoutMillis })),
        exportIntervalMillis: 15_000,
        exportTimeoutMillis: timeoutMillis,
      }),
    ],
  });

  // Dead-man's switch input: a heartbeat every 15 s. If it stops arriving in Prometheus for 2 min,
  // PlatformHeartbeatMissing fires (the platform, or its telemetry path, is dead).
  const heartbeat = metrics.getMeter("cha-bagan-ops").createCounter("ops.platform.heartbeat", { description: "Platform liveness heartbeat (dead-man's switch)" });
  heartbeat.add(1, { instance: instanceId });
  if (g.__opsHeartbeat) clearInterval(g.__opsHeartbeat);
  g.__opsHeartbeat = setInterval(() => {
    try {
      heartbeat.add(1, { instance: instanceId });
    } catch {
      /* never throw from a timer */
    }
  }, 15_000);
  g.__opsHeartbeat.unref?.();
}
