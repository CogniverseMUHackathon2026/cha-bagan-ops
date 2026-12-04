// Generates the baseline telemetry fixtures (scenarios A-H) in the statement's compact format (Appendix A.2).
// The organisers shipped no fixtures, so these are rebuilt from the numbers in the statement, using the
// Part II corrected readings (Section 17). Run: pnpm fixtures [--seed 42] [--out fixtures]
//
// Every id (request ids, commit SHAs, record ids, pod names) is derived from the seed, so a different
// seed produces the same underlying conditions with different identifiers.

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const argv = process.argv.slice(2);
const argOf = (name: string, fallback: string) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const SEED = Number(argOf("--seed", "42"));
const OUT = resolve(argOf("--out", "fixtures"));
const DEFAULT_SEED = SEED === 42;

// ---------- time ----------
const WINDOW_START_MS = Date.UTC(2026, 11, 2, 20, 0, 0); // 2026-12-03T02:00:00+06:00
const RPS = 100;
const SECONDS = 300;
const N = RPS * SECONDS; // 30,000
const WINDOW_END_MS = WINDOW_START_MS + SECONDS * 1000;
const MIN = 60_000;

function bst(ms: number): string {
  return new Date(ms + 6 * 3600_000).toISOString().replace(/\.000Z$/, "Z").replace(/Z$/, "+06:00");
}

// ---------- seeded randomness ----------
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

/** k distinct indices in [0, n), seeded. */
function sampleIndices(rng: Rng, n: number, k: number): Set<number> {
  const arr = new Int32Array(n);
  for (let i = 0; i < n; i++) arr[i] = i;
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(rng() * (n - i));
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

interface Scenario {
  id: string;
  title: string;
  exercises: { requirements: string[]; decisions: string[] };
  description: string;
  rows: Row[];
  metric_series: object[];
  log_lines: object[];
  trace_spans: object[];
  config_revisions: object[];
  context: object;
}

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

const EDGE = { reporter: "gateway-edge", service: "payments-api" };
const LEDGER_CLUSTER = "outbound|8080||ledger-service.payments.svc.cluster.local";

function metric(ids: Ids, name: string, labels: Record<string, string>, value: number) {
  return { id: ids.next("MET"), name, labels, window_start: bst(WINDOW_START_MS), window_end: bst(WINDOW_END_MS), value };
}

function accessLog(tsMs: number, method: string, path: string, status: number, flags: string, details: string, reqId: string, upstream: string) {
  const t = new Date(tsMs + 6 * 3600_000).toISOString().replace("Z", "+06:00");
  return `[${t}] "${method} ${path} HTTP/1.1" ${status} ${flags} ${details} - "-" 0 81 2 - "-" "payments-api/4.2.1" "${reqId}" "${upstream}" "-" ${LEDGER_CLUSTER}`;
}

// ---------- pool-collapse family (A, F, G share the symptom) ----------
function poolCollapseRows(rng: Rng, failures: number, pods: string[]): Row[] {
  const rows: Row[] = [];
  const failing = sampleIndices(rng, N, failures);
  for (let i = 0; i < N; i++) {
    const r = baseRow(rng, i, pods);
    if (failing.has(i)) setError(r, 503, "UO", int(rng, 1, 4)); // fast pending-overflow rejection
    rows.push(r);
  }
  return rows;
}

function poolCollapseEvidence(rng: Rng, ids: Ids, rows: Row[]) {
  const failed = rows.find((r) => r[3] === "error")!;
  const ok = rows.find((r) => r[3] === "success")!;
  const t1 = hex(rng, 32);
  const t2 = hex(rng, 32);
  const failTs = WINDOW_START_MS + failed[0] * 1000 + int(rng, 0, 999);
  const spans = (() => {
    const edge = hex(rng, 16), pay = hex(rng, 16), cli = hex(rng, 16), cli2 = hex(rng, 16), led2 = hex(rng, 16);
    return [
      { id: ids.next("SPN"), trace_id: t1, span_id: edge, parent_span_id: null, service: "gateway-edge", span_kind: "SERVER", status_code: 503, attributes: { "http.route": failed[1], "http.response.status_code": 503 } },
      { id: ids.next("SPN"), trace_id: t1, span_id: pay, parent_span_id: edge, service: "payments-api", span_kind: "SERVER", status_code: 503, attributes: { "http.route": failed[1], "http.response.status_code": 503 } },
      { id: ids.next("SPN"), trace_id: t1, span_id: cli, parent_span_id: pay, service: "payments-api", span_kind: "CLIENT", status_code: 503, attributes: { "peer.service": "ledger-service", "http.response.status_code": 503, "envoy.response_flags": "UO", "upstream_cluster": LEDGER_CLUSTER, "note": "no ledger-service SERVER span exists for this call" } },
      { id: ids.next("SPN"), trace_id: t2, span_id: cli2, parent_span_id: null, service: "payments-api", span_kind: "CLIENT", status_code: 200, attributes: { "peer.service": "ledger-service", "http.response.status_code": 200, "envoy.response_flags": "-" } },
      { id: ids.next("SPN"), trace_id: t2, span_id: led2, parent_span_id: cli2, service: "ledger-service", span_kind: "SERVER", status_code: 200, attributes: { "http.route": "/v1/ledger/entries", "http.response.status_code": 200 } },
    ];
  })();
  const logs = [
    { id: ids.next("LOG"), timestamp: bst(failTs), service: "payments-api", level: "warning", message: accessLog(failTs, "POST", "/v1/ledger/entries", 503, "UO", "upstream_reset_before_response_started{overflow}", failed[10], "-"), trace_id: t1 },
    { id: ids.next("LOG"), timestamp: bst(failTs + 3), service: "payments-api", level: "error", message: JSON.stringify({ lvl: "error", lib: "resilient-http/2.8", msg: "upstream connect error or disconnect/reset before headers. reset reason: overflow", target: "ledger-service", attempt: 1 }), trace_id: t1 },
    { id: ids.next("LOG"), timestamp: bst(failTs + 9), service: "payments-api", level: "error", message: `charge ${failed[10]} failed: ledger write returned 503 Service Unavailable`, trace_id: t1 },
  ];
  return { spans, logs, okRequest: ok[10] };
}

function poolCollapseMetrics(ids: Ids, failures: number, extra: object[] = []) {
  return [
    metric(ids, "http_requests_total", { ...EDGE, rollout: "stable" }, N),
    metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "503", response_flags: "UO" }, failures),
    metric(ids, "upstream_rq_pending_overflow", { reporter: "payments-api", cluster: LEDGER_CLUSTER }, failures),
    ...extra,
  ];
}

