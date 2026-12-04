// Spec-column tolerance (Appendix A.2): request rows with only the eight official columns carry no status code,
// response flag, request id or pod. The failure mode, the failing pod and the retry chains are inferred from the
// evidence the statement does ship; rows that carry the extra columns classify exactly as before.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { chainRetryAttempts, parseScenario } from "@ops/adapters";
import {
  attribute,
  collectFlagVotes,
  factsFromRawContext,
  inferFailingPod,
  inferFailureSignals,
  type LogLine,
  type MetricSample,
  type RequestObservation,
  type TraceSpan,
} from "@ops/core";
import { config, repo } from "../helpers";

const T0 = Date.parse("2026-12-03T02:00:00+06:00");
const SPEC = ["timestamp", "route", "service", "outcome", "attempt_number", "is_canary", "mesh_rejected", "latency_ms"];

let seq = 0;
const row = (p: Partial<RequestObservation> = {}): RequestObservation => ({
  id: `REQ-${String(++seq).padStart(5, "0")}`,
  tsMs: T0,
  route: "/v1/payments/charge",
  service: "payments-api",
  outcome: "error",
  attemptNumber: 1,
  isCanary: false,
  meshRejected: false,
  latencyMs: 50,
  ...p,
});
const metric = (id: string, name: string, labels: Record<string, string>, value: number, fromMin = 0, toMin = 5): MetricSample => ({
  id, name, labels, value, windowStartMs: T0 + fromMin * 60_000, windowEndMs: T0 + toMin * 60_000,
});
const log = (id: string, message: string, service = "payments-api"): LogLine => ({ id, tsMs: T0, service, level: "warning", message });
const span = (id: string, attributes: TraceSpan["attributes"], p: Partial<TraceSpan> = {}): TraceSpan => ({
  id, traceId: "t1", spanId: id, parentSpanId: null, service: "payments-api", spanKind: "CLIENT", statusCode: 503, attributes, ...p,
});

function stripDoc(file: string, strict = false) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const doc: any = JSON.parse(readFileSync(repo(file), "utf-8"));
  const cols: string[] = doc.request_observations.columns;
  const idx = SPEC.map((c) => cols.indexOf(c));
  const full = parseScenario(JSON.parse(JSON.stringify(doc)));
  doc.request_observations = { columns: SPEC, rows: doc.request_observations.rows.map((r: unknown[]) => idx.map((i) => r[i])) };
  if (strict) {
    doc.context = {};
    for (const r of doc.config_revisions) for (const k of ["source", "author_kind", "merged_by", "merged_at", "synced_at"]) delete r[k];
  }
  return { full, spec: parseScenario(doc) };
}
const run = (s: ReturnType<typeof parseScenario>) =>
  attribute({
    requests: s.requests, metrics: s.metrics, logs: s.logs, spans: s.spans, revisions: s.revisions, facts: factsFromRawContext(s.context),
    services: config.services, dependencies: config.dependencies, safety: config.safety, evaluationMs: s.evaluationMs,
  });

