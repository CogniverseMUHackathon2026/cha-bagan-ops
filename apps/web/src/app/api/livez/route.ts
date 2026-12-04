import { connection } from "next/server";

const started = Date.now();

/** GET /api/livez — the process is up and serving (no dependency checks: that is /api/readyz). */
export async function GET() {
  await connection();
  return Response.json({
    status: "ok",
    pid: process.pid,
    instance: process.env.OTEL_RESOURCE_ATTRIBUTES?.match(/service\.instance\.id=([^,]+)/)?.[1] ?? process.env.PORT ?? null,
    uptimeS: Math.round((Date.now() - started) / 1000),
  });
}