// ---------- scenarios ----------
function scenarioA(): Scenario {
  const rng = mulberry32(SEED ^ hashStr("A"));
  const ids = new Ids(rng, "A");
  const pods = makePods(rng, "payments-api", 6);
  const failures = 4260;
  const rows = poolCollapseRows(rng, failures, pods);
  const ev = poolCollapseEvidence(rng, ids, rows);
  const sha = DEFAULT_SEED ? "a41f9c2" : hex(rng, 7);
  const committed = WINDOW_START_MS - 3 * MIN;
  const common = {
    source: "git", repository: "infra/mesh", path: "destinationrules/ledger-service.yaml",
    object_kind: "DestinationRule", object_name: "ledger-service", commit_sha: sha,
    author: "farhana.akter@kolapata.example", author_kind: "human", merged_by: "rakib.hasan@kolapata.example",
    committed_at: bst(committed), merged_at: bst(committed + 70_000), synced_at: bst(committed + 150_000),
    message: "hotfix: cap ledger upstream connections during freeze", is_emergency: false,
  };
  return {
    id: "A",
    title: "Connection pool collapsed",
    exercises: { requirements: ["R1", "R2", "R3", "R4"], decisions: ["D1", "D2", "D3"] },
    description: "A config sync lowers maxConnections 200→20 (and http1MaxPendingRequests 1024→10) on the ledger-service DestinationRule; payments-api returns fast 503 UO at 14.2%.",
    rows,
    metric_series: poolCollapseMetrics(ids, failures, [
      metric(ids, "upstream_cx_overflow", { reporter: "payments-api", cluster: LEDGER_CLUSTER }, 5310),
      metric(ids, "upstream_cx_active", { reporter: "payments-api", cluster: LEDGER_CLUSTER, stat: "max" }, 20),
      metric(ids, "upstream_rq_total", { reporter: "payments-api", cluster: LEDGER_CLUSTER }, N),
      metric(ids, "outlier_detection_ejections_active", { reporter: "payments-api", cluster: LEDGER_CLUSTER }, 0),
      metric(ids, "kube_deployment_status_replicas_ready", { deployment: "ledger-service", desired: "8" }, 8),
    ]),
    log_lines: ev.logs,
    trace_spans: ev.spans,
    config_revisions: [
      { id: DEFAULT_SEED ? "CFG-014" : ids.next("CFG"), ...common, field: "trafficPolicy.connectionPool.tcp.maxConnections", previous_value: "200", current_value: "20" },
      { id: DEFAULT_SEED ? "CFG-015" : ids.next("CFG"), ...common, field: "trafficPolicy.connectionPool.http.http1MaxPendingRequests", previous_value: "1024", current_value: "10" },
    ],
    context: {
      pods: { "payments-api": { desired: 6, ready: 6, restarts: 0, names: pods }, "ledger-service": { desired: 8, ready: 8, restarts: 0 } },
      gitops: { controller: "argocd-mesh", repository: "infra/mesh", self_heal: false, sync_window: null },
      change_records: [],
    },
  };
}