describe("flag votes from the evidence paths", () => {
  it("reads an Envoy access-log line, a structured field, a labelled error counter and a span attribute", () => {
    const votes = collectFlagVotes(
      [metric("M1", "http_requests_errors_total", { reporter: "gateway-edge", service: "payments-api", status: "503", response_flags: "UO" }, 40)],
      [
        log("L1", `[2026-12-03T02:00:00.865+06:00] "POST /v1/ledger/entries HTTP/1.1" 503 UH no_healthy_upstream - "-" 0 81 2`),
        log("L2", `level=warn response_flags=UT msg="upstream timeout"`),
      ],
      [span("S1", { "peer.service": "ledger-service", "envoy.response_flags": "UF", "http.response.status_code": 503 })],
    );
    const by = (id: string) => votes.filter((v) => v.evidenceId === id).map((v) => [v.flag, v.status, v.path, v.strength, v.count]);
    expect(by("M1")).toEqual([["UO", 503, "metrics", "direct", 40]]);
    expect(by("L1")).toEqual([["UH", 503, "logs", "direct", null]]);
    expect(by("L2")[0].slice(0, 3)).toEqual(["UT", null, "logs"]);
    expect(by("S1")).toEqual([["UF", 503, "spans", "direct", null]]);
  });

  it("treats Envoy counters and reset wording as indirect votes; '-' and 2xx name nothing", () => {
    const votes = collectFlagVotes(
      [
        metric("M1", "upstream_rq_pending_overflow", { cluster: "outbound|8080||ledger-service.payments.svc.cluster.local" }, 10),
        metric("M2", "outlier_detection_ejections_active", { cluster: "outbound|8080||fx.payments.svc.cluster.local" }, 3),
        metric("M3", "upstream_rq_total", { cluster: "outbound|8080||fx.payments.svc.cluster.local" }, 0),
        metric("M4", "outlier_detection_ejections_active", { cluster: "outbound|8080||payments-api.payments.svc.cluster.local" }, 1),
        metric("M5", "http_requests_errors_total", { status: "503", response_flags: "-" }, 9),
      ],
      [log("L1", "upstream connect error or disconnect/reset before headers. reset reason: overflow")],
      [span("S1", { "envoy.response_flags": "UO" }, { statusCode: 200 })],
    );
    expect(votes.map((v) => [v.evidenceId, v.flag, v.strength])).toEqual([
      ["M1", "UO", "indirect"],
      ["M2", "UH", "indirect"], // ejections AND no request reached the cluster
      ["L1", "UO", "indirect"],
    ]);
  });
});

