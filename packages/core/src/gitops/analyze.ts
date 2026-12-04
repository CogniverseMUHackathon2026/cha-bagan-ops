// Configuration analysis over a repository snapshot: syntax, Kubernetes, Istio, Helm, Kustomize and GitOps rules.
//
// A value is never called wrong just because it differs from a generic default. Limits (connection pools, ejection)
// are judged against evidence: observed demand from telemetry, the repository's own history, the live state. With no
// evidence a limit is not reported as an issue. Every finding names its file, line, object, field and the evidence it
// rests on, and states its confidence; a suggested value is given only when the evidence supplies one.

import { diffObjects } from "./diff";
import {
  asString,
  getPath,
  isRecord,
  lineOf,
  objectKey,
  objectsOf,
  roleOf,
  stableId,
  type ManifestObject,
  type ParsedFile,
} from "./model";
import { isSecretKey, REDACTED, safeValue } from "./redact";

export type FindingSeverity = "critical" | "high" | "medium" | "low" | "info";
export type FindingCategory = "syntax" | "schema" | "kubernetes" | "istio" | "helm" | "kustomize" | "gitops" | "secret";

export interface FindingEvidence {
  kind: "file" | "history" | "telemetry" | "live_state" | "repository";
  /** An id the store can resolve: a file path@line, a commit sha, a telemetry evidence id, a live-state ref. */
  ref: string;
  detail: string;
}

export interface ConfigFinding {
  id: string;
  rule: string;
  repository: string;
  branch: string;
  path: string;
  line: number;
  objectKind: string | null;
  objectName: string | null;
  namespace: string | null;
  field: string | null;
  currentValue: string | null;
  /** Only when evidence supplies it (history, observed demand, a referenced object); never a generic default. */
  suggestedValue: string | null;
  category: FindingCategory;
  severity: FindingSeverity;
  explanation: string;
  evidence: FindingEvidence[];
  suggestedFix: string | null;
  risk: string;
  confidence: "high" | "medium" | "low";
  uncertainty: string | null;
}

/** Observed concurrency toward a service (e.g. peak upstream_cx_active), from telemetry, with its evidence id. */
export interface DemandEvidence {
  service: string;
  peakConcurrent: number;
  evidenceId: string;
  detail: string;
}

/** One field change from repository history (see history.ts). */
export interface FieldHistoryEntry {
  objectKey: string;
  field: string;
  before: string | null;
  after: string | null;
  commitSha: string;
  committedAtMs: number;
  author: string;
}

/** A value the cluster holds now (live adapter or simulated cluster). */
export interface LiveField {
  objectKind: string;
  objectName: string;
  /** spec-relative, the R10 convention. */
  field: string;
  value: string;
}

export interface AnalysisContext {
  repository: string;
  branch: string;
  files: ParsedFile[];
  history?: FieldHistoryEntry[];
  demand?: DemandEvidence[];
  live?: { source: string; simulated: boolean; fields: LiveField[] } | null;
}

export interface AnalysisResult {
  findings: ConfigFinding[];
  objects: number;
  filesScanned: number;
  byRole: Record<string, number>;
  /** What the analysis could not judge, and why (no evidence of demand, no live state ...). */
  notJudged: string[];
}

const SEV_ORDER: Record<FindingSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

/** Kubernetes duration ("1s", "250ms", "1m30s") in ms; null when it is not one. */
export function durationMs(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let total = 0;
  let matched = "";
  for (const m of v.matchAll(re)) {
    total += Number(m[1]) * (m[2] === "ms" ? 1 : m[2] === "s" ? 1000 : m[2] === "m" ? 60_000 : 3_600_000);
    matched += m[0];
  }
  return matched === v.trim() && matched !== "" ? total : null;
}

const isInt = (v: unknown) => typeof v === "number" && Number.isInteger(v);
/** The service an Istio host names: ledger-service, ledger-service.payments, ledger-service.payments.svc.cluster.local. */
export const hostService = (host: string) => host.split(".")[0];

