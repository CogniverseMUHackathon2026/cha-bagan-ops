// Incident list: one incident per replayed scenario run that shows a failure.

import type { Severity } from "@ops/core";
import { readFixtureIndex } from "../scenarios";
import { runView } from "./data";

export interface IncidentRow {
  id: string;
  title: string;
  summary: string;
  severity: Severity;
  severityReason: string;
  status: { label: string; tone: "ok" | "warn" | "info" | "crit" | "mute"; key: "awaiting" | "review" | "owner" | "none" };
  cause: { kind: "object"; objectKind: string; objectName: string; field: string; from: string; to: string; sha?: string } | { kind: "text"; text: string } | null;
  userErrorRate: number;
  userBad: number;
  userTotal: number;
  rawErrorRate: number;
  burn: number;
  threshold: number | null;
  decision: "page" | "ticket" | "none";
  startedMs: number;
  affected: number;
  series: number[];
  runId: string;
}

export async function listIncidents(): Promise<{ rows: IncidentRow[]; quiet: { id: string; title: string }[]; failed: { id: string; title: string }[] }> {
  const index = readFixtureIndex();
  // Sequential on first touch would replay 8 scenarios one by one; in parallel they share the DB pool.
  const views = await Promise.all(
    index.scenarios.map(async (s) => {
      try {
        return { s, v: await runView(s.id) };
      } catch {
        return { s, v: null };
      }
    }),
  );

  const rows: IncidentRow[] = [];
  const quiet: { id: string; title: string }[] = [];
  const failed: { id: string; title: string }[] = [];
  for (const { s, v } of views) {
    if (!v) {
      failed.push({ id: s.id, title: s.title });
      continue;
    }
    const a = v.attribution;
    if (v.severity.severity === "NONE" || a.kind === "none") {
      quiet.push({ id: s.id, title: s.title });
      continue;
    }
    const e = v.health.edge;
    const status: IncidentRow["status"] =
      a.kind === "attributed"
        ? { label: "Fix awaiting approval", tone: "ok", key: "awaiting" }
        : a.kind === "external"
          ? { label: "Needs upstream owner", tone: "info", key: "owner" }
          : { label: "Needs human review", tone: "warn", key: "review" };

    let cause: IncidentRow["cause"] = null;
    if (a.cause) {
      cause =
        a.cause.changeEvent.kind === "revision"
          ? {
              kind: "object",
              objectKind: a.cause.objectKind,
              objectName: a.cause.objectName,
              field: a.cause.field,
              from: a.cause.previousValue,
              to: a.cause.currentValue,
              sha: a.cause.changeEvent.commitSha,
            }
          : { kind: "text", text: `${a.cause.objectKind}/${a.cause.objectName} · ${a.cause.changeEvent.description}` };
    } else if (a.externalUpstream) {
      cause = { kind: "text", text: `Outside the mesh: ${a.externalUpstream}` };
    } else if (a.missingEvidence.length) {
      cause = { kind: "text", text: `Undetermined: ${a.missingEvidence[0]}` };
    }

    const tier = e.firing ?? e.tiers[0];
    rows.push({
      id: s.id,
      title: v.run.title,
      summary: a.summary,
      severity: v.severity.severity,
      severityReason: v.severity.reason,
      status,
      cause,
      userErrorRate: e.measured.errorRate,
      userBad: e.measured.bad,
      userTotal: e.measured.total,
      rawErrorRate: e.raw.errorRate,
      burn: tier ? Math.max(tier.long.burn, 0) : 0,
      threshold: tier?.threshold ?? null,
      decision: e.decision,
      startedMs: a.onsetMs ?? v.run.windowStartMs,
      affected: v.blast.affectedServices.length,
      series: v.series.map((p) => (p.userTotal ? p.userBad / p.userTotal : 0)),
      runId: v.run.id,
    });
  }
  const order: Record<string, number> = { "SEV-1": 0, "SEV-2": 1, UNATTRIBUTED: 2, "SEV-3": 3, NONE: 4 };
  rows.sort((x, y) => order[x.severity] - order[y.severity] || y.burn - x.burn);
  return { rows, quiet, failed };
}
