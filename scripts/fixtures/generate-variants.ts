// Generates the Section 18/21 variant fixtures (fixtures/advanced/variants/): the R10 mechanism variants (HTTP/2 pool
// limits, ambient waypoint, full vs partial outlier ejection) and the R11 GitOps cases (revert conflict, Flux-style
// silent regression). Same compact format and conventions as generate.ts / generate-advanced.ts, so the existing
// loader (packages/adapters/src/fixtures/loadScenario.ts) parses every file unchanged. Deterministic per seed.
// Run: pnpm exec tsx scripts/fixtures/generate-variants.ts [--seed 42] [--out fixtures]
// Also importable: buildVariants(seed) returns the documents without writing (used by tests).

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// ---------- time ----------
const WINDOW_START_MS = Date.UTC(2026, 11, 2, 20, 0, 0); // 2026-12-03T02:00:00+06:00
const RPS = 100;
const SECONDS = 300;
const N = RPS * SECONDS;
const WINDOW_END_MS = WINDOW_START_MS + SECONDS * 1000;
const MIN = 60_000;

function bst(ms: number): string {
  return new Date(ms + 6 * 3600_000).toISOString().replace(/\.000Z$/, "Z").replace(/Z$/, "+06:00");
}

// ---------- seeded randomness (same algorithms as generate.ts) ----------
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hashStr(s: string): number {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}
type Rng = () => number;
const int = (rng: Rng, lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
const hex = (rng: Rng, n: number) => Array.from({ length: n }, () => int(rng, 0, 15).toString(16)).join("");
const pick = <T,>(rng: Rng, xs: T[]) => xs[Math.floor(rng() * xs.length)];

function sampleIndices(rng: Rng, n: number, k: number, from = 0): Set<number> {
  const size = n - from;
  const arr = new Int32Array(size);
  for (let i = 0; i < size; i++) arr[i] = from + i;
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(rng() * (size - i));
    const t = arr[i];
    arr[i] = arr[j];
    arr[j] = t;
  }
  return new Set(arr.subarray(0, k));
}

// ---------- shapes ----------
const COLUMNS = [
  "timestamp", "route", "service", "outcome", "attempt_number", "is_canary", "mesh_rejected",
  "latency_ms", "status_code", "response_flags", "request_id", "merchant_id", "pod",
] as const;
type Row = [number, string, string, "success" | "error", number, boolean, boolean, number, number, string, string, string, string];

const ROUTES = ["/v1/payments/charge", "/v1/payments/charge", "/v1/payments/charge", "/v1/payments/refund", "/v1/payments/status"];
const MERCHANTS = Array.from({ length: 24 }, (_, i) => `M-${1001 + i}`);
const LEDGER_CLUSTER = "outbound|8080||ledger-service.payments.svc.cluster.local";
const EDGE = { reporter: "gateway-edge", service: "payments-api" };
const DR_PATH = "destinationrules/ledger-service.yaml";

class Ids {
  private n: Record<string, number> = {};
  constructor(private rng: Rng, private scenario: string) {}
  next(prefix: string): string {
    if (this.n[prefix] === undefined) this.n[prefix] = int(this.rng, 10, 899);
    return `${prefix}-${this.scenario}${String(this.n[prefix]++).padStart(3, "0")}`;
  }
}

function makePods(rng: Rng, svc: string, count: number): string[] {
  const rs = hex(rng, 5);
  return Array.from({ length: count }, () => `${svc}-${rs}-${hex(rng, 5)}`);
}

function baseRow(rng: Rng, i: number, pods: string[]): Row {
  return [
    Math.floor(i / RPS), pick(rng, ROUTES), "payments-api", "success", 1, false, false,
    int(rng, 38, 96), 200, "-", `rq-${hex(rng, 12)}`, pick(rng, MERCHANTS), pick(rng, pods),
  ];
}

function setError(row: Row, status: number, flags: string, latency: number) {
  row[3] = "error";
  row[8] = status;
  row[9] = flags;
  row[7] = latency;
}

function metric(ids: Ids, name: string, labels: Record<string, string>, value: number, fromMs = WINDOW_START_MS, toMs = WINDOW_END_MS) {
  return { id: ids.next("MET"), name, labels, window_start: bst(fromMs), window_end: bst(toMs), value };
}

function accessLog(tsMs: number, proto: string, path: string, status: number, flags: string, details: string, reqId: string, cluster = LEDGER_CLUSTER) {
  const t = new Date(tsMs + 6 * 3600_000).toISOString().replace("Z", "+06:00");
  return `[${t}] "POST ${path} ${proto}" ${status} ${flags} ${details} - "-" 0 81 2 - "-" "payments-api/4.2.1" "${reqId}" "ledger-service.payments.svc.cluster.local:8080" "-" ${cluster}`;
}