describe("inferFailureSignals", () => {
  it("is a no-op when the rows carry the extra columns", () => {
    const rows = [row({ statusCode: 503, responseFlags: "-" })];
    const out = inferFailureSignals({ requests: rows, metrics: [metric("M1", "http_requests_errors_total", { status: "503", response_flags: "UO" }, 1)], logs: [], spans: [] });
    expect(out.requests).toBe(rows);
    expect(out.inference.rowsLackFlags).toBe(false);
    expect(out.inference.applied).toBe(false);
  });

  it("apportions flags by metric count and window, URX to final retry attempts, and leaves the rest unflagged", () => {
    const early = [row({ tsMs: T0 + 10_000 }), row({ tsMs: T0 + 20_000 })];
    const lateFirst = row({ tsMs: T0 + 200_000 });
    const lateRetry = row({ tsMs: T0 + 200_000, attemptNumber: 2, requestId: lateFirst.id });
    lateFirst.requestId = lateFirst.id;
    const ok = row({ outcome: "success" });
    const out = inferFailureSignals({
      requests: [...early, lateFirst, lateRetry, ok],
      metrics: [
        metric("M1", "http_requests_errors_total", { service: "payments-api", status: "503", response_flags: "UO" }, 2, 0, 2),
        metric("M2", "http_requests_errors_total", { service: "payments-api", status: "503", response_flags: "URX" }, 1, 2, 5),
      ],
      logs: [],
      spans: [],
    });
    const flags = Object.fromEntries(out.requests.map((r) => [r.id, r.responseFlags]));
    expect(flags[early[0].id]).toBe("UO");
    expect(flags[early[1].id]).toBe("UO");
    expect(flags[lateRetry.id]).toBe("URX");
    expect(flags[lateFirst.id]).toBeUndefined(); // no flag in any evidence: callee corroboration decides
    expect(flags[ok.id]).toBeUndefined();
    expect(out.inference.applied).toBe(true);
    expect(out.inference.unassigned).toBe(1);
    expect(out.inference.assignments.map((a) => [a.flag, a.rows, a.basis])).toEqual([
      ["URX", 1, "final_retry_attempts"],
      ["UO", 2, "metric_count"],
    ]);
    expect(out.inference.note).toMatch(/^Mode inferred from metrics; request rows carry no response flags/);
  });

  it("scopes counted series to the canary or stable rollout", () => {
    const canary = row({ isCanary: true });
    const stable = row();
    const out = inferFailureSignals({
      requests: [canary, stable],
      metrics: [metric("M1", "http_requests_errors_total", { service: "payments-api", rollout: "stable", status: "503", response_flags: "UO" }, 5)],
      logs: [],
      spans: [],
    });
    expect(out.requests.find((r) => r.id === canary.id)!.responseFlags).toBeUndefined();
    expect(out.requests.find((r) => r.id === stable.id)!.responseFlags).toBe("UO");
  });

  it("with no counted series, applies the one mechanism that logs and spans agree on, naming both paths", () => {
    const rows = [row(), row(), row({ meshRejected: true })];
    const out = inferFailureSignals({
      requests: rows,
      metrics: [],
      logs: [log("L1", `"POST /v1/ledger/entries HTTP/1.1" 503 UH no_healthy_upstream`)],
      spans: [span("S1", { "envoy.response_flags": "UH" })],
    });
    expect(out.requests.filter((r) => r.responseFlags === "UH")).toHaveLength(2);
    expect(out.requests[2].responseFlags).toBeUndefined(); // shed rows stay rate_limited via mesh_rejected
    expect(out.inference.paths).toEqual(["logs", "spans"]);
    expect(out.inference.note).toMatch(/^Mode inferred from logs\+spans/);
  });

  it("refuses to guess between two mechanisms when nothing counts them", () => {
    const out = inferFailureSignals({
      requests: [row(), row()],
      metrics: [],
      logs: [log("L1", `"POST /x HTTP/1.1" 503 UO overflow`)],
      spans: [span("S1", { "envoy.response_flags": "UH" })],
    });
    expect(out.inference.applied).toBe(false);
    expect(out.inference.conflicts.join(" ")).toMatch(/UO and UH/);
  });

  it("prefers direct flags over Envoy counters (a pod ejection counter does not override UF)", () => {
    const out = inferFailureSignals({
      requests: [row(), row()],
      metrics: [metric("M1", "upstream_rq_pending_overflow", { cluster: "outbound|8080||ledger-service" }, 4)],
      logs: [],
      spans: [span("S1", { "envoy.response_flags": "UF", "net.peer.name": "payments-api-x-1" })],
    });
    expect(out.requests.every((r) => r.responseFlags === "UF")).toBe(true);
  });
});

describe("inferFailingPod", () => {
  const caller = "payments-api";
  const pod = "payments-api-1273a-1d2d9";
  const metrics = [
    metric("M1", "kube_pod_status_ready", { pod }, 0),
    metric("M2", "kube_pod_container_status_restarts_total", { pod, container: "payments-api" }, 9),
    metric("M3", "kube_pod_status_ready", { pod: "ledger-service-abc-1" }, 0),
  ];
  const logs = [log("L1", `Back-off restarting failed container payments-api in pod ${pod} (CrashLoopBackOff); last state: Terminated, reason: OOMKilled, exit code 137`, "kubelet")];
  const spans = [span("S1", { "peer.service": "payments-api", "envoy.response_flags": "UF", "net.peer.name": pod }, { service: "gateway-edge" })];
  const empty = factsFromRawContext({});

  it("joins readiness metrics, a failing span and the kubelet log to the one not-ready replica", () => {
    const p = inferFailingPod({ caller, requests: [row()], metrics, logs, spans, facts: empty })!;
    expect(p.pod).toBe(pod);
    expect(p.notReady).toEqual({ name: pod, reason: "CrashLoopBackOff", lastTermination: "OOMKilled" });
    expect(p.paths).toEqual(["metrics", "logs", "spans"]);
    expect(p.evidenceIds).toEqual(["M1", "M2", "L1", "S1"]);
  });

  it("returns null when rows already carry a pod, when nothing ties the pod to the failures, or when two pods are not ready", () => {
    expect(inferFailingPod({ caller, requests: [row({ pod })], metrics, logs, spans, facts: empty })).toBeNull();
    expect(inferFailingPod({ caller, requests: [row()], metrics, logs: [], spans: [], facts: empty })).toBeNull();
    const two = [...metrics, metric("M9", "kube_pod_status_ready", { pod: "payments-api-1273a-ffff" }, 0)];
    expect(inferFailingPod({ caller, requests: [row()], metrics: two, logs, spans, facts: empty })).toBeNull();
  });
});

