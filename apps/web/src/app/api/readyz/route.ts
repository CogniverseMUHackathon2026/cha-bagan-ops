import { connection } from "next/server";
import { getIncidentCtx } from "@/server/incidents/context";
import { reasoningStatus } from "@/server/incidents/agent";
import { GITOPS_TERMINAL } from "@ops/core";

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
    // GitOps driver (ADR 0006): with an enabled connection, remediation PRs only advance while the worker's driver ticks.
    const [g] = await withTimeout(
      ctx.sql`SELECT (SELECT count(*) FROM gitops_connections WHERE enabled)::int AS connections,
        (SELECT count(*) FROM gitops_remediations WHERE state <> ALL(${[...GITOPS_TERMINAL]}::text[]))::int AS active`,
      1500,
    ).catch(() => [{ connections: 0, active: 0 }]);
    type DriverInfo = { enabled?: boolean; intervalMs?: number; lastTickAtMs?: number | null; ticks?: number; driven?: number; errors?: number; lastError?: string | null };
    const driver = ((heartbeat?.info as { gitops?: DriverInfo } | undefined)?.gitops ?? null) as DriverInfo | null;
    const driverAgeS = driver?.lastTickAtMs ? (Date.now() - driver.lastTickAtMs) / 1000 : null;
    const driverOk = workerOk && !!driver?.enabled && driverAgeS !== null && driverAgeS < Math.max(30, ((driver.intervalMs ?? 5000) / 1000) * 3);
    const gitopsNeeded = Number(g?.connections ?? 0) > 0;
    const driverProblem = !driver
      ? "no GitOps driver heartbeat (the worker is not running this version)"
      : !driver.enabled
        ? "GitOps driver disabled (GITOPS_DRIVER_MS=0) while a connection is enabled"
        : `GitOps driver last ticked ${driverAgeS === null ? "never" : `${Math.round(driverAgeS)} s ago`}`;
    const degraded = [
      ...(reasoning.degradedReason ? [`reasoning: ${reasoning.degradedReason}`] : []),
      ...(reasoning.breaker === "open" ? ["reasoning: circuit open, falling back to rules"] : []),
      ...(workerOk ? [] : [heartbeat ? `worker heartbeat ${Math.round(heartbeat.ageS)} s old` : "no worker heartbeat yet"]),
      ...(gitopsNeeded && !driverOk ? [driverProblem] : []),
      ...(outbox.oldestPendingAgeS > 60 ? [`outbox lag ${Math.round(outbox.oldestPendingAgeS)} s`] : []),
    ];
    return Response.json({
      status: degraded.length ? "degraded" : "ready",
      checks: {
        database: { ok: true, latencyMs: Date.now() - started },
        reasoning,
        outbox,
        gitops: {
          ok: !gitopsNeeded || driverOk,
          enabledConnections: Number(g?.connections ?? 0),
          activeRemediations: Number(g?.active ?? 0),
          driver: driver ? { enabled: !!driver.enabled, lastTickAgeS: driverAgeS === null ? null : Math.round(driverAgeS * 10) / 10, ticks: driver.ticks ?? 0, driven: driver.driven ?? 0, errors: driver.errors ?? 0, lastError: driver.lastError ?? null } : null,
        },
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