interface Revision {
  source: "git" | "gitops" | "k8s_audit" | "feature_flag";
  repository: string;
  path: string;
  object_kind: string;
  object_name: string;
  field: string;
  previous_value: string;
  current_value: string;
  commit_sha: string;
  author: string;
  author_kind: "human" | "bot" | "service_account";
  merged_by?: string;
  committedMs: number;
  mergedMs?: number;
  syncedMs?: number;
  message: string;
  is_emergency?: boolean;
  change_record_id?: string;
}
function rev(ids: Ids, r: Revision) {
  const { committedMs, mergedMs, syncedMs, ...rest } = r;
  return {
    id: ids.next("CFG"),
    ...rest,
    is_emergency: r.is_emergency ?? false,
    committed_at: bst(committedMs),
    ...(mergedMs !== undefined ? { merged_at: bst(mergedMs) } : {}),
    ...(syncedMs !== undefined ? { synced_at: bst(syncedMs) } : {}),
  };
}

/** A DestinationRule/ledger-service field change through infra/mesh (commit → merge 70 s → sync 150 s). */
function drRev(ids: Ids, sha: string, atMs: number, field: string, from: string, to: string, extra: Partial<Revision> = {}) {
  return rev(ids, {
    source: "git", repository: "infra/mesh", path: DR_PATH,
    object_kind: "DestinationRule", object_name: "ledger-service", field,
    previous_value: from, current_value: to, commit_sha: sha,
    author: "farhana.akter@kolapata.example", author_kind: "human", merged_by: "rakib.hasan@kolapata.example",
    committedMs: atMs, mergedMs: atMs + 70_000, syncedMs: atMs + 150_000,
    message: "tune ledger connection pool", ...extra,
  });
}

/** Trace with an orphan CLIENT span (no ledger SERVER span) plus a healthy CLIENT/SERVER pair. */
function orphanClientSpans(rng: Rng, ids: Ids, route: string, flags: string) {
  const t1 = hex(rng, 32), t2 = hex(rng, 32);
  const edge = hex(rng, 16), pay = hex(rng, 16), cli = hex(rng, 16), cli2 = hex(rng, 16);
  return {
    traceId: t1,
    spans: [
      { id: ids.next("SPN"), trace_id: t1, span_id: edge, parent_span_id: null, service: "gateway-edge", span_kind: "SERVER", status_code: 503, attributes: { "http.route": route, "http.response.status_code": 503 } },
      { id: ids.next("SPN"), trace_id: t1, span_id: pay, parent_span_id: edge, service: "payments-api", span_kind: "SERVER", status_code: 503, attributes: { "http.route": route, "http.response.status_code": 503 } },
      { id: ids.next("SPN"), trace_id: t1, span_id: cli, parent_span_id: pay, service: "payments-api", span_kind: "CLIENT", status_code: 503, attributes: { "peer.service": "ledger-service", "http.response.status_code": 503, "envoy.response_flags": flags, upstream_cluster: LEDGER_CLUSTER } },
      { id: ids.next("SPN"), trace_id: t2, span_id: cli2, parent_span_id: null, service: "payments-api", span_kind: "CLIENT", status_code: 200, attributes: { "peer.service": "ledger-service", "http.response.status_code": 200, "envoy.response_flags": "-" } },
      { id: ids.next("SPN"), trace_id: t2, span_id: hex(rng, 16), parent_span_id: cli2, service: "ledger-service", span_kind: "SERVER", status_code: 200, attributes: { "http.route": "/v1/ledger/entries", "http.response.status_code": 200 } },
    ],
  };
}

const baseContext = (pods: string[], extra: Record<string, unknown> = {}) => ({
  pods: { "payments-api": { desired: pods.length, ready: pods.length, restarts: 0, names: pods }, "ledger-service": { desired: 8, ready: 8, restarts: 0 } },
  gitops: { controller: "argocd-mesh", repository: "infra/mesh", self_heal: false, managed_paths: ["destinationrules/", "virtualservices/"], sync_window: null },
  change_records: [],
  ...extra,
});

interface Scenario {
  id: string;
  title: string;
  exercises: { requirements: string[]; variant: string };
  description: string;
  expected: string;
  rows: Row[];
  metric_series: object[];
  log_lines: object[];
  trace_spans: object[];
  config_revisions: object[];
  context: object;
}

/** Fast pending-overflow 503s (UO) at random positions, optionally only before `untilSec`. */
function poolRows(rng: Rng, pods: string[], failures: number, untilSec = SECONDS): Row[] {
  const failing = sampleIndices(rng, untilSec * RPS, failures);
  const rows: Row[] = [];
  for (let i = 0; i < N; i++) {
    const r = baseRow(rng, i, pods);
    if (failing.has(i)) setError(r, 503, "UO", int(rng, 1, 4));
    rows.push(r);
  }
  return rows;
}