export function analyzeRepository(ctx: AnalysisContext): AnalysisResult {
  const findings: ConfigFinding[] = [];
  const notJudged: string[] = [];
  const allPaths = new Set(ctx.files.map((f) => f.path));
  const byRole: Record<string, number> = {};
  const objects: ManifestObject[] = [];
  for (const f of ctx.files) {
    const role = roleOf(f.path, allPaths);
    byRole[role] = (byRole[role] ?? 0) + 1;
    if (role === "manifest") objects.push(...objectsOf(f));
  }

  const add = (
    o: Partial<ManifestObject> & { path: string },
    field: string | null,
    f: Omit<ConfigFinding, "id" | "repository" | "branch" | "path" | "line" | "objectKind" | "objectName" | "namespace" | "field" | "currentValue"> & {
      currentValue?: unknown;
      line?: number;
    },
  ) => {
    const current = f.currentValue === undefined ? (field && o.value ? getPath(o.value, field) : undefined) : f.currentValue;
    const cur = current === undefined ? null : safeValue(field ?? "", asString(current));
    const { currentValue: _cv, line: _ln, ...rest } = f;
    void _cv;
    void _ln;
    findings.push({
      id: stableId("FND", ctx.repository, o.path, o.kind ?? "", o.namespace ?? "", o.name ?? "", field ?? "", f.rule),
      repository: ctx.repository,
      branch: ctx.branch,
      path: o.path,
      line: f.line ?? (field && o.lines ? lineOf(o.lines, field) : (o.line ?? 1)),
      objectKind: o.kind ?? null,
      objectName: o.name ?? null,
      namespace: o.kind ? (o.namespace ?? "default") : null,
      field,
      currentValue: cur,
      ...rest,
      suggestedValue: f.suggestedValue === null ? null : safeValue(field ?? "", f.suggestedValue),
    });
  };
  const fileEv = (o: { path: string; lines?: Record<string, number>; line?: number }, field: string | null): FindingEvidence => ({
    kind: "file",
    ref: `${o.path}#L${field && o.lines ? lineOf(o.lines, field) : (o.line ?? 1)}`,
    detail: field ? `${field} as committed on ${ctx.branch}` : `as committed on ${ctx.branch}`,
  });

  // ---------------- A. syntax ----------------
  for (const f of ctx.files) {
    for (const e of f.errors) {
      add({ path: f.path }, null, {
        rule: e.kind === "unsupported" ? "syntax.unsupported_feature" : e.kind === "too_large" ? "syntax.file_too_large" : `syntax.invalid_${f.format}`,
        line: e.line,
        category: "syntax",
        severity: e.kind === "unsupported" || e.kind === "too_large" ? "info" : "critical",
        explanation:
          e.kind === "unsupported"
            ? `Not analysed: ${e.message}. The file may be valid YAML; this analyser does not interpret that feature and will not guess.`
            : e.kind === "too_large"
              ? `Not analysed: ${e.message}.`
              : `The file does not parse: ${e.message}. A GitOps controller would fail to sync it.`,
        evidence: [{ kind: "file", ref: `${f.path}#L${e.line}`, detail: e.message }],
        suggestedValue: null,
        suggestedFix: e.kind === "yaml" || e.kind === "json" ? "Fix the syntax at the reported line; validate with the controller's dry-run before merging." : null,
        risk: e.kind === "yaml" || e.kind === "json" ? "Sync fails for every object in this file." : "None from this analyser; the file is unchecked.",
        confidence: "high",
        uncertainty: null,
      });
    }
  }

  // ---------------- schema basics for every object ----------------
  for (const o of objects) {
    for (const [field, label] of [
      ["apiVersion", "apiVersion"],
      ["kind", "kind"],
      ["metadata.name", "metadata.name"],
    ] as const) {
      const v = getPath(o.value, field);
      if (typeof v !== "string" || v.trim() === "") {
        add(o, field, {
          rule: "schema.missing_required_field",
          category: "schema",
          severity: "high",
          currentValue: v === undefined ? null : v,
          explanation: `${label} is missing or not a string; the API server rejects the object.`,
          evidence: [fileEv(o, field)],
          suggestedValue: null,
          suggestedFix: `Set ${label}.`,
          risk: "The object is not applied; anything depending on it is missing.",
          confidence: "high",
          uncertainty: null,
        });
      }
    }
  }

  // Duplicate objects (two files define the same kind/namespace/name): last applied wins, a configuration conflict.
  const seen = new Map<string, ManifestObject>();
  for (const o of objects) {
    if (!o.kind || !o.name) continue;
    const k = objectKey(o);
    const first = seen.get(k);
    if (first && (first.path !== o.path || first.docIndex !== o.docIndex)) {
      add(o, null, {
        rule: "gitops.duplicate_object",
        category: "gitops",
        severity: "high",
        explanation: `${o.kind}/${o.name} in namespace ${o.namespace} is also defined in ${first.path}. The two definitions compete; which one is live depends on apply order.`,
        evidence: [fileEv(o, null), fileEv(first, null)],
        suggestedValue: null,
        suggestedFix: "Keep one definition and delete or rename the other.",
        risk: "Silent flip-flop between the two definitions on every sync.",
        confidence: "high",
        uncertainty: null,
      });
    } else seen.set(k, o);
  }

  const deployments = objects.filter((o) => o.kind === "Deployment" || o.kind === "StatefulSet" || o.kind === "DaemonSet");
  const destinationRules = objects.filter((o) => o.kind === "DestinationRule");

  // ---------------- B. Kubernetes ----------------
  for (const d of deployments) {
    const spec = getPath(d.value, "spec");
    if (!isRecord(spec)) continue;
    const replicas = spec.replicas;
    if (replicas !== undefined && (!isInt(replicas) || (replicas as number) < 0)) {
      add(d, "spec.replicas", schemaType(d, "spec.replicas", "a non-negative integer"));
    } else if (replicas === 1 && d.kind === "Deployment") {
      add(d, "spec.replicas", {
        rule: "k8s.single_replica",
        category: "kubernetes",
        severity: "low",
        explanation: "One replica: a node drain or a crash takes the workload fully down.",
        evidence: [fileEv(d, "spec.replicas")],
        suggestedValue: null,
        suggestedFix: "Run at least two replicas if this workload serves traffic; size from observed load.",
        risk: "Availability during rollouts and node maintenance.",
        confidence: "medium",
        uncertainty: "Fine for batch or singleton workloads; the analyser cannot tell which this is.",
      });
    }
    const matchLabels = getPath(spec, "selector.matchLabels");
    const tplLabels = getPath(spec, "template.metadata.labels");
    if (isRecord(matchLabels)) {
      const missing = Object.entries(matchLabels).filter(([k, v]) => !isRecord(tplLabels) || tplLabels[k] !== v);
      if (missing.length) {
        add(d, "spec.selector.matchLabels", {
          rule: "k8s.selector_template_mismatch",
          category: "kubernetes",
          severity: "high",
          currentValue: JSON.stringify(matchLabels),
          explanation: `spec.selector.matchLabels (${missing.map(([k, v]) => `${k}=${v}`).join(", ")}) is not matched by the pod template labels; the API server rejects the Deployment.`,
          evidence: [fileEv(d, "spec.selector.matchLabels"), fileEv(d, "spec.template.metadata.labels")],
          suggestedValue: null,
          suggestedFix: "Make the template labels a superset of the selector.",
          risk: "The rollout is rejected.",
          confidence: "high",
          uncertainty: null,
        });
      }
    }
    const containers = getPath(spec, "template.spec.containers");
    if (!Array.isArray(containers) || containers.length === 0) {
      add(d, "spec.template.spec.containers", {
        rule: "schema.missing_required_field",
        category: "schema",
        severity: "high",
        currentValue: null,
        explanation: "No containers in the pod template.",
        evidence: [fileEv(d, "spec.template")],
        suggestedValue: null,
        suggestedFix: "Add the container spec.",
        risk: "The object is rejected.",
        confidence: "high",
        uncertainty: null,
      });
      continue;
    }
    containers.forEach((c, i) => {
      if (!isRecord(c)) return;
      const base = `spec.template.spec.containers[${i}]`;
      const cname = typeof c.name === "string" ? c.name : `#${i}`;
      if (!c.readinessProbe) {
        add(d, base, {
          rule: "k8s.missing_readiness_probe",
          category: "kubernetes",
          severity: "medium",
          currentValue: null,
          explanation: `Container ${cname} has no readinessProbe: it receives traffic as soon as it starts, before it can serve.`,
          evidence: [fileEv(d, base)],
          suggestedValue: null,
          suggestedFix: "Add a readinessProbe on the endpoint that reflects the container's ability to serve.",
          risk: "Errors during every rollout and restart.",
          confidence: "high",
          uncertainty: null,
        });
      }
      if (!c.livenessProbe) {
        add(d, base, {
          rule: "k8s.missing_liveness_probe",
          category: "kubernetes",
          severity: "low",
          currentValue: null,
          explanation: `Container ${cname} has no livenessProbe: a hung process is not restarted.`,
          evidence: [fileEv(d, base)],
          suggestedValue: null,
          suggestedFix: "Add a livenessProbe that fails only when a restart would help (not on dependency outages).",
          risk: "A wedged container keeps its slot until someone notices.",
          confidence: "medium",
          uncertainty: "A badly chosen liveness probe causes restart storms; omitting one can be deliberate.",
        });
      }
      const req = getPath(c, "resources.requests");
      const lim = getPath(c, "resources.limits");
      if (!isRecord(req) || !("cpu" in req || "memory" in req)) {
        add(d, `${base}.resources`, {
          rule: "k8s.missing_resource_requests",
          category: "kubernetes",
          severity: "medium",
          currentValue: null,
          explanation: `Container ${cname} sets no resource requests: the scheduler cannot place it by capacity and it is first to be evicted.`,
          evidence: [fileEv(d, base)],
          suggestedValue: null,
          suggestedFix: "Set cpu and memory requests from observed usage.",
          risk: "Noisy-neighbour slowdowns and eviction under pressure.",
          confidence: "high",
          uncertainty: null,
        });
      }
      if (!isRecord(lim) || !("memory" in lim)) {
        add(d, `${base}.resources`, {
          rule: "k8s.missing_memory_limit",
          category: "kubernetes",
          severity: "low",
          currentValue: null,
          explanation: `Container ${cname} sets no memory limit: a leak can take memory from other pods on the node.`,
          evidence: [fileEv(d, base)],
          suggestedValue: null,
          suggestedFix: "Set a memory limit from observed peak usage plus headroom.",
          risk: "Node-level memory pressure.",
          confidence: "medium",
          uncertainty: "Some teams omit limits deliberately; this is a hygiene note.",
        });
      }
      const ports = Array.isArray(c.ports) ? c.ports : [];
      const seenPorts = new Set<number>();
      ports.forEach((p, j) => {
        const pf = `${base}.ports[${j}].containerPort`;
        const v = isRecord(p) ? p.containerPort : undefined;
        if (!isInt(v) || (v as number) < 1 || (v as number) > 65535) add(d, pf, schemaType(d, pf, "an integer 1..65535"));
        else if (seenPorts.has(v as number)) {
          add(d, pf, {
            rule: "k8s.duplicate_container_port",
            category: "kubernetes",
            severity: "medium",
            explanation: `containerPort ${v} is declared twice in ${cname}.`,
            evidence: [fileEv(d, pf)],
            suggestedValue: null,
            suggestedFix: "Remove the duplicate port entry.",
            risk: "Ambiguous port naming for Services and probes.",
            confidence: "high",
            uncertainty: null,
          });
        } else seenPorts.add(v as number);
      });
    });
  }

  for (const s of objects.filter((o) => o.kind === "Service")) {
    const selector = getPath(s.value, "spec.selector");
    if (!isRecord(selector) || Object.keys(selector).length === 0) continue; // headless/external services select nothing on purpose
    const sameNs = deployments.filter((d) => d.namespace === s.namespace);
    if (sameNs.length === 0) {
      notJudged.push(`Service ${s.namespace}/${s.name}: selector not checked, no workloads for namespace ${s.namespace} in this repository`);
      continue;
    }
    const matching = sameNs.filter((d) => {
      const labels = getPath(d.value, "spec.template.metadata.labels");
      return isRecord(labels) && Object.entries(selector).every(([k, v]) => labels[k] === v);
    });
    if (matching.length === 0) {
      add(s, "spec.selector", {
        rule: "k8s.service_selector_matches_nothing",
        category: "kubernetes",
        severity: "high",
        currentValue: JSON.stringify(selector),
        explanation: `Service ${s.name} selects ${Object.entries(selector).map(([k, v]) => `${k}=${v}`).join(", ")}, which no workload in namespace ${s.namespace} in this repository carries: it has no endpoints.`,
        evidence: [fileEv(s, "spec.selector"), ...sameNs.slice(0, 3).map((d) => ({ kind: "repository" as const, ref: `${d.path}#L${lineOf(d.lines, "spec.template.metadata.labels")}`, detail: `${d.kind}/${d.name} pod labels ${JSON.stringify(getPath(d.value, "spec.template.metadata.labels") ?? {})}` }))],
        suggestedValue: null,
        suggestedFix: "Align the selector with the pod template labels of the intended workload.",
        risk: "Every request to the Service fails (no endpoints).",
        confidence: "medium",
        uncertainty: "A workload defined outside this repository (another repo, a Helm chart) may carry the labels.",
      });
      continue;
    }
    const ports = getPath(s.value, "spec.ports");
    if (!Array.isArray(ports)) continue;
    const containerPorts = matching.flatMap((d) => {
      const cs = getPath(d.value, "spec.template.spec.containers");
      return Array.isArray(cs) ? cs.flatMap((c) => (isRecord(c) && Array.isArray(c.ports) ? c.ports.filter(isRecord) : [])) : [];
    });
    ports.forEach((p, j) => {
      if (!isRecord(p)) return;
      const target = p.targetPort ?? p.port;
      const field = `spec.ports[${j}].targetPort`;
      const ok =
        typeof target === "number"
          ? containerPorts.some((cp) => cp.containerPort === target)
          : typeof target === "string"
            ? containerPorts.some((cp) => cp.name === target)
            : true;
      if (!ok && containerPorts.length > 0) {
        add(s, field, {
          rule: "k8s.service_target_port_not_exposed",
          category: "kubernetes",
          severity: "high",
          currentValue: target,
          explanation: `targetPort ${String(target)} is not a container port of the selected workload(s) (${containerPorts.map((cp) => cp.name ?? cp.containerPort).join(", ")}).`,
          evidence: [fileEv(s, field), ...matching.map((d) => ({ kind: "repository" as const, ref: `${d.path}#L${d.line}`, detail: `${d.kind}/${d.name}` }))],
          suggestedValue: containerPorts.length === 1 ? asString(typeof target === "string" ? containerPorts[0].name : containerPorts[0].containerPort) : null,
          suggestedFix: "Point targetPort at the port the container listens on.",
          risk: "Connections are refused.",
          confidence: "medium",
          uncertainty: "Ports may be added by an injected sidecar or a mutating webhook.",
        });
      }
    });
  }

  for (const cm of objects.filter((o) => o.kind === "ConfigMap")) {
    const data = getPath(cm.value, "data");
    if (!isRecord(data)) continue;
    for (const [k, v] of Object.entries(data)) {
      const field = `data.${k}`;
      if (typeof v !== "string") {
        add(cm, field, {
          rule: "k8s.configmap_non_string_value",
          category: "schema",
          severity: "high",
          explanation: `ConfigMap data values must be strings; ${k} is ${v === null ? "null" : typeof v}. The API server rejects the object (quote the value).`,
          evidence: [fileEv(cm, field)],
          suggestedValue: v === null ? null : `"${asString(v)}"`,
          suggestedFix: "Quote the value.",
          risk: "The ConfigMap is not applied; pods keep the old config or fail to start.",
          confidence: "high",
          uncertainty: null,
        });
      }
    }
  }

  // ---------------- C. Istio ----------------
  const demandBy = new Map((ctx.demand ?? []).map((d) => [d.service, d]));
  const historyFor = (o: ManifestObject, field: string) => (ctx.history ?? []).filter((h) => h.objectKey === objectKey(o) && h.field === field).sort((a, b) => b.committedAtMs - a.committedAtMs);

  for (const dr of destinationRules) {
    const host = getPath(dr.value, "spec.host");
    if (typeof host !== "string" || !host) {
      add(dr, "spec.host", { ...schemaType(dr, "spec.host", "a host name"), rule: "schema.missing_required_field", severity: "high" });
      continue;
    }
    const svc = hostService(host);
    const pools: [string, string][] = [
      ["spec.trafficPolicy.connectionPool.tcp.maxConnections", "maxConnections"],
      ["spec.trafficPolicy.connectionPool.http.http1MaxPendingRequests", "http1MaxPendingRequests"],
      ["spec.trafficPolicy.connectionPool.http.http2MaxRequests", "http2MaxRequests"],
    ];
    for (const [field, label] of pools) {
      const v = getPath(dr.value, field);
      if (v === undefined) continue;
      if (!isInt(v) || (v as number) < 1) {
        add(dr, field, schemaType(dr, field, "a positive integer"));
        continue;
      }
      const value = v as number;
      const demand = demandBy.get(svc);
      const hist = historyFor(dr, field);
      const lastCut = hist.find((h) => h.after === String(value) && h.before !== null && Number(h.before) > value);
      const evidence: FindingEvidence[] = [fileEv(dr, field)];
      if (lastCut) evidence.push({ kind: "history", ref: lastCut.commitSha, detail: `${label} ${lastCut.before} → ${lastCut.after} by ${lastCut.author}` });
      if (demand && label !== "http1MaxPendingRequests" && demand.peakConcurrent > value) {
        evidence.push({ kind: "telemetry", ref: demand.evidenceId, detail: demand.detail });
        const prev = lastCut && Number(lastCut.before) >= demand.peakConcurrent ? lastCut.before : null;
        add(dr, field, {
          rule: "istio.connection_pool_below_observed_demand",
          category: "istio",
          severity: "high",
          explanation: `${label} = ${value} for ${host}, but telemetry shows up to ${demand.peakConcurrent} concurrent connections toward ${svc}. Requests beyond the limit queue, then overflow (503 UO) at the caller's sidecar.`,
          evidence,
          suggestedValue: prev,
          suggestedFix: prev
            ? `Restore ${label} to ${prev}, the value before ${lastCut!.commitSha}, which covered the observed peak.`
            : `Raise ${label} above the observed peak of ${demand.peakConcurrent}; size it from ${svc}'s capacity (no value in history covers the peak, so none is suggested).`,
          risk: "Raising a limit sends more load to the upstream; confirm the upstream can serve it.",
          confidence: "high",
          uncertainty: null,
        });
      } else if (lastCut && Number(lastCut.before) / value >= 5) {
        add(dr, field, {
          rule: "istio.connection_pool_sharp_reduction",
          category: "istio",
          severity: "medium",
          explanation: `${label} for ${host} was cut from ${lastCut.before} to ${value} in ${lastCut.commitSha}. ${demand ? `Observed peak demand (${demand.peakConcurrent}) is within the new limit, so it is not binding now.` : "No demand evidence is available to tell whether the new limit binds."}`,
          evidence: demand ? [...evidence, { kind: "telemetry", ref: demand.evidenceId, detail: demand.detail }] : evidence,
          suggestedValue: null,
          suggestedFix: "Confirm the new limit against peak traffic (a limit can bind only at peak, hours after the change).",
          risk: "A delayed-effect outage at the next traffic peak.",
          confidence: demand ? "medium" : "low",
          uncertainty: demand ? "Peak traffic may exceed what this window observed." : "Without demand telemetry this is a lead, not a judgement.",
        });
      } else if (!demand) {
        notJudged.push(`${dr.path}: ${label}=${value} for ${host} not judged (no demand telemetry for ${svc})`);
      }
    }
    const od = getPath(dr.value, "spec.trafficPolicy.outlierDetection");
    if (isRecord(od)) {
      const consecutive = od.consecutive5xxErrors ?? od.consecutiveErrors ?? od.consecutiveGatewayErrors;
      const maxEject = od.maxEjectionPercent;
      if (consecutive === 1 && (maxEject === 100 || maxEject === undefined)) {
        const field = "spec.trafficPolicy.outlierDetection";
        add(dr, field, {
          rule: "istio.outlier_detection_can_eject_all",
          category: "istio",
          severity: "medium",
          currentValue: JSON.stringify(od),
          explanation: `Hosts of ${host} are ejected after a single error, and up to ${maxEject ?? "100 (default 10 in recent Istio)"}% may be ejected: one bad burst can empty the pool (503 UH at the caller).`,
          evidence: [fileEv(dr, field)],
          suggestedValue: null,
          suggestedFix: "Require several consecutive errors and cap maxEjectionPercent below 100.",
          risk: "Full ejection turns a partial failure into a total one.",
          confidence: "medium",
          uncertainty: "Istio's default maxEjectionPercent differs across versions; check the running version.",
        });
      }
    }
  }

  const subsetsByHost = new Map<string, Set<string>>();
  for (const dr of destinationRules) {
    const host = getPath(dr.value, "spec.host");
    const subsets = getPath(dr.value, "spec.subsets");
    if (typeof host !== "string") continue;
    const set = subsetsByHost.get(hostService(host)) ?? new Set<string>();
    if (Array.isArray(subsets)) for (const s of subsets) if (isRecord(s) && typeof s.name === "string") set.add(s.name);
    subsetsByHost.set(hostService(host), set);
  }

  for (const vs of objects.filter((o) => o.kind === "VirtualService")) {
    const http = getPath(vs.value, "spec.http");
    if (!Array.isArray(http)) continue;
    http.forEach((route, i) => {
      if (!isRecord(route)) return;
      const base = `spec.http[${i}]`;
      const timeout = durationMs(route.timeout);
      const retries = isRecord(route.retries) ? route.retries : null;
      const attempts = retries && isInt(retries.attempts) ? (retries.attempts as number) : null;
      const perTry = retries ? durationMs(retries.perTryTimeout) : null;
      if (timeout !== null && attempts !== null && perTry !== null && attempts * perTry > timeout) {
        add(vs, `${base}.retries`, {
          rule: "istio.retry_budget_exceeds_timeout",
          category: "istio",
          severity: "medium",
          currentValue: `attempts=${attempts}, perTryTimeout=${String(retries!.perTryTimeout)}, timeout=${String(route.timeout)}`,
          explanation: `${attempts} attempts × ${String(retries!.perTryTimeout)} = ${attempts * perTry} ms exceeds the route timeout of ${timeout} ms: later retries are cut off by the deadline (504 UT) after adding load.`,
          evidence: [fileEv(vs, `${base}.retries`), fileEv(vs, `${base}.timeout`)],
          suggestedValue: null,
          suggestedFix: "Make attempts × perTryTimeout fit inside the route timeout, or lower attempts.",
          risk: "Retries add upstream load without improving success.",
          confidence: "high",
          uncertainty: null,
        });
      }
      const retryOn = retries && typeof retries.retryOn === "string" ? retries.retryOn : "";
      if (attempts !== null && attempts > 3 && /5xx|gateway-error|reset|connect-failure/.test(retryOn)) {
        add(vs, `${base}.retries.attempts`, {
          rule: "istio.aggressive_retries",
          category: "istio",
          severity: "medium",
          explanation: `${attempts} retries on ${retryOn}: each failing request becomes up to ${attempts + 1} upstream attempts, amplifying load during an upstream outage (retry storm).`,
          evidence: [fileEv(vs, `${base}.retries.attempts`)],
          suggestedValue: null,
          suggestedFix: "Lower attempts and rely on a retry budget; retry only idempotent calls.",
          risk: "Metastable overload: the retries keep the upstream overloaded after the trigger is gone.",
          confidence: "medium",
          uncertainty: "Safe when the upstream has ample headroom and the calls are idempotent.",
        });
      }
      const dests = Array.isArray(route.route) ? route.route.filter(isRecord) : [];
      const weights = dests.map((d) => d.weight).filter((w) => w !== undefined);
      if (weights.length > 0 && weights.length === dests.length && weights.reduce((s: number, w) => s + (Number(w) || 0), 0) !== 100) {
        add(vs, `${base}.route`, {
          rule: "istio.route_weights_not_100",
          category: "istio",
          severity: "high",
          currentValue: weights.join("+"),
          explanation: `Route weights add up to ${weights.reduce((s: number, w) => s + (Number(w) || 0), 0)}, not 100; Istio rejects the VirtualService.`,
          evidence: [fileEv(vs, `${base}.route`)],
          suggestedValue: null,
          suggestedFix: "Make the weights add up to 100.",
          risk: "The routing change is not applied.",
          confidence: "high",
          uncertainty: null,
        });
      }
      dests.forEach((d, j) => {
        const dest = isRecord(d.destination) ? d.destination : null;
        if (!dest || typeof dest.host !== "string" || typeof dest.subset !== "string") return;
        const known = subsetsByHost.get(hostService(dest.host));
        if (known && !known.has(dest.subset)) {
          const field = `${base}.route[${j}].destination.subset`;
          add(vs, field, {
            rule: "istio.route_to_undefined_subset",
            category: "istio",
            severity: "high",
            explanation: `Routes to subset "${dest.subset}" of ${dest.host}, which no DestinationRule in this repository defines (${[...known].join(", ") || "none"}). Requests get 503 NR.`,
            evidence: [fileEv(vs, field)],
            suggestedValue: null,
            suggestedFix: "Define the subset in the DestinationRule or route to an existing one.",
            risk: "All traffic on this route fails.",
            confidence: "medium",
            uncertainty: "The DestinationRule may live in another repository.",
          });
        }
      });
    });
  }

  for (const gw of objects.filter((o) => o.kind === "Gateway")) {
    const servers = getPath(gw.value, "spec.servers");
    const listeners = getPath(gw.value, "spec.listeners");
    const list = Array.isArray(servers) ? servers : Array.isArray(listeners) ? listeners : null;
    if (!list || list.length === 0) {
      add(gw, "spec", {
        rule: "schema.gateway_without_listeners",
        category: "schema",
        severity: "high",
        currentValue: null,
        explanation: "The Gateway defines no servers/listeners; it accepts no traffic.",
        evidence: [fileEv(gw, "spec")],
        suggestedValue: null,
        suggestedFix: "Add at least one server (Istio) or listener (Gateway API).",
        risk: "Ingress for its hosts is down.",
        confidence: "high",
        uncertainty: null,
      });
    }
  }

  // ---------------- Helm and Kustomize ----------------
  for (const f of ctx.files) {
    const role = roleOf(f.path, allPaths);
    const doc = f.docs[0];
    if (!doc || !isRecord(doc.value)) continue;
    const pseudo = { path: f.path, lines: doc.lines, line: 1, value: doc.value as Record<string, unknown> };
    if (role === "helm_chart") {
      for (const req of ["apiVersion", "name", "version"]) {
        if (typeof doc.value[req] !== "string") {
          add(pseudo, req, {
            rule: "helm.chart_missing_field",
            category: "helm",
            severity: "high",
            currentValue: null,
            explanation: `Chart.yaml has no ${req}; helm refuses the chart.`,
            evidence: [fileEv(pseudo, req)],
            suggestedValue: null,
            suggestedFix: `Set ${req}.`,
            risk: "The release cannot be rendered.",
            confidence: "high",
            uncertainty: null,
          });
        }
      }
    }
    if (role === "helm_values") {
      const rc = doc.value.replicaCount;
      if (rc !== undefined && !isInt(rc)) add(pseudo, "replicaCount", { ...schemaType(pseudo, "replicaCount", "an integer"), category: "helm" });
      const tag = getPath(doc.value, "image.tag");
      if (tag === "latest") {
        add(pseudo, "image.tag", {
          rule: "helm.image_tag_latest",
          category: "helm",
          severity: "low",
          explanation: "image.tag is latest: Git no longer says which image runs, and a sync can change the running code with no commit.",
          evidence: [fileEv(pseudo, "image.tag")],
          suggestedValue: null,
          suggestedFix: "Pin an immutable tag or digest.",
          risk: "Unreviewed code changes and no clean revert.",
          confidence: "high",
          uncertainty: null,
        });
      }
    }
    if (role === "kustomization") {
      const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/") + 1) : "";
      for (const key of ["resources", "bases", "components"]) {
        const list = doc.value[key];
        if (!Array.isArray(list)) continue;
        list.forEach((r, i) => {
          if (typeof r !== "string" || /^(https?:|git@|github\.com\/)/.test(r)) return;
          const target = normalisePath(dir + r);
          const exists = allPaths.has(target) || [...allPaths].some((p) => p.startsWith(target.replace(/\/?$/, "/")));
          if (!exists) {
            add(pseudo, `${key}[${i}]`, {
              rule: "kustomize.missing_resource",
              category: "kustomize",
              severity: "high",
              explanation: `${key} lists ${r}, which does not exist in this repository at ${target}; kustomize build fails.`,
              evidence: [fileEv(pseudo, `${key}[${i}]`)],
              suggestedValue: null,
              suggestedFix: "Fix the path or add the missing file.",
              risk: "Every object of this kustomization stops syncing.",
              confidence: "high",
              uncertainty: null,
            });
          }
        });
      }
    }
  }

  // ---------------- D. GitOps ----------------
  const apps = objects.filter((o) => o.kind === "Application" && (o.apiVersion ?? "").startsWith("argoproj.io"));
  const fluxKs = objects.filter((o) => o.kind === "Kustomization" && (o.apiVersion ?? "").startsWith("kustomize.toolkit.fluxcd.io"));
  const owners: { o: ManifestObject; controller: string; path: string; selfHeal: boolean }[] = [
    ...apps.map((o) => ({
      o,
      controller: `argocd:${o.name}`,
      path: asString(getPath(o.value, "spec.source.path")),
      selfHeal: getPath(o.value, "spec.syncPolicy.automated.selfHeal") === true,
    })),
    ...fluxKs.map((o) => ({ o, controller: `flux:${o.name}`, path: asString(getPath(o.value, "spec.path")).replace(/^\.\//, ""), selfHeal: true })),
  ];
  for (let i = 0; i < owners.length; i++) {
    for (let j = i + 1; j < owners.length; j++) {
      const a = owners[i];
      const b = owners[j];
      if (!a.path || !b.path) continue;
      const pa = a.path.replace(/\/?$/, "/");
      const pb = b.path.replace(/\/?$/, "/");
      if (pa.startsWith(pb) || pb.startsWith(pa)) {
        add(b.o, null, {
          rule: "gitops.controller_ownership_conflict",
          category: "gitops",
          severity: "high",
          explanation: `${a.controller} (path ${a.path}) and ${b.controller} (path ${b.path}) both reconcile the same files. Two controllers applying one object fight each other.`,
          evidence: [fileEv(a.o, "spec"), fileEv(b.o, "spec")],
          suggestedValue: null,
          suggestedFix: "Give each controller a disjoint path.",
          risk: "Reconciliation loops and unpredictable live state.",
          confidence: "high",
          uncertainty: null,
        });
      }
    }
  }
  for (const own of owners.filter((x) => x.selfHeal)) {
    add(own.o, own.o.kind === "Application" ? "spec.syncPolicy.automated.selfHeal" : "spec.interval", {
      rule: "gitops.self_heal_owner",
      category: "gitops",
      severity: "info",
      currentValue: own.o.kind === "Application" ? "true" : asString(getPath(own.o.value, "spec.interval")),
      explanation: `${own.controller} owns ${own.path || "its source path"} with self-heal: any change made directly in the cluster is reverted. Remediation for these objects must go through Git (a pull request), never a cluster write.`,
      evidence: [fileEv(own.o, null)],
      suggestedValue: null,
      suggestedFix: null,
      risk: "A direct cluster fix silently regresses at the next reconciliation.",
      confidence: "high",
      uncertainty: null,
    });
  }

  if (ctx.live) {
    let compared = 0;
    for (const o of objects) {
      if (!o.kind || !o.name) continue;
      for (const lf of ctx.live.fields.filter((f) => f.objectKind === o.kind && f.objectName === o.name)) {
        const repoValue = getPath(o.value, `spec.${lf.field}`);
        if (repoValue === undefined) continue;
        compared++;
        if (asString(repoValue) !== lf.value) {
          const field = `spec.${lf.field}`;
          add(o, field, {
            rule: "gitops.drift",
            category: "gitops",
            severity: "high",
            explanation: `Live ${o.kind}/${o.name} holds ${lf.field} = ${safeValue(field, lf.value)}, Git holds ${safeValue(field, asString(repoValue))}. ${ctx.live.simulated ? "Live state is SIMULATED." : `Live state from ${ctx.live.source}.`} An out-of-band change, a failed sync, or a sync not yet run.`,
            evidence: [fileEv(o, field), { kind: "live_state", ref: `${ctx.live.source}:${o.kind}/${o.name}:${lf.field}`, detail: `live value ${safeValue(field, lf.value)}${ctx.live.simulated ? " (simulated)" : ""}` }],
            suggestedValue: null,
            suggestedFix: "Find who changed the live object; reconcile through Git. Do not patch the cluster.",
            risk: "With self-heal on, the live value flips back at the next sync.",
            confidence: ctx.live.simulated ? "medium" : "high",
            uncertainty: ctx.live.simulated ? "Compared against a simulated cluster, not a real one." : null,
          });
        }
      }
    }
    if (compared === 0) notJudged.push(`Drift: no repository field overlaps the live state from ${ctx.live.source}`);
  } else {
    notJudged.push("Drift and untracked changes: no live state source connected");
  }

  // ---------------- secrets ----------------
  for (const f of ctx.files) {
    for (const d of f.docs) {
      const v = d.value;
      if (isRecord(v) && v.kind === "Secret") {
        for (const key of ["data", "stringData"]) {
          if (isRecord(v[key]) && Object.keys(v[key] as object).length > 0) {
            add({ path: f.path, lines: d.lines, line: d.lines[""] ?? 1, kind: "Secret", name: asString(getPath(v, "metadata.name")), namespace: asString(getPath(v, "metadata.namespace")) || "default", value: v }, key, {
              rule: "secret.committed_secret_object",
              category: "secret",
              severity: "critical",
              currentValue: REDACTED,
              explanation: `A Kubernetes Secret with ${key} is committed in plain text (base64 is not encryption). Values are not shown.`,
              evidence: [{ kind: "file", ref: `${f.path}#L${lineOf(d.lines, key)}`, detail: "values redacted" }],
              suggestedValue: null,
              suggestedFix: "Rotate the credential, remove it from Git history, and use Sealed Secrets / External Secrets / SOPS.",
              risk: "Anyone with repository read access holds the credential.",
              confidence: "high",
              uncertainty: null,
            });
          }
        }
        continue;
      }
      for (const [path, line] of Object.entries(d.lines)) {
        if (!path || !isSecretKey(path)) continue;
        const val = getPath(v, path);
        if (typeof val !== "string" || val.trim() === "" || /^\$\{|^\{\{/.test(val.trim())) continue;
        add({ path: f.path, lines: d.lines, line }, path, {
          rule: "secret.plaintext_value",
          category: "secret",
          severity: "critical",
          currentValue: REDACTED,
          line,
          explanation: `${path} holds what looks like a plaintext credential. The value is not shown.`,
          evidence: [{ kind: "file", ref: `${f.path}#L${line}`, detail: "value redacted" }],
          suggestedValue: null,
          suggestedFix: "Rotate it and load it from a Secret reference instead.",
          risk: "Credential exposure to everyone with read access.",
          confidence: "medium",
          uncertainty: "Key-name heuristics can flag non-secret values (e.g. a token TTL).",
        });
      }
    }
  }

  // Dedupe (same id from two rule paths) and order: severity, then file and line.
  const unique = [...new Map(findings.map((f) => [f.id, f])).values()];
  unique.sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || a.path.localeCompare(b.path) || a.line - b.line);
  return { findings: unique, objects: objects.length, filesScanned: ctx.files.length, byRole, notJudged };
}

function schemaType(o: { path: string; lines?: Record<string, number>; line?: number }, field: string, expected: string) {
  return {
    rule: "schema.invalid_type",
    category: "schema" as const,
    severity: "high" as const,
    explanation: `${field} must be ${expected}.`,
    evidence: [{ kind: "file" as const, ref: `${o.path}#L${o.lines ? lineOf(o.lines, field) : (o.line ?? 1)}`, detail: field }],
    suggestedValue: null,
    suggestedFix: `Set ${field} to ${expected}.`,
    risk: "The object is rejected or misread.",
    confidence: "high" as const,
    uncertainty: null,
  };
}

function normalisePath(p: string): string {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}

export { diffObjects };