function scenarioB(): Scenario {
  const rng = mulberry32(SEED ^ hashStr("B"));
  const ids = new Ids(rng, "B");
  const pods = makePods(rng, "payments-api", 6);
  const canaryPod = `payments-api-canary-${hex(rng, 5)}`;
  const canaryN = 4242; // Part II errata #1
  const stableFailures = 18;
  const canary = sampleIndices(rng, N, canaryN);
  const stableIdx = [...Array(N).keys()].filter((i) => !canary.has(i));
  const stableFail = new Set([...sampleIndices(rng, stableIdx.length, stableFailures)].map((k) => stableIdx[k]));
  const rows: Row[] = [];
  for (let i = 0; i < N; i++) {
    const r = baseRow(rng, i, pods);
    if (canary.has(i)) {
      r[5] = true;
      r[12] = canaryPod;
      setError(r, 500, "-", int(rng, 20, 45));
    } else if (stableFail.has(i)) setError(r, 503, "-", int(rng, 80, 300));
    rows.push(r);
  }
  const t = hex(rng, 32), e = hex(rng, 16);
  const failTs = WINDOW_START_MS + rows.find((r) => r[5])![0] * 1000;
  return {
    id: "B",
    title: "Canary is failing",
    exercises: { requirements: ["R1", "R3"], decisions: ["D1"] },
    description: "The canary subset carries ~14% of traffic and fails 100%; stable traffic is healthy at 0.07%. Edge burn is 0.7×.",
    rows,
    metric_series: [
      metric(ids, "http_requests_total", { ...EDGE, rollout: "stable" }, N - canaryN),
      metric(ids, "http_requests_total", { ...EDGE, rollout: "canary" }, canaryN),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "503", response_flags: "-" }, stableFailures),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "canary", status: "500", response_flags: "-" }, canaryN),
      metric(ids, "dashboard_panel_error_ratio", { panel: "payments-api error rate (5m)", source: "grafana" }, (canaryN + stableFailures) / N),
      metric(ids, "rollout_canary_weight_percent", { rollout: "payments-api" }, 14),
      metric(ids, "upstream_cx_overflow", { reporter: "payments-api", cluster: LEDGER_CLUSTER }, 0),
      metric(ids, "kube_deployment_status_replicas_ready", { deployment: "payments-api", desired: "6" }, 6),
    ],
    log_lines: [
      { id: ids.next("LOG"), timestamp: bst(failTs), service: "payments-api", level: "error", message: `level=error version=4.3.0-rc1 pod=${canaryPod} msg="charge handler panic: schema validation failed field=merchant_ref"`, trace_id: t },
    ],
    trace_spans: [
      { id: ids.next("SPN"), trace_id: t, span_id: e, parent_span_id: null, service: "gateway-edge", span_kind: "SERVER", status_code: 500, attributes: { "http.route": "/v1/payments/charge", "http.response.status_code": 500 } },
      { id: ids.next("SPN"), trace_id: t, span_id: hex(rng, 16), parent_span_id: e, service: "payments-api", span_kind: "SERVER", status_code: 500, attributes: { "service.version": "4.3.0-rc1", rollout: "canary", "k8s.pod.name": canaryPod } },
    ],
    config_revisions: [
      { id: ids.next("CFG"), source: "git", repository: "infra/services", path: "rollouts/payments-api.yaml", object_kind: "Rollout", object_name: "payments-api", field: "spec.strategy.canary.steps[0].setWeight", previous_value: "0", current_value: "14", commit_sha: hex(rng, 7), author: "release-bot", author_kind: "bot", merged_by: "release-bot", committed_at: bst(WINDOW_START_MS - 12 * MIN), merged_at: bst(WINDOW_START_MS - 11 * MIN), synced_at: bst(WINDOW_START_MS - 10 * MIN), message: "release: payments-api 4.3.0-rc1 canary step 1", is_emergency: false },
    ],
    context: {
      pods: { "payments-api": { desired: 6, ready: 6, restarts: 0, names: pods, canary: [canaryPod] } },
      gitops: { controller: "argocd-services", repository: "infra/services", self_heal: false, sync_window: null },
      active_canaries: [{ rollout: "payments-api", subset: "canary", weight_percent: 14, version: "4.3.0-rc1" }],
      change_records: [],
    },
  };
}