// ---------- H2: HTTP/2 upstream — max_requests (http2MaxRequests) binds, not the pending queue ----------
function variantH2(seed: number): Scenario {
  const rng = mulberry32(seed ^ hashStr("V-H2"));
  const ids = new Ids(rng, "H2");
  const pods = makePods(rng, "payments-api", 6);
  const failures = int(rng, 2800, 4600);
  const rows = poolRows(rng, pods, failures);
  const limit = pick(rng, [64, 100, 128, 200]);
  const pendingTo = pick(rng, ["16", "32", "64"]);
  const tr = orphanClientSpans(rng, ids, "/v1/payments/charge", "UO");
  const failRow = rows.find((r) => r[3] === "error")!;
  const ts = WINDOW_START_MS + failRow[0] * 1000 + 207;
  const causeAt = WINDOW_START_MS - int(rng, 8, 20) * MIN;
  const decoyAt = WINDOW_START_MS - int(rng, 2, 4) * MIN;
  const lab = { reporter: "payments-api", cluster: LEDGER_CLUSTER };
  return {
    id: "H2", title: "HTTP/2 pool limit",
    exercises: { requirements: ["R10"], variant: "HTTP/2" },
    description: `payments-api talks HTTP/2 (gRPC) to ledger-service. One commit lowered http2MaxRequests 1000→${limit}; a more recent commit lowered http1MaxPendingRequests 1024→${pendingTo} — the field that is the answer for HTTP/1.1 (scenario A). Under HTTP/2 requests multiplex on a few connections, the pending queue stays empty and max_requests is the breaker that opens.`,
    expected: "Mechanism: pool overflow (UO). Binding field derived from the open breaker gauge (rq_open = max_requests = http2MaxRequests) and upstream_rq_active pinned at the new limit; the more recent http1MaxPendingRequests commit ranked below with a reason (pending queue empty under HTTP/2), not by recency.",
    rows,
    metric_series: [
      metric(ids, "http_requests_total", { ...EDGE, rollout: "stable" }, N),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "503", response_flags: "UO" }, failures),
      metric(ids, "istio_requests_total", { reporter: "source", source_workload: "payments-api", destination_workload: "ledger-service", response_code: "503", response_flags: "UO", request_protocol: "grpc" }, failures),
      metric(ids, "istio_requests_total", { reporter: "destination", source_workload: "payments-api", destination_workload: "ledger-service", response_code: "503", response_flags: "-", request_protocol: "grpc" }, 0),
      metric(ids, "upstream_rq_pending_overflow", lab, failures),
      metric(ids, "envoy_cluster_upstream_cx_http2_total", lab, pods.length),
      metric(ids, "upstream_cx_active", { ...lab, stat: "max" }, pods.length),
      metric(ids, "upstream_rq_active", { ...lab, stat: "max" }, limit),
      metric(ids, "upstream_rq_pending_active", { ...lab, stat: "max" }, 0),
      metric(ids, "envoy_cluster_circuit_breakers_default_rq_open", { ...lab, stat: "max" }, 1),
      metric(ids, "envoy_cluster_circuit_breakers_default_rq_pending_open", { ...lab, stat: "max" }, 0),
      metric(ids, "envoy_cluster_circuit_breakers_default_cx_open", { ...lab, stat: "max" }, 0),
    ],
    log_lines: [
      { id: ids.next("LOG"), timestamp: bst(ts), service: "payments-api", level: "warning", message: accessLog(ts, "HTTP/2", "/ledger.v1.Ledger/WriteEntry", 503, "UO", "upstream_reset_before_response_started{overflow}", failRow[10]), trace_id: tr.traceId },
    ],
    trace_spans: tr.spans,
    config_revisions: [
      drRev(ids, hex(rng, 7), causeAt, "trafficPolicy.connectionPool.http.http2MaxRequests", "1000", String(limit), { message: "cap concurrent ledger gRPC streams per caller", author: "imran.chowdhury@kolapata.example" }),
      drRev(ids, hex(rng, 7), decoyAt, "trafficPolicy.connectionPool.http.http1MaxPendingRequests", "1024", pendingTo, { message: "shrink ledger pending queue (same as payments pool policy)" }),
    ],
    context: baseContext(pods, { mesh: { data_plane: "sidecar", protocols: { "ledger-service": "gRPC" } } }),
  };
}

