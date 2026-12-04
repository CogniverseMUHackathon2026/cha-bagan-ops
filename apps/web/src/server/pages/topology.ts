// Topology page: the service directory and dependency graph from config, overlaid with the replay's
// per-service health and the blast radius roles (symptom / constrained / cause / subset).

import { edgeOf } from "@ops/core";
import { getCtx } from "../context";
import { requestsOf, runView } from "./data";

export type Role = "symptom" | "constrained" | "cause" | "subset";

export interface TopoNode {
  id: string;
  name: string;
  owner: string;
  edgePath: boolean;
  notes: string | null;
  calls: string[];
  calledBy: string[];
  health: { total: number; bad: number; errorRate: number; scope: "user-visible" | "internal" } | null;
  role: Role | null;
  roleReason: string | null;
  excludedReason: string | null;
  /**
   * On the failing path but no requests recorded at this hop: the calls failed at the caller's sidecar before
   * reaching it, so its traffic is only visible from the caller side (e.g. UO pool overflow at payments-api).
   */
  callerSide: { caller: string; attempts: number; failed: number; errorRate: number; flags: string[] } | null;
}

export interface LookAlike {
  a: string;
  b: string;
  why: string;
}

export interface TopologyView {
  scenarioId: string;
  title: string;
  nodes: TopoNode[];
  edges: { from: string; to: string }[];
  failing: { from: string; to: string; label: string } | null;
  symptomPath: { from: string; to: string } | null;
  lookAlikes: LookAlike[];
  unknownServices: string[];
  userVisible: { total: number; bad: number; errorRate: number };
  internal: { total: number; bad: number; errorRate: number };
  amplification: { attemptsPerFailed: number | null; load: number };
  subset: string | null;
  kind: string;
  defaultSelected: string;
}

function commonPrefix(a: string, b: string) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

export async function loadTopology(scenarioId: string): Promise<TopologyView | null> {
  const ctx = await getCtx();
  const [v, { config }] = await Promise.all([runView(scenarioId), ctx.config.current()]);
  if (!v) return null;

  const deps = config.dependencies;
  const calledBy = new Map<string, string[]>();
  for (const [from, tos] of Object.entries(deps)) for (const to of tos) calledBy.set(to, [...(calledBy.get(to) ?? []), from]);

  const healthOf = new Map<string, TopoNode["health"]>();
  for (const s of v.health.services) {
    const m = s.evaluation.measured;
    if (m.total) healthOf.set(s.id, { total: m.total, bad: m.bad, errorRate: m.errorRate, scope: "user-visible" });
  }
  // The edge gateway is where the user-visible indicator is measured: its health is the edge evaluation itself.
  const { gateway: edgeId, service: entryService } = edgeOf(config);
  const em = v.health.edge.measured;
  if (edgeId && !healthOf.has(edgeId) && em.total) healthOf.set(edgeId, { total: em.total, bad: em.bad, errorRate: em.errorRate, scope: "user-visible" });
  for (const s of v.health.internal) {
    if (s.counts.total) healthOf.set(s.id, { total: s.counts.total, bad: s.counts.bad, errorRate: s.counts.errorRate, scope: "internal" });
  }

  const roles = new Map(v.blast.affectedServices.map((a) => [a.service, a]));
  const excluded = new Map(v.blast.excludedServices.map((e) => [e.service, e.reason]));

  const nodes: TopoNode[] = config.services.map((s) => ({
    id: s.id,
    name: s.name,
    owner: s.owner,
    edgePath: s.edgePath,
    notes: s.notes ?? null,
    calls: deps[s.id] ?? [],
    calledBy: calledBy.get(s.id) ?? [],
    health: healthOf.get(s.id) ?? null,
    role: (roles.get(s.id)?.role as Role | undefined) ?? null,
    roleReason: roles.get(s.id)?.reason ?? null,
    excludedReason: excluded.get(s.id) ?? null,
    callerSide: null,
  }));

  const edges = Object.entries(deps).flatMap(([from, tos]) => tos.map((to) => ({ from, to })));

  const m = v.attribution.mechanism;
  const failing =
    m?.caller && m.upstream && edges.some((e) => e.from === m.caller && e.to === m.upstream)
      ? { from: m.caller, to: m.upstream, label: `${m.flags.length ? `${m.flags.join(" ")} · ` : ""}${m.mode.replace(/_/g, " ")}` }
      : null;
  // The upstream on the failing path often has no rows of its own (the caller's sidecar rejected the calls):
  // show it as on the failing path with the caller-side counts, never as "no traffic".
  const upstreamNode = failing ? nodes.find((n) => n.id === failing.to && !n.health) : undefined;
  if (upstreamNode && m?.caller) {
    const rows = await requestsOf(v.run.id);
    let attempts = 0;
    for (const r of rows) if (r.service === m.caller) attempts++;
    const failed = m.attempts;
    if (attempts > 0) upstreamNode.callerSide = { caller: m.caller, attempts, failed, errorRate: failed / attempts, flags: m.flags };
  }
  const symptom = nodes.find((n) => n.role === "symptom" || n.role === "subset")?.id ?? m?.caller ?? null;
  const symptomPath = symptom ? (edges.find((e) => e.to === symptom && e.from === edgeId) ?? null) : null;

  // Look-alikes: services whose ids share a long prefix but sit on different sides of the edge path.
  const lookAlikes: LookAlike[] = [];
  for (let i = 0; i < config.services.length; i++) {
    for (let j = i + 1; j < config.services.length; j++) {
      const a = config.services[i];
      const b = config.services[j];
      if (commonPrefix(a.id, b.id) >= 8 && a.edgePath !== b.edgePath) {
        const [on, off] = a.edgePath ? [a, b] : [b, a];
        lookAlikes.push({
          a: on.id,
          b: off.id,
          why: `${off.id} is not ${on.id}: it is ${off.notes ? off.notes.replace(/\.$/, "").toLowerCase() : "an internal service"}, off the edge request path. Its errors are never charged to the user-visible budget, and an id is never matched by a near name.`,
        });
      }
    }
  }

  const amp = v.blast.amplification;
  const subset = v.blast.subset ? `${v.blast.subset.kind.replace("_", " ")}: ${v.blast.subset.name}` : null;

  return {
    scenarioId,
    title: v.run.title,
    nodes,
    edges,
    failing,
    symptomPath,
    lookAlikes,
    unknownServices: v.health.unknownServices,
    userVisible: { total: v.blast.userVisible.total, bad: v.blast.userVisible.bad, errorRate: v.blast.userVisible.errorRate },
    internal: { total: v.blast.internal.total, bad: v.blast.internal.bad, errorRate: v.blast.internal.errorRate },
    amplification: { attemptsPerFailed: amp.attemptsPerFailedRequest, load: amp.loadAmplification },
    subset,
    kind: v.attribution.kind,
    defaultSelected: symptom ?? entryService,
  };
}
