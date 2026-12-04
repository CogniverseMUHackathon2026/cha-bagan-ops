import { connection } from "next/server";
import { getIncidentCtx } from "@/server/incidents/context";
import { reasoningStatus } from "@/server/incidents/agent";

const withTimeout = <T,>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms} ms`)), ms))]);

/**
 * GET /api/readyz — 200 when this instance can serve incidents (DB reachable), 503 when it cannot.
 * Also reports the reasoning adapter (mode, breaker), outbox lag and the worker heartbeat; those degrade
 * the report but do not take the instance out of rotation (the API still works without them).
 */
export async function GET() {
  await connection();
  const started = Date.now();
  const reasoning = reasoningStatus();
  try {
    const ctx = await withTimeout(getIncidentCtx(), 3000);
    await withTimeout(ctx.sql`SELECT 1`, 1500);
    const [outbox, heartbeat] = await Promise.all([withTimeout(ctx.outbox.stats(), 1500), withTimeout(ctx.heartbeat.latest(), 1500)]);
    const workerOk = !!heartbeat && heartbeat.ageS < 30;
    const degraded = [
      ...(reasoning.degradedReason ? [`reasoning: ${reasoning.degradedReason}`] : []),
      ...(reasoning.breaker === "open" ? ["reasoning: circuit open, falling back to rules"] : []),
      ...(workerOk ? [] : [heartbeat ? `worker heartbeat ${Math.round(heartbeat.ageS)} s old` : "no worker heartbeat yet"]),
      ...(outbox.oldestPendingAgeS > 60 ? [`outbox lag ${Math.round(outbox.oldestPendingAgeS)} s`] : []),
    ];
    return Response.json({
      status: degraded.length ? "degraded" : "ready",
      checks: {
        database: { ok: true, latencyMs: Date.now() - started },
        reasoning,
        outbox,
        worker: heartbeat ? { ok: workerOk, workerId: heartbeat.workerId, heartbeatAgeS: Math.round(heartbeat.ageS * 10) / 10 } : { ok: false, workerId: null, heartbeatAgeS: null },
      },
      degraded,
    });
  } catch (e) {
    return Response.json(
      {
        status: "unavailable",
        error: "STORE_UNAVAILABLE",
        message: "The state store is unreachable; this instance cannot serve incidents",
        detail: e instanceof Error ? e.message : String(e),
        checks: { database: { ok: false }, reasoning },
      },
      { status: 503 },
    );
  }
}
