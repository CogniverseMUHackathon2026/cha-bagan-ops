// Next.js instrumentation hook: starts the platform's own OpenTelemetry (R13) once per server
// process. Node runtime only. A telemetry failure is logged and labelled, never fatal.

import type { Instrumentation } from "next";

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { startTelemetry } = await import("./server/telemetry/sdk");
    startTelemetry();
  } catch (err) {
    console.warn("[telemetry] self-telemetry could not start; continuing without it (degraded):", err instanceof Error ? err.message : err);
  }
}

export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { recordLog } = await import("./server/telemetry");
    recordLog("error", err instanceof Error ? err.message : String(err), {
      "http.request.method": request.method,
      "url.path": request.path.split("?")[0],
      "next.route_type": context.routeType,
      "next.route_path": context.routePath,
      ...(typeof err === "object" && err !== null && "digest" in err ? { "error.digest": String((err as { digest: unknown }).digest) } : {}),
    });
  } catch {
    /* never throw from the error hook */
  }
};