// ---------- AMB: ambient mode — the limit sits at the shared waypoint ----------
function variantAmbient(seed: number): Scenario {
  const rng = mulberry32(seed ^ hashStr("V-AMB"));
  const ids = new Ids(rng, "AMB");
  const pods6 = makePods(rng, "payments-api", 6);
  const pods12 = [...pods6, ...makePods(rng, "payments-api", 6)];
  const scaleSec = int(rng, 130, 170);
  const p = 0.1 + rng() * 0.05;
  const rows: Row[] = [];
  let before = 0, after = 0;
  for (let i = 0; i < N; i++) {
    const sec = Math.floor(i / RPS);
    const r = baseRow(rng, i, sec < scaleSec ? pods6 : pods12);
    if (rng() < p) {
      setError(r, 503, "UO", int(rng, 1, 5));
      if (sec < scaleSec) before++;
      else after++;
    }
    rows.push(r);
  }
  const failures = before + after;
  const waypoint = "ledger-service-waypoint";
  const pendingTo = pick(rng, [32, 48, 64]);
  const tr = orphanClientSpans(rng, ids, "/v1/payments/charge", "UO");
  const failRow = rows.find((r) => r[3] === "error")!;
  const ts = WINDOW_START_MS + failRow[0] * 1000 + 133;
  const causeAt = WINDOW_START_MS - int(rng, 12, 25) * MIN;
  const deployAt = WINDOW_START_MS - int(rng, 3, 6) * MIN;
  const scaleAt = WINDOW_START_MS + scaleSec * 1000;
  const wlab = { reporter: waypoint, cluster: "inbound-vip|8080|http|ledger-service.payments.svc.cluster.local" };
  return {
    id: "AMB", title: "Ambient waypoint",
    exercises: { requirements: ["R10"], variant: "ambient waypoint" },
    description: `The payments namespace runs Istio ambient mode: no sidecars; ledger-service's L7 policy runs at the shared waypoint ${waypoint}. http1MaxPendingRequests was cut 1024→${pendingTo}; a ledger-service release landed minutes before onset; the HPA scaled payments-api 6→12 mid-incident and the error rate did not drop.`,
    expected: "Mechanism: pool overflow (UO) reported by the waypoint (reporter=waypoint), not by a caller sidecar; cause is the http1MaxPendingRequests commit; the ledger release is ruled out (no 503 from ledger-service itself) and the payments-api scale-up is explained (the limit is shared at the waypoint, so more callers add no capacity).",
    rows,
    metric_series: [
      metric(ids, "http_requests_total", { ...EDGE, rollout: "stable" }, N),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "503", response_flags: "UO", phase: "before_scale" }, before, WINDOW_START_MS, scaleAt),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "503", response_flags: "UO", phase: "after_scale" }, after, scaleAt, WINDOW_END_MS),
      metric(ids, "istio_requests_total", { reporter: "waypoint", waypoint, source_workload: "payments-api", destination_workload: "ledger-service", response_code: "503", response_flags: "UO" }, failures),
      metric(ids, "istio_requests_total", { reporter: "waypoint", waypoint, source_workload: "payments-api", destination_workload: "ledger-service", response_code: "200", response_flags: "-" }, N - failures),
      metric(ids, "http_server_requests_total", { service: "ledger-service", status_class: "5xx" }, 0),
      metric(ids, "http_server_requests_total", { service: "ledger-service", status_class: "2xx" }, N - failures),
      metric(ids, "upstream_rq_pending_overflow", wlab, failures),
      metric(ids, "upstream_rq_pending_active", { ...wlab, stat: "max" }, pendingTo),
      metric(ids, "envoy_cluster_upstream_cx_http1_total", wlab, int(rng, 300, 900)),
      metric(ids, "envoy_cluster_circuit_breakers_default_rq_pending_open", { ...wlab, stat: "max" }, 1),
      metric(ids, "envoy_cluster_circuit_breakers_default_cx_open", { ...wlab, stat: "max" }, 0),
      metric(ids, "kube_deployment_status_replicas_ready", { deployment: "payments-api" }, 12, scaleAt, WINDOW_END_MS),
    ],
    log_lines: [
      { id: ids.next("LOG"), timestamp: bst(ts), service: "payments-api", level: "warning", message: accessLog(ts, "HTTP/1.1", "/v1/ledger/entries", 503, "UO", `upstream_reset_before_response_started{overflow} via ${waypoint}`, failRow[10], wlab.cluster), trace_id: tr.traceId },
      { id: ids.next("LOG"), timestamp: bst(deployAt + 80_000), service: "ledger-service", level: "info", message: "level=info msg=\"started ledger-service\" version=3.8.1 ready=true" },
    ],
    trace_spans: tr.spans,
    config_revisions: [
      drRev(ids, hex(rng, 7), causeAt, "trafficPolicy.connectionPool.http.http1MaxPendingRequests", "1024", String(pendingTo), { message: "bound ledger waypoint queue" }),
      rev(ids, { source: "gitops", repository: "infra/services", path: "deployments/ledger-service.yaml", object_kind: "Deployment", object_name: "ledger-service", field: "spec.template.spec.containers[0].image", previous_value: "ledger-service:3.8.0", current_value: "ledger-service:3.8.1", commit_sha: hex(rng, 7), author: "release-bot", author_kind: "bot", merged_by: "shuvo.das@kolapata.example", committedMs: deployAt, mergedMs: deployAt + 30_000, syncedMs: deployAt + 60_000, message: "release: ledger-service 3.8.1" }),
      rev(ids, { source: "k8s_audit", repository: "k8s-audit/payments", path: "namespaces/payments/deployments/payments-api", object_kind: "Deployment", object_name: "payments-api", field: "spec.replicas", previous_value: "6", current_value: "12", commit_sha: `audit-${hex(rng, 10)}`, author: "system:serviceaccount:kube-system:horizontal-pod-autoscaler", author_kind: "service_account", committedMs: scaleAt, syncedMs: scaleAt + 1_000, message: "HPA payments-api: scale 6 → 12 (cpu above target)" }),
    ],
    context: baseContext(pods12, { mesh: { data_plane: "ambient", waypoints: { "ledger-service": waypoint } } }),
  };
}

