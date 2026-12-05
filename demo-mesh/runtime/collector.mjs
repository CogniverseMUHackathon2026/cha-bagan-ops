// Telemetry collector: keeps the last 15 minutes of what the pods report (edge rows, spans, logs, metric points)
// and builds a snapshot of any window as a compact scenario document — the same format as the platform's
// fixtures (packages/adapters/src/fixtures/loadScenario.ts), so the platform ingests real traffic through the
// same parser it uses for replays.

import { EDGE, SERVICE_IDS } from "./topology.mjs";

const RETAIN_MS = 15 * 60_000;
const iso = (ms) => new Date(ms).toISOString();
const labelKey = (name, labels) =>
  `${name}\u0000${Object.keys(labels)
    .sort()
    .map((k) => `${k}=${labels[k]}`)
    .join(",")}`;

/**
 * context.gitops of a snapshot from the GitOps controller's state() (the fields attribution/facts.ts reads):
 * `sync_window` is null while open, else "closed: <reason>"; `auto_sync` is false while the controller is paused.
 */
export function gitopsContextOf(s) {
  const w = s.syncWindow ?? { open: true };
  return {
    controller: s.controller,
    repository: s.repositoryId,
    kind: s.kind,
    self_heal: s.selfHeal === true,
    auto_sync: s.paused !== true,
    reconcile_interval_seconds: s.reconcileIntervalSeconds,
    ...(s.lastReconcileAtMs ? { last_reconcile_at: iso(s.lastReconcileAtMs) } : {}),
    managed_paths: [...(s.managedPaths ?? [])],
    sync_window: w.open === false ? `closed${w.reason ? `: ${w.reason}` : ""}` : null,
    ...(w.open === false && w.opensAtMs ? { sync_window_opens_at: iso(w.opensAtMs) } : {}),
    branch: s.branch,
    revision: s.revision ?? null,
    ...(s.syncedAtMs ? { synced_at: iso(s.syncedAtMs) } : {}),
    health: s.health,
  };
}

export class Collector {
  constructor() {
    this.requests = [];
    this.spans = [];
    this.logs = [];
    /** key → { name, labels, agg, points: Map<second, value> } */
    this.series = new Map();
    this.firstTrafficMs = null;
    this.lastPrune = Date.now();
  }

  /** A {type:"tel"} batch from a pod. */
  ingest(batch) {
    for (const r of batch.requests ?? []) this.addEdgeRow(r);
    for (const s of batch.spans ?? []) this.spans.push(s);
    for (const l of batch.logs ?? []) this.addLog(l);
    for (const m of batch.metrics ?? []) this.addMetric(m);
    this.prune();
  }

  addEdgeRow(r) {
    this.requests.push(r);
    if (this.firstTrafficMs === null || r.tsMs < this.firstTrafficMs) this.firstTrafficMs = r.tsMs;
  }

  addLog(l) {
    this.logs.push({ ...l, traceId: l.traceId ?? null });
  }

  addMetric(m) {
    if (!m || typeof m.name !== "string" || !Number.isFinite(m.value)) return;
    const labels = m.labels ?? {};
    const key = labelKey(m.name, labels);
    let s = this.series.get(key);
    if (!s) {
      s = { name: m.name, labels: { ...labels }, agg: m.agg === "max" ? "max" : "sum", points: new Map() };
      this.series.set(key, s);
    }
    const sec = Math.floor((m.tsMs ?? Date.now()) / 1000);
    const prev = s.points.get(sec);
    s.points.set(sec, prev === undefined ? m.value : s.agg === "max" ? Math.max(prev, m.value) : prev + m.value);
  }

  prune(force = false) {
    const now = Date.now();
    if (!force && now - this.lastPrune < 10_000) return;
    this.lastPrune = now;
    const cut = now - RETAIN_MS;
    const keep = (arr) => arr.filter((x) => x.tsMs >= cut);
    this.requests = keep(this.requests);
    this.spans = keep(this.spans);
    this.logs = keep(this.logs);
    const cutSec = Math.floor(cut / 1000);
    for (const [k, s] of this.series) {
      for (const sec of s.points.keys()) if (sec < cutSec) s.points.delete(sec);
      if (s.points.size === 0) this.series.delete(k);
    }
  }

  /** Numbers for the status line, over the last `windowMs`. */
  stats(windowMs = 60_000) {
    const now = Date.now();
    const rows = this.requests.filter((r) => r.tsMs >= now - windowMs);
    const span = Math.max(1, Math.min(windowMs, now - (this.firstTrafficMs ?? now)) / 1000);
    const errors = rows.filter((r) => r.outcome === "error").length;
    const lat = rows.map((r) => r.latencyMs).sort((a, b) => a - b);
    const userRows = rows.filter((r) => r.attempt <= 1 && !r.meshRejected);
    const userErrors = userRows.filter((r) => r.outcome === "error").length;
    return {
      total: rows.length,
      rps: rows.length / span,
      errors,
      errorRate: rows.length ? errors / rows.length : 0,
      firstAttemptErrorRate: userRows.length ? userErrors / userRows.length : 0,
      p50: lat.length ? lat[Math.floor(lat.length * 0.5)] : null,
      p99: lat.length ? lat[Math.min(lat.length - 1, Math.floor(lat.length * 0.99))] : null,
    };
  }