function scenarioC(): Scenario {
  const rng = mulberry32(SEED ^ hashStr("C"));
  const ids = new Ids(rng, "C");
  const pods = makePods(rng, "payments-api", 6);
  const shedN = 9000;
  const appFailures = 10;
  const shed = sampleIndices(rng, N, shedN);
  const rest = [...Array(N).keys()].filter((i) => !shed.has(i));
  const fail = new Set([...sampleIndices(rng, rest.length, appFailures)].map((k) => rest[k]));
  const rows: Row[] = [];
  for (let i = 0; i < N; i++) {
    const r = baseRow(rng, i, pods);
    if (shed.has(i)) {
      r[6] = true;
      r[12] = "gateway-edge";
      setError(r, 429, "RL", 0);
    } else if (fail.has(i)) setError(r, 503, "-", int(rng, 90, 400));
    rows.push(r);
  }
  const shedRow = rows.find((r) => r[6])!;
  const t = hex(rng, 32);
  const ts = WINDOW_START_MS + shedRow[0] * 1000 + 17;
  return {
    id: "C",
    title: "Mesh is shedding",
    exercises: { requirements: ["R1", "R2"], decisions: ["D1", "D2"] },
    description: "The edge local rate limiter rejects 30% of requests with 429 RL; the application and its upstreams are healthy.",
    rows,
    metric_series: [
      metric(ids, "http_requests_total", { ...EDGE, rollout: "stable" }, N),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "429", response_flags: "RL" }, shedN),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "503", response_flags: "-" }, appFailures),
      metric(ids, "envoy_http_local_rate_limited", { reporter: "gateway-edge", filter: "edge-local-ratelimit" }, shedN),
      metric(ids, "upstream_rq_total", { reporter: "payments-api", cluster: LEDGER_CLUSTER }, N - shedN),
    ],
    log_lines: [
      { id: ids.next("LOG"), timestamp: bst(ts), service: "gateway-edge", level: "info", message: `[${bst(ts)}] "POST /v1/payments/charge HTTP/1.1" 429 RL local_rate_limited - "-" 0 18 0 - "-" "merchant-sdk/3.1" "${shedRow[10]}" "payments-api" "-" x-envoy-ratelimited: true`, trace_id: t },
    ],
    trace_spans: [
      { id: ids.next("SPN"), trace_id: t, span_id: hex(rng, 16), parent_span_id: null, service: "gateway-edge", span_kind: "SERVER", status_code: 429, attributes: { "http.route": "/v1/payments/charge", "http.response.status_code": 429, "envoy.response_flags": "RL" } },
    ],
    config_revisions: [
      { id: ids.next("CFG"), source: "git", repository: "infra/mesh", path: "envoyfilters/edge-local-ratelimit.yaml", object_kind: "EnvoyFilter", object_name: "edge-local-ratelimit", field: "local_rate_limit.token_bucket.max_tokens", previous_value: "10000", current_value: "7000", commit_sha: hex(rng, 7), author: "nusrat.jahan@kolapata.example", author_kind: "human", merged_by: "rakib.hasan@kolapata.example", committed_at: bst(WINDOW_START_MS - 47 * MIN), merged_at: bst(WINDOW_START_MS - 45 * MIN), synced_at: bst(WINDOW_START_MS - 44 * MIN), message: "tune edge limiter ahead of merchant promo", is_emergency: false },
    ],
    context: {
      pods: { "payments-api": { desired: 6, ready: 6, restarts: 0, names: pods } },
      gitops: { controller: "argocd-mesh", repository: "infra/mesh", self_heal: false, sync_window: null },
      change_records: [],
    },
  };
}

