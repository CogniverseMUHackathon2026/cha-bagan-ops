import { connection } from "next/server";
import { getIncidentCtx } from "@/server/incidents/context";
import { reasoningStatus } from "@/server/incidents/agent";

const STATUSES = ["DETECTED", "ATTRIBUTING", "ATTRIBUTED", "NEEDS_REVIEW", "PLANNING", "AWAITING_APPROVAL", "EXECUTING", "VERIFYING", "RESOLVED", "ESCALATED"];
const started = Date.now();

/** GET /api/metrics — the platform's own metrics in Prometheus text format (scraped by the Collector, R13). */
export async function GET() {
  await connection();
  const lines: string[] = [];
  const metric = (name: string, type: "gauge" | "counter", help: string, samples: [Record<string, string>, number][]) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [labels, v] of samples) {
      const l = Object.entries(labels).map(([k, val]) => `${k}="${val.replace(/["\\\n]/g, "_")}"`).join(",");
      lines.push(`${name}${l ? `{${l}}` : ""} ${Number.isFinite(v) ? v : 0}`);
    }
  };
  metric("chabagan_process_uptime_seconds", "gauge", "Seconds since this API instance started", [[{}, Math.round((Date.now() - started) / 1000)]]);
  let up = 1;
  try {
    const ctx = await getIncidentCtx();
    const [c, outbox, hb, settings] = await Promise.all([ctx.incidents.counters(), ctx.outbox.stats(), ctx.heartbeat.latest(), ctx.settings.get()]);
    metric("chabagan_incidents", "gauge", "Incidents by lifecycle status", STATUSES.map((s) => [{ status: s }, c.incidentsByStatus[s] ?? 0]));
    metric("chabagan_actions_total", "counter", "Remediation actions by result", [
      [{ result: "executed" }, c.eventsByType.action_executed ?? 0],
      [{ result: "refused" }, c.eventsByType.action_refused ?? 0],
      [{ result: "replayed" }, c.eventsByType.action_replayed ?? 0],
    ]);
    // 14B-3: platform actions a self-healing GitOps controller reverts (recorded on action_refused by the self_heal guard).
    const [sh] = await ctx.sql`
      SELECT count(*)::int AS n FROM incident_events
      WHERE event_type = 'action_refused' AND (payload ? 'selfHealRevert' OR payload->>'blockedBy' = 'self_heal')`;
    metric("chabagan_selfheal_reverts_total", "counter", "Platform actions reverted by a self-healing GitOps controller (from the event store)", [[{}, Number(sh?.n ?? 0)]]);
    metric("chabagan_transitions_refused_total", "counter", "Lifecycle transitions refused and recorded", [[{}, c.eventsByType.transition_refused ?? 0]]);
    metric("chabagan_agent_steps_total", "counter", "Bounded-agent trajectory steps recorded", [[{}, c.eventsByType.agent_step ?? 0]]);
    metric("chabagan_agent_runs_total", "counter", "Bounded-agent runs finished", [[{}, c.eventsByType.agent_run_finished ?? 0]]);
    metric("chabagan_outbox_pending", "gauge", "Outbox messages not yet dispatched", [[{}, outbox.pending]]);
    metric("chabagan_outbox_due", "gauge", "Outbox messages due for dispatch now", [[{}, outbox.due]]);
    metric("chabagan_outbox_parked", "gauge", "Outbox messages parked after repeated failures", [[{}, outbox.parked]]);
    metric("chabagan_outbox_dispatched_total", "counter", "Outbox messages dispatched", [[{}, outbox.dispatched]]);
    metric("chabagan_outbox_lag_seconds", "gauge", "Age of the oldest due, undispatched outbox message", [[{}, Math.round(outbox.oldestPendingAgeS * 1000) / 1000]]);
    metric("chabagan_worker_heartbeat_age_seconds", "gauge", "Seconds since the freshest worker heartbeat (dead-man's switch input; -1 = never)", [[{}, hb ? Math.round(hb.ageS * 10) / 10 : -1]]);
    metric("chabagan_autonomy_level", "gauge", "Effective autonomy level (0..3; the kill switch forces 0)", [[{ configured: settings.autonomy }, Number(settings.effectiveAutonomy.slice(1))]]);
    metric("chabagan_kill_switch", "gauge", "1 when the kill switch is on", [[{}, settings.killSwitch ? 1 : 0]]);
  } catch {
    up = 0;
  }
  const r = reasoningStatus();
  metric("chabagan_reasoning_breaker_open", "gauge", "1 when the reasoning adapter's circuit breaker is open", [[{ adapter: r.adapter }, r.breaker === "open" ? 1 : 0]]);
  metric("chabagan_store_up", "gauge", "1 when the state store answered this scrape", [[{}, up]]);
  return new Response(lines.join("\n") + "\n", { headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" } });
}
