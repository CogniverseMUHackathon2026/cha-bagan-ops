// Platform facts the attribution and impact steps rely on: workload readiness, GitOps ownership,
// active canaries and change records. Plain data, so it can come from fixtures, the DB or a live adapter.

export interface NotReadyPod {
  name: string;
  reason: string;
  lastTermination?: string;
}

export interface WorkloadState {
  desired: number;
  ready: number;
  restarts: number;
  names: string[];
  notReady: NotReadyPod[];
  canaryPods: string[];
}

export interface GitOpsFacts {
  controller: string;
  repository: string;
  selfHeal: boolean;
  reconcileIntervalSeconds?: number;
  managedPaths: string[];
  syncWindow: string | null;
}

export interface ActiveCanary {
  rollout: string;
  subset: string;
  weightPercent: number;
  version?: string;
}

export interface ChangeRecord {
  id: string;
  type: string;
  openedBy: string;
  openedAtMs?: number;
  status: string;
  summary?: string;
}

export interface PlatformFacts {
  workloads: Record<string, WorkloadState>;
  gitops: GitOpsFacts | null;
  activeCanaries: ActiveCanary[];
  changeRecords: ChangeRecord[];
}

export const EMPTY_FACTS: PlatformFacts = { workloads: {}, gitops: null, activeCanaries: [], changeRecords: [] };

const num = (v: unknown, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const str = (v: unknown, d = "") => (typeof v === "string" ? v : d);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Translate the snake_case `context` block of a scenario fixture (or stored run) into PlatformFacts. */
export function factsFromRawContext(raw: unknown): PlatformFacts {
  const ctx = rec(raw);
  const workloads: Record<string, WorkloadState> = {};
  for (const [svc, v] of Object.entries(rec(ctx.pods))) {
    const w = rec(v);
    workloads[svc] = {
      desired: num(w.desired),
      ready: num(w.ready),
      restarts: num(w.restarts),
      names: arr(w.names).map((x) => str(x)),
      notReady: arr(w.not_ready).map((p) => {
        const r = rec(p);
        return { name: str(r.name), reason: str(r.reason, "NotReady"), lastTermination: r.last_termination ? str(r.last_termination) : undefined };
      }),
      canaryPods: arr(w.canary).map((x) => str(x)),
    };
  }
  const g = ctx.gitops ? rec(ctx.gitops) : null;
  const gitops: GitOpsFacts | null = g
    ? {
        controller: str(g.controller, "unknown"),
        repository: str(g.repository),
        selfHeal: g.self_heal === true,
        reconcileIntervalSeconds: typeof g.reconcile_interval_seconds === "number" ? g.reconcile_interval_seconds : undefined,
        managedPaths: arr(g.managed_paths).map((x) => str(x)),
        syncWindow: g.sync_window ? str(g.sync_window) : null,
      }
    : null;
  return {
    workloads,
    gitops,
    activeCanaries: arr(ctx.active_canaries).map((c) => {
      const r = rec(c);
      return { rollout: str(r.rollout), subset: str(r.subset), weightPercent: num(r.weight_percent), version: r.version ? str(r.version) : undefined };
    }),
    changeRecords: arr(ctx.change_records).map((c) => {
      const r = rec(c);
      const opened = typeof r.opened_at === "string" ? Date.parse(r.opened_at) : NaN;
      return {
        id: str(r.id),
        type: str(r.type),
        openedBy: str(r.opened_by),
        openedAtMs: Number.isNaN(opened) ? undefined : opened,
        status: str(r.status),
        summary: r.summary ? str(r.summary) : undefined,
      };
    }),
  };
}