function scenarioD(): Scenario {
  const rng = mulberry32(SEED ^ hashStr("D"));
  const ids = new Ids(rng, "D");
  const pods = makePods(rng, "payments-api", 6);
  const failedUsers = 1200; // 4% user-visible; 3 attempts each → 3,600 / 32,400 failed attempts (errata #4)
  const fail = sampleIndices(rng, N, failedUsers);
  const rows: Row[] = [];
  for (let i = 0; i < N; i++) {
    const r = baseRow(rng, i, pods);
    if (fail.has(i)) {
      setError(r, 503, "-", int(rng, 120, 260));
      rows.push(r);
      for (const attempt of [2, 3]) {
        const retry = [...r] as Row;
        retry[4] = attempt;
        retry[7] = int(rng, 120, 260);
        retry[9] = attempt === 3 ? "URX" : "-";
        rows.push(retry);
      }
    } else rows.push(r);
  }
  const t = hex(rng, 32), c = hex(rng, 16);
  const failRow = rows.find((r) => r[4] === 3)!;
  const ts = WINDOW_START_MS + failRow[0] * 1000 + 240;
  return {
    id: "D",
    title: "Retries amplified it",
    exercises: { requirements: ["R1", "R3"], decisions: ["D1"] },
    description: "ledger-service genuinely fails 4% of user requests; the mesh retries 5xx up to 2 times, so failed attempts are 3,600 / 32,400 = 11.1% internally.",
    rows,
    metric_series: [
      metric(ids, "http_requests_total", { ...EDGE, rollout: "stable" }, N),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "503", response_flags: "URX" }, failedUsers),
      metric(ids, "upstream_rq_total", { reporter: "payments-api", cluster: LEDGER_CLUSTER }, N + 2 * failedUsers),
      metric(ids, "upstream_rq_retry", { reporter: "payments-api", cluster: LEDGER_CLUSTER }, 2 * failedUsers),
      metric(ids, "http_requests_errors_total", { reporter: "ledger-service", service: "ledger-service", status: "503", response_flags: "-" }, 3 * failedUsers),
    ],
    log_lines: [
      { id: ids.next("LOG"), timestamp: bst(ts), service: "ledger-service", level: "error", message: `level=error msg="ledger write rejected: lock wait timeout exceeded" request_id=${failRow[10]} attempt=3`, trace_id: t },
    ],
    trace_spans: [
      { id: ids.next("SPN"), trace_id: t, span_id: c, parent_span_id: null, service: "payments-api", span_kind: "CLIENT", status_code: 503, attributes: { "peer.service": "ledger-service", "http.response.status_code": 503, "envoy.response_flags": "URX", "http.request.resend_count": 2 } },
      { id: ids.next("SPN"), trace_id: t, span_id: hex(rng, 16), parent_span_id: c, service: "ledger-service", span_kind: "SERVER", status_code: 503, attributes: { "http.route": "/v1/ledger/entries", "http.response.status_code": 503, "db.error": "lock wait timeout" } },
    ],
    config_revisions: [
      { id: ids.next("CFG"), source: "git", repository: "infra/mesh", path: "virtualservices/payments-to-ledger.yaml", object_kind: "VirtualService", object_name: "payments-to-ledger", field: "spec.http[0].retries.attempts", previous_value: "0", current_value: "2", commit_sha: hex(rng, 7), author: "imran.chowdhury@kolapata.example", author_kind: "human", merged_by: "rakib.hasan@kolapata.example", committed_at: bst(WINDOW_START_MS - 26 * 60 * MIN), merged_at: bst(WINDOW_START_MS - 26 * 60 * MIN + 5 * MIN), synced_at: bst(WINDOW_START_MS - 26 * 60 * MIN + 6 * MIN), message: "enable retries on 5xx for ledger writes", is_emergency: false },
    ],
    context: {
      pods: { "payments-api": { desired: 6, ready: 6, restarts: 0, names: pods }, "ledger-service": { desired: 8, ready: 8, restarts: 0 } },
      gitops: { controller: "argocd-mesh", repository: "infra/mesh", self_heal: false, sync_window: null },
      retry_policy: { route: "payments-to-ledger", retry_on: "5xx", max_retries: 2 },
      change_records: [],
    },
  };
}

