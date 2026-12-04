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
  /** R11 (optional): controller family, inferred from the name when not declared ("flux" reconciles on an interval). */
  kind?: "argocd" | "flux" | "unknown";
  /** R11 (optional): Argo CD automated sync on/off (Flux always reconciles on its interval). */
  autoSync?: boolean;
  /** R11 (optional): when the controller last applied Git to the cluster. */
  lastReconcileAtMs?: number;
  /** R11 (optional): when a closed sync window next opens. */
  syncWindowOpensAtMs?: number;
}

/** R10 variants (optional): declared data-plane facts; telemetry wins when it says otherwise. */
export interface MeshFacts {
  dataPlane?: "sidecar" | "ambient";
  /** service → waypoint proxy name (ambient). */
  waypoints?: Record<string, string>;
  /** service → upstream protocol ("HTTP/1.1", "HTTP/2", "gRPC"). */
  protocols?: Record<string, string>;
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
  /** Part II (optional): every change source the platform searched, with reachability. */
  changeSources?: ChangeSourceInfo[];
  /** Part II (optional): telemetry pipeline facts that create blind spots. */
  telemetry?: TelemetryFacts;
  /** Part II (optional): Git history integrity (force-push / rewritten commits). */
  gitHistory?: GitHistoryFacts;
  /** Part II (optional): values observed in the live cluster, compared with Git. */
  liveState?: LiveValue[];
  /** Part II (optional): metric scrape gaps. */
  scrapeGaps?: ScrapeGapFact[];
  /** Part II (optional): a remediation already applied in this incident. */
  remediation?: AppliedRemediationFact | null;
  /** Part II (optional): route retry policy in force. */
  retryPolicy?: { route: string; retryOn: string; maxRetries: number } | null;
  /** Part II (optional): threshold latency SLO for this service. */
  latencySlo?: { thresholdMs: number; objective: number } | null;
  /** Part II (optional): services outside the platform configuration (scenario O). */
  extraServices?: ExtraServiceFact[];
  /** R10 variants (optional): data plane, waypoints and upstream protocols. */
  mesh?: MeshFacts;
}

export interface ChangeSourceInfo {
  source: string;
  /** Repository, controller, cluster or service name. */
  name: string;
  reachable: boolean | null;
}

export interface TelemetryFacts {
  traceSamplingRate?: number;
  errorTracesKept?: number;
  tailSampling?: boolean;
  envoyClusterStats?: string;
  accessLogFormat?: string;
}

export interface GitHistoryFacts {
  repository: string;
  forcePushDetected: boolean;
  forcePushAtMs?: number;
  ref?: string;
  unreachableCommits?: number;
}

export interface LiveValue {
  /** "Kind/name" */
  object: string;
  field: string;
  value: string;
}

export interface ScrapeGapFact {
  job: string;
  fromMs: number;
  toMs: number;
}

export interface AppliedRemediationFact {
  action: string;
  appliedAtMs?: number;
  causeRemoved?: boolean;
}

export interface ExtraServiceFact {
  id: string;
  owner: string;
  edgePath: boolean;
  dependsOn: string[];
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
        ...gitopsExtras(g),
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
    ...partTwoFacts(ctx),
  };
}

const time = (v: unknown): number | undefined => {
  if (typeof v !== "string") return undefined;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? undefined : ms;
};

function gitopsExtras(g: Record<string, unknown>): Partial<GitOpsFacts> {
  const out: Partial<GitOpsFacts> = {};
  const controller = str(g.controller);
  const declared = str(g.kind).toLowerCase();
  if (declared === "flux" || declared === "argocd") out.kind = declared;
  else if (/flux|kustomize-controller|helm-controller/i.test(controller)) out.kind = "flux";
  else if (/argo/i.test(controller)) out.kind = "argocd";
  if (typeof g.auto_sync === "boolean") out.autoSync = g.auto_sync;
  const last = typeof g.last_reconcile_at === "string" ? Date.parse(g.last_reconcile_at) : NaN;
  if (!Number.isNaN(last)) out.lastReconcileAtMs = last;
  const opens = typeof g.sync_window_opens_at === "string" ? Date.parse(g.sync_window_opens_at) : NaN;
  if (!Number.isNaN(opens)) out.syncWindowOpensAtMs = opens;
  return out;
}