  /**
   * The compact scenario document for [startMs, endMs].
   * @param {{ startMs: number, endMs: number, pods: Record<string, any>, revisions: any[], rps: number, windowSeconds: number,
   *           gitops?: ReturnType<import("./gitops-controller.mjs").GitOpsController["state"]> }} o
   */
  snapshot(o) {
    const { startMs, endMs } = o;
    const inWin = (t) => t >= startMs && t <= endMs;

    // ---- request observations (edge rows)
    const rows = this.requests.filter((r) => inWin(r.tsMs)).sort((a, b) => a.tsMs - b.tsMs);
    const requestRows = rows.map((r) => [
      Math.round(r.tsMs - startMs) / 1000,
      String(r.route ?? "/"),
      String(r.service ?? EDGE.service),
      r.outcome === "error" ? "error" : "success",
      Number(r.attempt ?? 1) || 1,
      r.isCanary === true,
      r.meshRejected === true,
      Math.max(0, Math.round(Number(r.latencyMs ?? 0))),
      r.statusCode ?? null,
      r.responseFlags || "-",
      r.requestId ?? null,
      r.merchantId ?? null,
      r.pod ?? null,
    ]);

    // ---- metric series
    const metrics = [];
    let mseq = 0;
    const push = (name, labels, value) =>
      metrics.push({ id: `MET-L${String(++mseq).padStart(4, "0")}`, name, labels, window_start: iso(startMs), window_end: iso(endMs), value });
    push("http_requests_total", { reporter: EDGE.gateway, service: EDGE.service, rollout: "stable" }, rows.length);
    const errGroups = new Map();
    for (const r of rows) {
      if (r.outcome !== "error") continue;
      const k = `${r.statusCode ?? 500}|${r.responseFlags || "-"}`;
      errGroups.set(k, (errGroups.get(k) ?? 0) + 1);
    }
    for (const [k, n] of errGroups) {
      const [status, flags] = k.split("|");
      push("http_requests_errors_total", { reporter: EDGE.gateway, service: EDGE.service, rollout: "stable", status, response_flags: flags }, n);
    }
    const s0 = Math.floor(startMs / 1000);
    const s1 = Math.floor(endMs / 1000);
    for (const s of this.series.values()) {
      let v = null;
      for (const [sec, x] of s.points) {
        if (sec < s0 || sec > s1) continue;
        v = v === null ? x : s.agg === "max" ? Math.max(v, x) : v + x;
      }
      if (v !== null) push(s.name, s.labels, v);
    }
    for (const svc of SERVICE_IDS) {
      const p = o.pods?.[svc];
      if (!p) continue;
      push("kube_deployment_status_replicas_ready", { deployment: svc, desired: String(p.desired ?? 1) }, p.ready ?? 0);
      if ((p.restarts ?? 0) > 0 || (p.ready ?? 0) < (p.desired ?? 1)) {
        for (const pod of p.names ?? []) {
          push("kube_pod_container_status_restarts_total", { pod, container: svc }, p.restarts ?? 0);
          push("kube_pod_status_ready", { pod }, (p.not_ready ?? []).some((n) => n.name === pod) ? 0 : 1);
        }
      }
    }

    // ---- log lines (cap 300): control-plane lines, then the first 100 + last 200 warnings/errors
    const win = this.logs.filter((l) => inWin(l.tsMs)).sort((a, b) => a.tsMs - b.tsMs);
    let control = win.filter((l) => l.service === "demo-mesh-sync" || l.service === "kubelet");
    if (control.length > 100) control = control.slice(-100);
    const problems = win.filter((l) => l.service !== "demo-mesh-sync" && l.service !== "kubelet" && l.level !== "info");
    const room = 300 - control.length;
    const head = problems.slice(0, Math.min(100, Math.floor(room / 3)));
    const tail = problems.slice(head.length).slice(-(room - head.length));
    const chosen = [...new Set([...control, ...head, ...tail])].sort((a, b) => a.tsMs - b.tsMs);
    const logLines = chosen.map((l, i) => ({
      id: `LOG-L${String(i + 1).padStart(4, "0")}`,
      timestamp: iso(l.tsMs),
      service: l.service,
      level: l.level,
      message: String(l.message),
      ...(l.traceId ? { trace_id: l.traceId } : {}),
    }));

    // ---- trace spans: tail sampling over whole traces (cap 400 spans)
    const traces = new Map();
    for (const s of this.spans) {
      if (!inWin(s.tsMs)) continue;
      let t = traces.get(s.traceId);
      if (!t) traces.set(s.traceId, (t = { id: s.traceId, start: s.tsMs, spans: [], bad: false }));
      t.spans.push(s);
      t.start = Math.min(t.start, s.tsMs);
      if ((s.statusCode ?? 0) >= 429 || (s.durationMs ?? 0) > 1000) t.bad = true;
    }
    const all = [...traces.values()].sort((a, b) => a.start - b.start);
    const bad = all.filter((t) => t.bad);
    const good = all.filter((t) => !t.bad);
    const pickBad = [...new Set([...bad.slice(0, 10), ...bad.slice(-30)])];
    const pickGood = [];
    const step = Math.max(1, Math.floor(good.length / 10));
    for (let i = 0; i < good.length && pickGood.length < 10; i += step) pickGood.push(good[i]);
    const keptSpans = [];
    for (const t of [...pickBad, ...pickGood]) {
      if (keptSpans.length + t.spans.length > 400) continue;
      keptSpans.push(...t.spans.sort((a, b) => a.tsMs - b.tsMs));
    }
    const traceSpans = keptSpans.map((s, i) => ({
      id: `SPN-L${String(i + 1).padStart(4, "0")}`,
      trace_id: s.traceId,
      span_id: s.spanId,
      parent_span_id: s.parentSpanId ?? null,
      service: s.service,
      span_kind: s.kind,
      status_code: s.statusCode ?? null,
      attributes: { ...(s.attributes ?? {}), ...(s.durationMs !== undefined ? { duration_ms: Math.round(s.durationMs) } : {}) },
    }));

    // ---- config revisions (last 2 h, max 200)
    const revisions = (o.revisions ?? [])
      .filter((r) => r.syncedAtMs >= endMs - 2 * 3600_000 && r.syncedAtMs <= endMs)
      .slice(-200)
      .map((r) => ({
        id: r.id,
        source: r.source,
        repository: r.repository,
        path: r.path,
        object_kind: r.objectKind,
        object_name: r.objectName,
        field: r.field,
        previous_value: r.previousValue,
        current_value: r.currentValue,
        commit_sha: r.commitSha,
        author: r.author,
        author_kind: r.authorKind,
        ...(r.mergedBy ? { merged_by: r.mergedBy } : {}),
        committed_at: iso(r.committedAtMs),
        ...(r.mergedAtMs !== undefined ? { merged_at: iso(r.mergedAtMs) } : {}),
        synced_at: iso(r.syncedAtMs),
        message: r.message,
        is_emergency: r.isEmergency === true,
      }));

    return {
      scenario: {
        id: "LIVE",
        title: "Live demo mesh",
        description: `Real traffic through the demo mesh (${SERVICE_IDS.length} services), ${iso(startMs)} to ${iso(endMs)}: measured, not generated.`,
      },
      generator: { script: "demo-mesh/runtime/collector.mjs", reading: "live snapshot" },
      window: { start: iso(startMs), end: iso(endMs), requests_per_second: o.rps },
      evaluation_time: iso(endMs),
      request_observations: {
        columns: ["timestamp", "route", "service", "outcome", "attempt_number", "is_canary", "mesh_rejected", "latency_ms", "status_code", "response_flags", "request_id", "merchant_id", "pod"],
        rows: requestRows,
      },
      metric_series: metrics,
      log_lines: logLines,
      trace_spans: traceSpans,
      config_revisions: revisions,
      context: {
        pods: o.pods ?? {},
        // GitOps mode: the real controller's state (runtime/gitops-controller.mjs state()); otherwise the working-tree default.
        gitops: o.gitops
          ? gitopsContextOf(o.gitops)
          : {
              controller: "demo-mesh-sync",
              repository: "demo-mesh/mesh",
              self_heal: false,
              managed_paths: ["destinationrules", "virtualservices", "envoyfilters", "configmaps"],
              sync_window: null,
            },
        change_records: [],
        change_sources: o.gitops
          ? [
              { source: "git", repository: o.gitops.repositoryId, reachable: o.gitops.reachable !== false },
              { source: "git", repository: "demo-mesh/services", reachable: true },
              { source: "k8s_audit", cluster: "demo-mesh-local", reachable: true },
              { source: "gitops", controller: o.gitops.controller, repository: o.gitops.repositoryId, reachable: true },
            ]
          : [
              { source: "git", repository: "demo-mesh/mesh", reachable: true },
              { source: "git", repository: "demo-mesh/services", reachable: true },
              { source: "k8s_audit", cluster: "demo-mesh-local", reachable: true },
            ],
        live: { feed: "LIVE", publisher: "demo-mesh", rps: o.rps, windowSeconds: o.windowSeconds },
      },
    };
  }
}