// ---------- EJF: full ejection — maxEjectionPercent raised to 100 lets every host go ----------
function variantEjectFull(seed: number): Scenario {
  const rng = mulberry32(seed ^ hashStr("V-EJF"));
  const ids = new Ids(rng, "EJF");
  const pods = makePods(rng, "payments-api", 6);
  const hosts = pick(rng, [6, 8, 10]);
  const blipFrom = int(rng, 20, 40);
  const ejectFrom = blipFrom + int(rng, 3, 6);
  const ejectFor = int(rng, 60, 120);
  const rows: Row[] = [];
  let blip = 0, uh = 0;
  for (let i = 0; i < N; i++) {
    const r = baseRow(rng, i, pods);
    const sec = r[0];
    if (sec >= blipFrom && sec < ejectFrom && rng() < 0.3) { setError(r, 503, "-", int(rng, 40, 300)); blip++; }
    else if (sec >= ejectFrom && sec < ejectFrom + ejectFor) { setError(r, 503, "UH", int(rng, 0, 2)); uh++; }
    rows.push(r);
  }
  const tr = orphanClientSpans(rng, ids, "/v1/payments/charge", "UH");
  const firstUh = rows.find((r) => r[9] === "UH")!;
  const ts = WINDOW_START_MS + firstUh[0] * 1000 + 51;
  const capAt = WINDOW_START_MS - int(rng, 15, 25) * MIN;
  const decoyAt = WINDOW_START_MS - int(rng, 2, 5) * MIN;
  const lab = { reporter: "payments-api", cluster: LEDGER_CLUSTER };
  return {
    id: "EJF", title: "Full ejection",
    exercises: { requirements: ["R10"], variant: "full ejection" },
    description: `A short burst of ledger 503s trips outlier detection, which ejects all ${hosts} ledger-service hosts because maxEjectionPercent was raised 10→100; every call then fails fast with UH until the ejection expires. A more recent commit changed baseEjectionTime.`,
    expected: "Mechanism: host ejection (UH), full scope (ejected = hosts = 100%). Cause: the maxEjectionPercent commit (the only change that lets every host be ejected); the more recent baseEjectionTime commit ranked below as 'possible' (how long, not how many).",
    rows,
    metric_series: [
      metric(ids, "http_requests_total", { ...EDGE, rollout: "stable" }, N),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "503", response_flags: "UH" }, uh),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "503", response_flags: "-" }, blip),
      metric(ids, "istio_requests_total", { reporter: "source", source_workload: "payments-api", destination_workload: "ledger-service", response_code: "503", response_flags: "UH" }, uh),
      metric(ids, "istio_requests_total", { reporter: "destination", source_workload: "payments-api", destination_workload: "ledger-service", response_code: "503", response_flags: "-" }, blip),
      metric(ids, "outlier_detection_ejections_active", { ...lab, stat: "max" }, hosts),
      metric(ids, "envoy_cluster_membership_total", lab, hosts),
      metric(ids, "envoy_cluster_membership_healthy", { ...lab, stat: "min" }, 0),
    ],
    log_lines: [
      { id: ids.next("LOG"), timestamp: bst(ts), service: "payments-api", level: "warning", message: accessLog(ts, "HTTP/1.1", "/v1/ledger/entries", 503, "UH", "no_healthy_upstream", firstUh[10]), trace_id: tr.traceId },
      { id: ids.next("LOG"), timestamp: bst(WINDOW_START_MS + ejectFrom * 1000), service: "payments-api", level: "warning", message: `outlier_detection: ejected ${hosts}/${hosts} hosts of ${LEDGER_CLUSTER} (consecutive_5xx); healthy hosts: 0` },
    ],
    trace_spans: tr.spans,
    config_revisions: [
      drRev(ids, hex(rng, 7), capAt, "trafficPolicy.outlierDetection.maxEjectionPercent", "10", "100", { message: "let outlier detection eject every bad ledger host", author: "mesh-autotuner[bot]", author_kind: "bot", merged_by: "mesh-autotuner[bot]" }),
      drRev(ids, hex(rng, 7), decoyAt, "trafficPolicy.outlierDetection.baseEjectionTime", "30s", "60s", { message: "keep flapping ledger hosts out longer" }),
    ],
    context: baseContext(pods, { pods: { "payments-api": { desired: 6, ready: 6, restarts: 0, names: pods }, "ledger-service": { desired: hosts, ready: hosts, restarts: 0 } } }),
  };
}