function scenarioE(): Scenario {
  const rng = mulberry32(SEED ^ hashStr("E"));
  const ids = new Ids(rng, "E");
  const pods = makePods(rng, "payments-api", 6);
  const crashed = pods[3];
  const healthy = pods.filter((p) => p !== crashed);
  const rows: Row[] = [];
  const crashedHits = new Set([...sampleIndices(rng, 400, 6)]); // a few requests reach it before ejection
  for (let i = 0; i < N; i++) {
    const r = baseRow(rng, i, healthy);
    if (crashedHits.has(i)) {
      r[12] = crashed;
      setError(r, 503, "UF", int(rng, 1, 3));
    }
    rows.push(r);
  }
  const t = hex(rng, 32);
  return {
    id: "E",
    title: "One pod crashed",
    exercises: { requirements: ["R3"], decisions: ["D1", "D2"] },
    description: "One of six payments-api pods is in CrashLoopBackOff; the other five serve all traffic. Negligible user impact.",
    rows,
    metric_series: [
      metric(ids, "http_requests_total", { ...EDGE, rollout: "stable" }, N),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "503", response_flags: "UF" }, 6),
      metric(ids, "kube_pod_container_status_restarts_total", { pod: crashed, container: "payments-api" }, 9),
      metric(ids, "kube_pod_status_ready", { pod: crashed }, 0),
      metric(ids, "kube_deployment_status_replicas_ready", { deployment: "payments-api", desired: "6" }, 5),
      metric(ids, "outlier_detection_ejections_active", { reporter: "gateway-edge", cluster: "outbound|8080||payments-api.payments.svc.cluster.local" }, 1),
    ],
    log_lines: [
      { id: ids.next("LOG"), timestamp: bst(WINDOW_START_MS + 4_000), service: "kubelet", level: "warning", message: `Back-off restarting failed container payments-api in pod ${crashed} (CrashLoopBackOff); last state: Terminated, reason: OOMKilled, exit code 137` },
    ],
    trace_spans: [
      { id: ids.next("SPN"), trace_id: t, span_id: hex(rng, 16), parent_span_id: null, service: "gateway-edge", span_kind: "CLIENT", status_code: 503, attributes: { "peer.service": "payments-api", "envoy.response_flags": "UF", "net.peer.name": crashed } },
    ],
    config_revisions: [],
    context: {
      pods: { "payments-api": { desired: 6, ready: 5, restarts: 9, names: pods, not_ready: [{ name: crashed, reason: "CrashLoopBackOff", last_termination: "OOMKilled" }] } },
      gitops: { controller: "argocd-services", repository: "infra/services", self_heal: false, sync_window: null },
      change_records: [],
    },
  };
}