describe("retry chains without request_id (loader tolerance)", () => {
  it("links attempt n to the open failed attempt n-1 on the same service and route", () => {
    const a1 = row({ route: "/a" });
    const b1 = row({ route: "/b", outcome: "success" });
    const a2 = row({ route: "/a", attemptNumber: 2 });
    const a3 = row({ route: "/a", attemptNumber: 3, outcome: "success" });
    const orphan = row({ route: "/c", attemptNumber: 2 });
    const rows = [a1, b1, a2, a3, orphan];
    chainRetryAttempts(rows);
    expect([a1, a2, a3].map((r) => r.requestId)).toEqual([a1.id, a1.id, a1.id]);
    expect(b1.requestId).toBe(b1.id);
    expect(orphan.requestId).toBeUndefined();
  });
});

describe("baseline fixtures cut down to the eight Appendix A columns", () => {
  it("A: pool overflow attributed to the same commit, mode inferred from metrics+logs+spans", () => {
    const { full, spec } = stripDoc("fixtures/scenario-A.compact.json");
    const f = run(full);
    const s = run(spec);
    expect(s.kind).toBe("attributed");
    expect(s.mechanism?.mode).toBe("pool_overflow");
    expect(s.cause).toEqual(f.cause);
    expect(s.modes.map((m) => [m.mode, m.attempts])).toEqual(f.modes.map((m) => [m.mode, m.attempts]));
    expect(s.modeInference?.paths).toEqual(["metrics", "logs", "spans"]);
    expect(s.mechanismNotes[0]).toMatch(/^Mode inferred from metrics\+logs\+spans; request rows carry no response flags/);
    expect(f.modeInference).toBeNull();
  });

  it("H: host ejection from the UH counter, access log and span", () => {
    const s = run(stripDoc("fixtures/scenario-H.compact.json").spec);
    expect(s.mechanism?.mode).toBe("host_ejection");
    expect(s.cause?.field).toMatch(/outlierDetection/);
  });

  it("D: retry chains rebuilt, URX on the final attempts, mesh still exonerated", () => {
    const { full, spec } = stripDoc("fixtures/scenario-D.compact.json");
    const s = run(spec);
    const f = run(full);
    expect(s.kind).toBe("external");
    expect(s.modes.map((m) => [m.mode, m.attempts, m.userVisible])).toEqual(f.modes.map((m) => [m.mode, m.attempts, m.userVisible]));
    expect(new Set(spec.requests.filter((r) => r.attemptNumber === 3).map((r) => r.requestId)).size).toBe(spec.requests.filter((r) => r.attemptNumber === 3).length);
  });

  it("E with no context at all: the crashed pod is still named from readiness metrics, span and kubelet log", () => {
    const { full, spec } = stripDoc("fixtures/scenario-E.compact.json", true);
    const s = run(spec);
    expect(s.cause).toEqual(run(full).cause);
    expect(s.mechanism?.segment).toBe("pod");
    expect(s.podInference?.paths).toEqual(["metrics", "logs", "spans"]);
  });

  it("G with no author_kind: the [bot] author is still classified as a bot", () => {
    const s = run(stripDoc("fixtures/scenario-G.compact.json", true).spec);
    expect(s.cause?.principals?.authorKind).toBe("bot");
  });
});