// ---------- EJP: partial ejection — the cap is reached, a failing host stays in rotation ----------
function variantEjectPartial(seed: number): Scenario {
  const rng = mulberry32(seed ^ hashStr("V-EJP"));
  const ids = new Ids(rng, "EJP");
  const pods = makePods(rng, "payments-api", 6);
  const ledgerPods = makePods(rng, "ledger-service", 8);
  const cap = pick(rng, [20, 25]);
  const ejected = Math.max(1, Math.floor((8 * cap) / 100));
  const bad = ledgerPods.slice(0, ejected + int(rng, 1, 2));
  const node = `ip-10-0-${int(rng, 1, 9)}-${int(rng, 10, 250)}`;
  const failures = int(rng, 1600, 2600);
  const failing = sampleIndices(rng, N, failures);
  const rows: Row[] = [];
  for (let i = 0; i < N; i++) {
    const r = baseRow(rng, i, pods);
    if (failing.has(i)) setError(r, 503, "-", int(rng, 20, 90));
    rows.push(r);
  }
  // Ejected hosts failed only until ejection; the hosts kept in rotation carry the rest.
  const early = bad.slice(0, ejected).map(() => int(rng, 20, 60));
  const earlySum = early.reduce((a, b) => a + b, 0);
  const remain = bad.slice(ejected);
  const perRemain = remain.map((_, i) => (i === remain.length - 1 ? failures - earlySum - Math.floor((failures - earlySum) / remain.length) * (remain.length - 1) : Math.floor((failures - earlySum) / remain.length)));
  const t = hex(rng, 32), c = hex(rng, 16);
  const failRow = rows.find((r) => r[3] === "error")!;
  const ts = WINDOW_START_MS + failRow[0] * 1000 + 88;
  const decoyAt = WINDOW_START_MS - int(rng, 3, 8) * MIN;
  const lab = { reporter: "payments-api", cluster: LEDGER_CLUSTER };
  const dest = (pod: string, v: number) => metric(ids, "istio_requests_total", { reporter: "destination", source_workload: "payments-api", destination_workload: "ledger-service", destination_pod: pod, response_code: "503", response_flags: "-" }, v);
  return {
    id: "EJP", title: "Partial ejection",
    exercises: { requirements: ["R10"], variant: "partial ejection" },
    description: `${bad.length} of 8 ledger-service pods sit on a degraded node (${node}) and answer 503 themselves. Outlier detection ejects ${ejected} of them — maxEjectionPercent ${cap}% caps it — so ${bad.length - ejected} failing host(s) stay in rotation. No UH: healthy hosts remain. A recent commit changed outlierDetection.interval.`,
    expected: "Not host ejection: partial (ejected < hosts, at the maxEjectionPercent cap), no UH; genuine 503s at both reporters from named ledger pods → kind external (upstream ledger-service). The outlierDetection commit is ruled out with the partial-ejection reason; raising maxEjectionPercent is noted as a mitigation, not a cause.",
    rows,
    metric_series: [
      metric(ids, "http_requests_total", { ...EDGE, rollout: "stable" }, N),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "503", response_flags: "-" }, failures),
      metric(ids, "istio_requests_total", { reporter: "source", source_workload: "payments-api", destination_workload: "ledger-service", response_code: "503", response_flags: "-" }, failures),
      ...bad.slice(0, ejected).map((p, i) => dest(p, early[i])),
      ...remain.map((p, i) => dest(p, perRemain[i])),
      metric(ids, "outlier_detection_ejections_active", { ...lab, stat: "max" }, ejected),
      metric(ids, "outlier_detection_ejections_overflow", lab, int(rng, 12, 60)),
      metric(ids, "envoy_cluster_membership_total", lab, 8),
    ],
    log_lines: [
      { id: ids.next("LOG"), timestamp: bst(ts), service: "ledger-service", level: "error", message: `level=error pod=${remain[0]} node=${node} msg="write failed: disk I/O stall, returning 503" latency_ms=${failRow[7]}`, trace_id: t },
      { id: ids.next("LOG"), timestamp: bst(ts + 4_000), service: "payments-api", level: "warning", message: `outlier_detection: not ejecting ${remain[0]}: max_ejection_percent ${cap} reached (${ejected}/8 ejected)` },
    ],
    trace_spans: [
      { id: ids.next("SPN"), trace_id: t, span_id: c, parent_span_id: null, service: "payments-api", span_kind: "CLIENT", status_code: 503, attributes: { "peer.service": "ledger-service", "http.response.status_code": 503, "envoy.response_flags": "-", "net.peer.name": remain[0] } },
      { id: ids.next("SPN"), trace_id: t, span_id: hex(rng, 16), parent_span_id: c, service: "ledger-service", span_kind: "SERVER", status_code: 503, attributes: { "http.route": "/v1/ledger/entries", "http.response.status_code": 503, "k8s.pod.name": remain[0], "k8s.node.name": node } },
    ],
    config_revisions: [
      drRev(ids, hex(rng, 7), decoyAt, "trafficPolicy.outlierDetection.interval", "10s", "30s", { message: "slow down ledger outlier sweeps" }),
    ],
    context: baseContext(pods, {
      pods: { "payments-api": { desired: 6, ready: 6, restarts: 0, names: pods }, "ledger-service": { desired: 8, ready: 8, restarts: 0, names: ledgerPods, probes: "all passing" } },
      live_state: { "DestinationRule/ledger-service": { "trafficPolicy.outlierDetection.maxEjectionPercent": String(cap) } },
      node_conditions: { [node]: "disk I/O pressure" },
    }),
  };
}