function scenarioF(): Scenario {
  const rng = mulberry32(SEED ^ hashStr("F"));
  const ids = new Ids(rng, "F");
  const pods = makePods(rng, "payments-api", 6);
  const failures = 4260;
  const rows = poolCollapseRows(rng, failures, pods);
  const ev = poolCollapseEvidence(rng, ids, rows);
  const humanAt = WINDOW_END_MS - 22 * MIN; // 22 minutes before evaluation
  const chg = `CHG-${int(rng, 4000, 4999)}`;
  return {
    id: "F",
    title: "A human just changed it",
    exercises: { requirements: ["R4", "R5"], decisions: ["D3"] },
    description: "An on-call engineer cut ledger-service maxConnections 200→20 22 minutes ago under a declared emergency (EMERGENCY- commit, open change record).",
    rows,
    metric_series: poolCollapseMetrics(ids, failures),
    log_lines: [ev.logs[0]],
    trace_spans: [ev.spans[0], ev.spans[2]],
    config_revisions: [
      { id: ids.next("CFG"), source: "git", repository: "infra/mesh", path: "destinationrules/ledger-service.yaml", object_kind: "DestinationRule", object_name: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections", previous_value: "100", current_value: "200", commit_sha: hex(rng, 7), author: "capacity-bot", author_kind: "bot", merged_by: "capacity-bot", committed_at: bst(WINDOW_START_MS - 3 * 1440 * MIN), merged_at: bst(WINDOW_START_MS - 3 * 1440 * MIN + MIN), synced_at: bst(WINDOW_START_MS - 3 * 1440 * MIN + 2 * MIN), message: "chore: raise ledger pool for Q4 volume", is_emergency: false },
      { id: ids.next("CFG"), source: "git", repository: "infra/mesh", path: "destinationrules/ledger-service.yaml", object_kind: "DestinationRule", object_name: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections", previous_value: "200", current_value: "20", commit_sha: hex(rng, 7), author: "tanvir.hossain@kolapata.example", author_kind: "human", merged_by: "tanvir.hossain@kolapata.example", committed_at: bst(humanAt), merged_at: bst(humanAt + 40_000), synced_at: bst(humanAt + 90_000), message: `EMERGENCY-${chg.slice(4)}: cap ledger upstream connections, ledger DB saturated by settlement batch`, is_emergency: true, change_record_id: chg },
    ],
    context: {
      pods: { "payments-api": { desired: 6, ready: 6, restarts: 0, names: pods }, "ledger-service": { desired: 8, ready: 8, restarts: 0 } },
      gitops: { controller: "argocd-mesh", repository: "infra/mesh", self_heal: false, sync_window: null },
      change_records: [{ id: chg, type: "emergency", opened_by: "tanvir.hossain@kolapata.example", opened_at: bst(humanAt - 2 * MIN), status: "open", summary: "ledger DB saturation from settlement batch overlap" }],
    },
  };
}

function scenarioG(): Scenario {
  const rng = mulberry32(SEED ^ hashStr("G"));
  const ids = new Ids(rng, "G");
  const pods = makePods(rng, "payments-api", 6);
  const failures = 4260;
  const rows = poolCollapseRows(rng, failures, pods);
  const ev = poolCollapseEvidence(rng, ids, rows);
  const at = WINDOW_START_MS - 3 * 60 * MIN;
  return {
    id: "G",
    title: "Two controllers fight",
    exercises: { requirements: ["R4", "R5"], decisions: ["D3"] },
    description: "A bot lowered maxConnections 200→20 three hours ago; the GitOps controller has self-heal on infra/mesh and reverts any out-of-band change within ~30 s.",
    rows,
    metric_series: poolCollapseMetrics(ids, failures, [
      metric(ids, "argocd_app_info", { name: "mesh-config", repo: "infra/mesh", sync_status: "Synced", self_heal: "true", reconcile_interval_seconds: "30" }, 1),
    ]),
    log_lines: [
      ev.logs[0],
      { id: ids.next("LOG"), timestamp: bst(WINDOW_START_MS - 40 * MIN), service: "argocd-application-controller", level: "info", message: `level=info application=mesh-config msg="Self-heal: live state of DestinationRule/payments/ledger-service differed from Git; re-applied desired state" automated.selfHeal=true` },
    ],
    trace_spans: [ev.spans[0], ev.spans[2]],
    config_revisions: [
      { id: ids.next("CFG"), source: "git", repository: "infra/mesh", path: "destinationrules/ledger-service.yaml", object_kind: "DestinationRule", object_name: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections", previous_value: "200", current_value: "20", commit_sha: hex(rng, 7), author: "mesh-autotuner[bot]", author_kind: "bot", merged_by: "mesh-autotuner[bot]", committed_at: bst(at), merged_at: bst(at + MIN), synced_at: bst(at + 2 * MIN), message: "chore(autotune): rightsize ledger pool per capacity model v7", is_emergency: false },
    ],
    context: {
      pods: { "payments-api": { desired: 6, ready: 6, restarts: 0, names: pods }, "ledger-service": { desired: 8, ready: 8, restarts: 0 } },
      gitops: { controller: "argocd-mesh", repository: "infra/mesh", self_heal: true, reconcile_interval_seconds: 30, managed_paths: ["destinationrules/", "virtualservices/"], sync_window: null },
      change_records: [],
    },
  };
}

function scenarioH(): Scenario {
  const rng = mulberry32(SEED ^ hashStr("H"));
  const ids = new Ids(rng, "H");
  const pods = makePods(rng, "payments-api", 6);
  const rows: Row[] = [];
  for (let i = 0; i < N; i++) {
    const r = baseRow(rng, i, pods);
    setError(r, 503, "UH", int(rng, 0, 2));
    rows.push(r);
  }
  const t = hex(rng, 32), c = hex(rng, 16);
  const ts = WINDOW_START_MS + 61_000;
  const at = WINDOW_START_MS - 2 * MIN;
  return {
    id: "H",
    title: "The remediation fails",
    exercises: { requirements: ["R5", "R6"], decisions: ["D3"] },
    description: "Outlier detection ejects every ledger-service host (503 UH on 100% of requests); the previous revision is also broken, so a rollback does not recover the service.",
    rows,
    metric_series: [
      metric(ids, "http_requests_total", { ...EDGE, rollout: "stable" }, N),
      metric(ids, "http_requests_errors_total", { ...EDGE, rollout: "stable", status: "503", response_flags: "UH" }, N),
      metric(ids, "outlier_detection_ejections_active", { reporter: "payments-api", cluster: LEDGER_CLUSTER }, 8),
      metric(ids, "upstream_rq_total", { reporter: "payments-api", cluster: LEDGER_CLUSTER }, 0),
      metric(ids, "kube_deployment_status_replicas_ready", { deployment: "ledger-service", desired: "8" }, 8),
    ],
    log_lines: [
      { id: ids.next("LOG"), timestamp: bst(ts), service: "payments-api", level: "warning", message: accessLog(ts, "POST", "/v1/ledger/entries", 503, "UH", "no_healthy_upstream", rows[6100][10], "-"), trace_id: t },
      { id: ids.next("LOG"), timestamp: bst(ts + 500), service: "payments-api", level: "error", message: "health: 8/8 ledger-service hosts ejected by outlier detection (consecutive_5xx); max_ejection_percent=100" },
    ],
    trace_spans: [
      { id: ids.next("SPN"), trace_id: t, span_id: hex(rng, 16), parent_span_id: null, service: "gateway-edge", span_kind: "SERVER", status_code: 503, attributes: { "http.route": "/v1/payments/charge", "http.response.status_code": 503 } },
      { id: ids.next("SPN"), trace_id: t, span_id: c, parent_span_id: null, service: "payments-api", span_kind: "CLIENT", status_code: 503, attributes: { "peer.service": "ledger-service", "envoy.response_flags": "UH" } },
    ],
    config_revisions: [
      { id: ids.next("CFG"), source: "git", repository: "infra/mesh", path: "destinationrules/ledger-service.yaml", object_kind: "DestinationRule", object_name: "ledger-service", field: "trafficPolicy.outlierDetection.consecutive5xxErrors", previous_value: "2", current_value: "1", commit_sha: hex(rng, 7), author: "mesh-autotuner[bot]", author_kind: "bot", merged_by: "mesh-autotuner[bot]", committed_at: bst(at - 2 * MIN), merged_at: bst(at - MIN), synced_at: bst(at), message: "chore(autotune): tighten ledger outlier detection", is_emergency: false },
    ],
    context: {
      pods: { "payments-api": { desired: 6, ready: 6, restarts: 0, names: pods }, "ledger-service": { desired: 8, ready: 8, restarts: 0 } },
      gitops: { controller: "argocd-mesh", repository: "infra/mesh", self_heal: false, sync_window: null },
      simulation: { rollback_restores_service: false, note: "previous revision (consecutive5xxErrors=2, maxEjectionPercent=100) also ejects every host under this load" },
      change_records: [],
    },
  };
}

// ---------- write ----------
function write(s: Scenario) {
  const file = `scenario-${s.id}.compact.json`;
  const doc = {
    scenario: { id: s.id, title: s.title, description: s.description, exercises: s.exercises },
    generator: { script: "scripts/fixtures/generate.ts", seed: SEED, reading: "Part II corrected (Section 17)" },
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
  writeFileSync(resolve(OUT, file), JSON.stringify(doc));
  return {
    id: s.id, title: s.title, file, exercises: s.exercises,
    counts: {
      request_observations: s.rows.length, metric_series: s.metric_series.length, log_lines: s.log_lines.length,
      trace_spans: s.trace_spans.length, config_revisions: s.config_revisions.length,
    },
  };
}

mkdirSync(OUT, { recursive: true });
const index = [scenarioA, scenarioB, scenarioC, scenarioD, scenarioE, scenarioF, scenarioG, scenarioH].map((f) => write(f()));
writeFileSync(resolve(OUT, "index.json"), JSON.stringify({ seed: SEED, scenarios: index }, null, 2));
for (const s of index) console.log(`scenario ${s.id}  ${s.counts.request_observations.toString().padStart(6)} rows  ${s.title}`);
console.log(`wrote ${index.length} scenarios to ${OUT} (seed ${SEED})`);