/** Optional Part II context blocks; a key is only present when the fixture/run carries it. */
function partTwoFacts(ctx: Record<string, unknown>): Partial<PlatformFacts> {
  const out: Partial<PlatformFacts> = {};
  if (Array.isArray(ctx.change_sources)) {
    out.changeSources = ctx.change_sources.map((x) => {
      const r = rec(x);
      return {
        source: str(r.source, "unknown"),
        name: str(r.repository ?? r.controller ?? r.cluster ?? r.service ?? r.name, str(r.source)),
        reachable: typeof r.reachable === "boolean" ? r.reachable : null,
      };
    });
  }
  if (ctx.telemetry && typeof ctx.telemetry === "object") {
    const t = rec(ctx.telemetry);
    out.telemetry = {
      traceSamplingRate: typeof t.trace_sampling_rate === "number" ? t.trace_sampling_rate : undefined,
      errorTracesKept: typeof t.error_traces_kept === "number" ? t.error_traces_kept : undefined,
      tailSampling: typeof t.tail_sampling === "boolean" ? t.tail_sampling : undefined,
      envoyClusterStats: typeof t.envoy_cluster_stats === "string" ? t.envoy_cluster_stats : undefined,
      accessLogFormat: typeof t.access_log_format === "string" ? t.access_log_format : undefined,
    };
  }
  if (ctx.git && typeof ctx.git === "object") {
    const g = rec(ctx.git);
    out.gitHistory = {
      repository: str(g.repository),
      forcePushDetected: g.force_push_detected === true,
      forcePushAtMs: time(g.force_push_at),
      ref: typeof g.ref === "string" ? g.ref : undefined,
      unreachableCommits: typeof g.unreachable_commits === "number" ? g.unreachable_commits : undefined,
    };
  }
  if (ctx.live_state && typeof ctx.live_state === "object") {
    out.liveState = [];
    for (const [object, fields] of Object.entries(rec(ctx.live_state))) {
      for (const [field, value] of Object.entries(rec(fields))) out.liveState.push({ object, field, value: String(value) });
    }
  }
  if (Array.isArray(ctx.scrape_gaps)) {
    out.scrapeGaps = ctx.scrape_gaps
      .map((x) => {
        const r = rec(x);
        return { job: str(r.job), fromMs: time(r.from) ?? NaN, toMs: time(r.to) ?? NaN };
      })
      .filter((g) => Number.isFinite(g.fromMs) && Number.isFinite(g.toMs));
  }
  if (ctx.remediation && typeof ctx.remediation === "object") {
    const r = rec(ctx.remediation);
    out.remediation = { action: str(r.action), appliedAtMs: time(r.applied_at), causeRemoved: typeof r.cause_removed === "boolean" ? r.cause_removed : undefined };
  }
  if (ctx.retry_policy && typeof ctx.retry_policy === "object") {
    const r = rec(ctx.retry_policy);
    out.retryPolicy = { route: str(r.route), retryOn: str(r.retry_on), maxRetries: num(r.max_retries) };
  }
  if (ctx.latency_slo && typeof ctx.latency_slo === "object") {
    const r = rec(ctx.latency_slo);
    if (typeof r.threshold_ms === "number" && typeof r.objective === "number") out.latencySlo = { thresholdMs: r.threshold_ms, objective: r.objective };
  }
  if (ctx.mesh && typeof ctx.mesh === "object") {
    const m = rec(ctx.mesh);
    const dp = str(m.data_plane);
    const map = (v: unknown) => Object.fromEntries(Object.entries(rec(v)).map(([k, x]) => [k, String(x)]));
    out.mesh = {
      dataPlane: dp === "ambient" || dp === "sidecar" ? dp : undefined,
      waypoints: m.waypoints ? map(m.waypoints) : undefined,
      protocols: m.protocols ? map(m.protocols) : undefined,
    };
  }
  if (Array.isArray(ctx.extra_services)) {
    out.extraServices = ctx.extra_services.map((x) => {
      const r = rec(x);
      return { id: str(r.id), owner: str(r.owner, "unknown"), edgePath: r.edge_path === true, dependsOn: arr(r.depends_on).map((d) => str(d)) };
    });
  }
  return out;
}