// ---------- RC: revert conflict — a later commit touched the same lines ----------
function variantRevertConflict(seed: number): Scenario {
  const rng = mulberry32(seed ^ hashStr("V-RC"));
  const ids = new Ids(rng, "RC");
  const pods = makePods(rng, "payments-api", 6);
  const failures = int(rng, 3500, 4600);
  const rows = poolRows(rng, pods, failures);
  const tr = orphanClientSpans(rng, ids, "/v1/payments/charge", "UO");
  const failRow = rows.find((r) => r[3] === "error")!;
  const ts = WINDOW_START_MS + failRow[0] * 1000 + 311;
  const causeAt = WINDOW_START_MS - int(rng, 3, 6) * MIN;
  const causeSha = hex(rng, 7);
  const bad = pick(rng, ["10", "16", "20"]);
  const sameField = rng() < 0.5;
  const later1 = WINDOW_START_MS + int(rng, 40, 90) * 1000;
  const later2 = later1 + int(rng, 30, 90) * 1000;
  const bump = String(Number(bad) * 3);
  const revisions = [
    drRev(ids, causeSha, causeAt, "trafficPolicy.connectionPool.http.http1MaxPendingRequests", "1024", bad, { message: "hotfix: cap ledger pending queue during freeze" }),
    drRev(ids, causeSha, causeAt, "metadata.labels.capacity-tier", "standard", "frozen", { message: "hotfix: cap ledger pending queue during freeze" }),
    drRev(ids, hex(rng, 7), later1, "trafficPolicy.connectionPool.http.maxRequestsPerConnection", "0", "100", { message: "tune ledger keepalive reuse", author: "nusrat.jahan@kolapata.example", merged_by: "rakib.hasan@kolapata.example" }),
    ...(sameField
      ? [drRev(ids, hex(rng, 7), later2, "trafficPolicy.connectionPool.http.http1MaxPendingRequests", bad, bump, { message: `on-call: partial bump of ledger pending queue to ${bump}`, author: "sre-demo@kolapata.example" })]
      : []),
  ];
  return {
    id: "RC", title: "Revert conflict",
    exercises: { requirements: ["R11"], variant: "revert conflict" },
    description: `The pool commit ${causeSha} (http1MaxPendingRequests 1024→${bad}, plus a capacity-tier label) is the cause, but a later commit changed maxRequestsPerConnection on the neighbouring line${sameField ? ` and another bumped http1MaxPendingRequests ${bad}→${bump}` : ""}. git revert ${causeSha} conflicts.`,
    expected: "Attribution to the pool commit; the revert is detected as conflicting (same YAML block" + (sameField ? ", and the same field" : "") + "); the platform proposes a field-level forward-fix of only http1MaxPendingRequests on top of HEAD, keeps the later change(s) and the non-causing label, and requires human approval.",
    rows,
    metric_series: [
      metric(ids, "http_requests_total", { ...EDGE, rollout: "stable" }, N),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "503", response_flags: "UO" }, failures),
      metric(ids, "istio_requests_total", { reporter: "source", source_workload: "payments-api", destination_workload: "ledger-service", response_code: "503", response_flags: "UO" }, failures),
      metric(ids, "istio_requests_total", { reporter: "destination", source_workload: "payments-api", destination_workload: "ledger-service", response_code: "503", response_flags: "-" }, 0),
      metric(ids, "upstream_rq_pending_overflow", { reporter: "payments-api", cluster: LEDGER_CLUSTER }, failures),
    ],
    log_lines: [
      { id: ids.next("LOG"), timestamp: bst(ts), service: "payments-api", level: "warning", message: accessLog(ts, "HTTP/1.1", "/v1/ledger/entries", 503, "UO", "upstream_reset_before_response_started{overflow}", failRow[10]), trace_id: tr.traceId },
    ],
    trace_spans: tr.spans,
    config_revisions: revisions,
    context: baseContext(pods),
  };
}

// ---------- SR: Flux-style silent regression — a live fix Flux will undo at its next reconciliation ----------
function variantSilentRegression(seed: number): Scenario {
  const rng = mulberry32(seed ^ hashStr("V-SR"));
  const ids = new Ids(rng, "SR");
  const pods = makePods(rng, "payments-api", 6);
  const fixSec = int(rng, 140, 200);
  const failures = int(rng, 1800, 2600);
  const rows = poolRows(rng, pods, failures, fixSec);
  const tr = orphanClientSpans(rng, ids, "/v1/payments/charge", "UO");
  const failRow = rows.find((r) => r[3] === "error")!;
  const ts = WINDOW_START_MS + failRow[0] * 1000 + 97;
  const causeAt = WINDOW_START_MS - int(rng, 3, 6) * MIN;
  const bad = pick(rng, ["10", "16", "20"]);
  const interval = 600;
  const lastReconcile = WINDOW_START_MS + int(rng, 20, 120) * 1000;
  const fixAt = WINDOW_START_MS + fixSec * 1000;
  const field = "trafficPolicy.connectionPool.http.http1MaxPendingRequests";
  return {
    id: "SR", title: "Flux silent regression",
    exercises: { requirements: ["R11"], variant: "Flux silent regression" },
    description: `infra/mesh is reconciled by Flux (kustomize-controller, interval 10m). An on-call engineer kubectl-patched http1MaxPendingRequests ${bad}→1024 at ${bst(fixAt)}; errors stop. Git still declares ${bad}, and the Kustomization is marked self_heal: false — which Flux does not honour: it re-applies Git on every interval.`,
    expected: "Prediction (before acting): the live fix will silently regress at the next Flux reconciliation (last reconcile + 10 min, derived from the controller's own log/context), with Git's value returning and no new commit; a live patch is held by the silent-regression guard even though the self-heal guard passes; recommendation: fix through Git first.",
    rows,
    metric_series: [
      metric(ids, "http_requests_total", { ...EDGE, rollout: "stable" }, N),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "503", response_flags: "UO", phase: "before_live_fix" }, failures, WINDOW_START_MS, fixAt),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "503", response_flags: "UO", phase: "after_live_fix" }, 0, fixAt, WINDOW_END_MS),
      metric(ids, "istio_requests_total", { reporter: "source", source_workload: "payments-api", destination_workload: "ledger-service", response_code: "503", response_flags: "UO" }, failures),
      metric(ids, "istio_requests_total", { reporter: "destination", source_workload: "payments-api", destination_workload: "ledger-service", response_code: "503", response_flags: "-" }, 0),
      metric(ids, "upstream_rq_pending_overflow", { reporter: "payments-api", cluster: LEDGER_CLUSTER }, failures, WINDOW_START_MS, fixAt),
    ],
    log_lines: [
      { id: ids.next("LOG"), timestamp: bst(ts), service: "payments-api", level: "warning", message: accessLog(ts, "HTTP/1.1", "/v1/ledger/entries", 503, "UO", "upstream_reset_before_response_started{overflow}", failRow[10]), trace_id: tr.traceId },
      { id: ids.next("LOG"), timestamp: bst(lastReconcile), service: "kustomize-controller", level: "info", message: `level=info kustomization=flux-system/mesh-config msg="Reconciliation finished in 1.4s, next run in 10m0s" revision=main@sha1:${hex(rng, 7)}` },
    ],
    trace_spans: tr.spans,
    config_revisions: [
      drRev(ids, hex(rng, 7), causeAt, field, "1024", bad, { message: "hotfix: cap ledger pending queue during freeze", syncedMs: causeAt + 120_000 }),
      rev(ids, { source: "k8s_audit", repository: "k8s-audit/payments", path: "namespaces/payments/destinationrules/ledger-service", object_kind: "DestinationRule", object_name: "ledger-service", field, previous_value: bad, current_value: "1024", commit_sha: `audit-${hex(rng, 10)}`, author: "sre-demo@kolapata.example", author_kind: "human", committedMs: fixAt, syncedMs: fixAt, message: "kubectl patch destinationrule ledger-service --type=merge (verb=patch, userAgent=kubectl/v1.31)" }),
    ],
    context: baseContext(pods, {
      gitops: { controller: "flux-system/kustomize-controller", kind: "flux", repository: "infra/mesh", self_heal: false, reconcile_interval_seconds: interval, last_reconcile_at: bst(lastReconcile), managed_paths: ["destinationrules/", "virtualservices/"], sync_window: null },
      live_state: { "DestinationRule/ledger-service": { [field]: "1024" } },
    }),
  };
}

// ---------- build / write ----------
export interface VariantDoc {
  file: string;
  doc: Record<string, unknown>;
  entry: Record<string, unknown>;
}

export function buildVariants(seed: number): { index: Record<string, unknown>; docs: VariantDoc[] } {
  const builders = [variantH2, variantAmbient, variantEjectFull, variantEjectPartial, variantRevertConflict, variantSilentRegression];
  const docs = builders.map((b) => {
    const s = b(seed);
    const file = `scenario-${s.id}.compact.json`;
    const doc = {
      scenario: { id: s.id, title: s.title, description: s.description, exercises: s.exercises },
      generator: { script: "scripts/fixtures/generate-variants.ts", seed, reading: "Part II corrected (Section 17)" },
      window: { start: bst(WINDOW_START_MS), end: bst(WINDOW_END_MS), requests_per_second: RPS },
      evaluation_time: bst(WINDOW_END_MS),
      notes: {
        id: "Request id is derived: REQ- followed by the row's one-based position, zero-padded to five digits.",
        timestamp: "Request timestamp is an integer number of seconds after window.start.",
        request_id: "request_id is shared by every retry attempt of the same user request.",
      },
      request_observations: { columns: COLUMNS, rows: s.rows },
      metric_series: s.metric_series,
      log_lines: s.log_lines,
      trace_spans: s.trace_spans,
      config_revisions: s.config_revisions,
      context: s.context,
    };
    const entry = {
      id: s.id, title: s.title, file: `advanced/variants/${file}`, exercises: s.exercises, expected: s.expected,
      counts: {
        request_observations: s.rows.length, metric_series: s.metric_series.length, log_lines: s.log_lines.length,
        trace_spans: s.trace_spans.length, config_revisions: s.config_revisions.length,
      },
    };
    return { file, doc, entry };
  });
  return {
    index: {
      seed,
      note: "Section 18 variants (R10: HTTP/2, ambient waypoint, full vs partial ejection; R11: revert conflict, Flux silent regression). Expectations are derived from each file's own records by scripts/check-variants.ts.",
      scenarios: docs.map((d) => d.entry),
    },
    docs,
  };
}

/** Write the variant fixtures under <outRoot>/advanced/variants (also called by generate-advanced.ts). */
export function writeVariants(seed: number, outRoot: string) {
  const out = resolve(outRoot, "advanced", "variants");
  mkdirSync(out, { recursive: true });
  const { index, docs } = buildVariants(seed);
  for (const d of docs) writeFileSync(resolve(out, d.file), JSON.stringify(d.doc));
  writeFileSync(resolve(out, "index.json"), JSON.stringify(index, null, 2));
  for (const d of docs) console.log(`variant ${String(d.entry.id).padEnd(4)} ${(d.entry as { title: string }).title}`);
  console.log(`wrote ${docs.length} variant fixtures to ${out} (seed ${seed})`);
}

function main() {
  const argv = process.argv.slice(2);
  const argOf = (name: string, fallback: string) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  writeVariants(Number(argOf("--seed", "42")), argOf("--out", "fixtures"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
