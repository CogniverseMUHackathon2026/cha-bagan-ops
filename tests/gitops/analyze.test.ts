// Test B — configuration scanning (core/gitops/analyze.ts over adapter-parsed files).
import { describe, expect, it } from "vitest";
import { analyzeRepository, REDACTED, type ParsedFile } from "@ops/core";
import { parseManifestFile } from "@ops/adapters/src/gitops/yaml";

const files = (m: Record<string, string>): ParsedFile[] => Object.entries(m).map(([p, t]) => parseManifestFile(p, t));
const run = (m: Record<string, string>, extra: Partial<Parameters<typeof analyzeRepository>[0]> = {}) =>
  analyzeRepository({ repository: "acme/gitops", branch: "main", files: files(m), ...extra });

const GOOD_DEPLOY = `apiVersion: apps/v1
kind: Deployment
metadata: {name: ledger-service, namespace: payments}
spec:
  replicas: 3
  selector: {matchLabels: {app: ledger-service}}
  template:
    metadata: {labels: {app: ledger-service}}
    spec:
      containers:
      - name: ledger
        image: ledger:3.8.1
        ports: [{containerPort: 8080, name: http}]
        readinessProbe: {httpGet: {path: /ready, port: 8080}}
        livenessProbe: {httpGet: {path: /live, port: 8080}}
        resources:
          requests: {cpu: 250m, memory: 256Mi}
          limits: {memory: 512Mi}
`;
const DR = (max: number) => `apiVersion: networking.istio.io/v1
kind: DestinationRule
metadata: {name: ledger-service, namespace: payments}
spec:
  host: ledger-service.payments.svc.cluster.local
  trafficPolicy:
    connectionPool:
      tcp: {maxConnections: ${max}}
      http: {http1MaxPendingRequests: 10}
`;

describe("configuration scanning", () => {
  it("valid, well-formed manifests: no syntax or schema findings", () => {
    const r = run({ "infra/services/ledger.yaml": GOOD_DEPLOY });
    expect(r.findings.filter((f) => f.category === "syntax" || f.category === "schema")).toEqual([]);
    expect(r.objects).toBe(1);
  });

  it("invalid YAML: a critical syntax finding at the right line", () => {
    const r = run({ "infra/bad.yaml": "apiVersion: v1\nkind: Service\nmetadata:\n  name: x\n bad: 1\n" });
    const f = r.findings.find((x) => x.rule === "syntax.invalid_yaml")!;
    expect(f).toMatchObject({ severity: "critical", path: "infra/bad.yaml", line: 5 });
  });

  it("missing Kubernetes fields and probes are found on the right object and line", () => {
    const r = run({
      "d.yaml": `apiVersion: apps/v1
kind: Deployment
metadata: {name: api}
spec:
  replicas: "three"
  selector: {matchLabels: {app: api}}
  template:
    metadata: {labels: {app: other}}
    spec:
      containers:
      - name: api
        image: api:1
`,
      "noname.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata: {}\ndata: {PORT: 8080}\n",
    });
    const rules = r.findings.map((f) => `${f.rule}@${f.path}:${f.line}`);
    expect(rules).toContain("schema.invalid_type@d.yaml:5");
    expect(rules).toContain("k8s.selector_template_mismatch@d.yaml:6");
    expect(rules).toContain("k8s.missing_readiness_probe@d.yaml:11");
    expect(rules).toContain("k8s.missing_resource_requests@d.yaml:11");
    expect(rules).toContain("schema.missing_required_field@noname.yaml:3");
    expect(r.findings.find((f) => f.rule === "k8s.configmap_non_string_value")).toMatchObject({ field: "data.PORT", suggestedValue: '"8080"' });
  });

  it("a Service whose selector matches no workload, and a targetPort the container does not expose", () => {
    const r = run({
      "deploy.yaml": GOOD_DEPLOY,
      "svc.yaml": `apiVersion: v1
kind: Service
metadata: {name: ledger, namespace: payments}
spec:
  selector: {app: ledger}
  ports: [{port: 80, targetPort: 8080}]
---
apiVersion: v1
kind: Service
metadata: {name: ledger-ok, namespace: payments}
spec:
  selector: {app: ledger-service}
  ports: [{port: 80, targetPort: 9090}]
`,
    });
    expect(r.findings.find((f) => f.rule === "k8s.service_selector_matches_nothing")).toMatchObject({ objectName: "ledger", line: 5, confidence: "medium" });
    expect(r.findings.find((f) => f.rule === "k8s.service_target_port_not_exposed")).toMatchObject({ objectName: "ledger-ok", currentValue: "9090", suggestedValue: "8080" });
  });

  it("DestinationRule pool: with no evidence it is not judged; with demand + history it is, and the suggestion is the pre-change value", () => {
    const noEvidence = run({ "infra/mesh/dr.yaml": DR(20) });
    expect(noEvidence.findings.filter((f) => f.category === "istio")).toEqual([]);
    expect(noEvidence.notJudged.join("\n")).toMatch(/maxConnections=20 .* not judged \(no demand telemetry for ledger-service\)/);

    const r = run(
      { "infra/mesh/dr.yaml": DR(20) },
      {
        demand: [{ service: "ledger-service", peakConcurrent: 140, evidenceId: "MET-17", detail: "peak upstream_cx_active 140" }],
        history: [{ objectKey: "DestinationRule/payments/ledger-service", field: "spec.trafficPolicy.connectionPool.tcp.maxConnections", before: "200", after: "20", commitSha: "bf73210", committedAtMs: 1, author: "farhana" }],
      },
    );
    const f = r.findings.find((x) => x.rule === "istio.connection_pool_below_observed_demand")!;
    expect(f).toMatchObject({ severity: "high", currentValue: "20", suggestedValue: "200", line: 8, confidence: "high" });
    expect(f.evidence.map((e) => e.ref)).toEqual(expect.arrayContaining(["MET-17", "bf73210"]));
  });

  it("demand above the limit but no history value covering it: high finding with NO invented suggestion", () => {
    const r = run({ "dr.yaml": DR(20) }, { demand: [{ service: "ledger-service", peakConcurrent: 500, evidenceId: "MET-9", detail: "peak 500" }] });
    const f = r.findings.find((x) => x.rule === "istio.connection_pool_below_observed_demand")!;
    expect(f.suggestedValue).toBeNull();
    expect(f.suggestedFix).toMatch(/no value in history covers the peak/);
  });

  it("VirtualService: retries that cannot fit the timeout, aggressive retries, weights, undefined subsets", () => {
    const r = run({
      "dr.yaml": `apiVersion: networking.istio.io/v1
kind: DestinationRule
metadata: {name: kyc}
spec:
  host: kyc
  subsets: [{name: v1, labels: {version: v1}}]
`,
      "vs.yaml": `apiVersion: networking.istio.io/v1
kind: VirtualService
metadata: {name: payments-to-kyc}
spec:
  hosts: [kyc]
  http:
  - timeout: 2s
    retries: {attempts: 5, perTryTimeout: 1s, retryOn: "5xx,reset"}
    route:
    - destination: {host: kyc, subset: v1}
      weight: 70
    - destination: {host: kyc, subset: v9}
      weight: 20
`,
    });
    const rules = r.findings.map((f) => f.rule);
    expect(rules).toEqual(expect.arrayContaining(["istio.retry_budget_exceeds_timeout", "istio.aggressive_retries", "istio.route_weights_not_100", "istio.route_to_undefined_subset"]));
  });

  it("GitOps: two controllers owning one path, self-heal ownership, duplicate objects, drift against live state", () => {
    const app = (name: string, path: string) => `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata: {name: ${name}, namespace: argocd}
spec:
  source: {repoURL: https://github.com/acme/gitops, path: ${path}}
  syncPolicy: {automated: {selfHeal: true, prune: true}}
`;
    const r = run(
      { "apps/mesh.yaml": app("mesh", "infra/mesh"), "apps/all.yaml": app("everything", "infra"), "infra/mesh/dr.yaml": DR(20), "infra/mesh/dr-copy.yaml": DR(20) },
      { live: { source: "simulated-cluster", simulated: true, fields: [{ objectKind: "DestinationRule", objectName: "ledger-service", field: "trafficPolicy.connectionPool.tcp.maxConnections", value: "200" }] } },
    );
    const rules = r.findings.map((f) => f.rule);
    expect(rules).toEqual(expect.arrayContaining(["gitops.controller_ownership_conflict", "gitops.self_heal_owner", "gitops.duplicate_object", "gitops.drift"]));
    expect(r.findings.find((f) => f.rule === "gitops.drift")!.explanation).toMatch(/SIMULATED/);
  });

  it("Kustomize missing resources, Helm chart/values checks", () => {
    const r = run({
      "k/kustomization.yaml": "resources:\n- deploy.yaml\n- missing.yaml\n",
      "k/deploy.yaml": GOOD_DEPLOY,
      "chart/Chart.yaml": "apiVersion: v2\nname: api\n",
      "chart/values.yaml": "replicaCount: two\nimage: {tag: latest}\n",
    });
    const rules = r.findings.map((f) => `${f.rule}@${f.path}`);
    expect(rules).toEqual(expect.arrayContaining(["kustomize.missing_resource@k/kustomization.yaml", "helm.chart_missing_field@chart/Chart.yaml", "schema.invalid_type@chart/values.yaml", "helm.image_tag_latest@chart/values.yaml"]));
    expect(rules).not.toContain("kustomize.missing_resource@k/deploy.yaml");
  });

  it("secrets: committed Secret objects and plaintext credentials are flagged with values redacted", () => {
    const r = run({
      "s.yaml": "apiVersion: v1\nkind: Secret\nmetadata: {name: db}\ndata: {password: aHVudGVyMg==}\n",
      "values.yaml": "db:\n  host: pg\n  password: hunter2\n  passwordRef: ${DB_PASSWORD}\n",
    });
    const secrets = r.findings.filter((f) => f.category === "secret");
    expect(secrets.map((f) => f.rule).sort()).toEqual(["secret.committed_secret_object", "secret.plaintext_value"]);
    expect(JSON.stringify(r.findings)).not.toContain("hunter2");
    expect(JSON.stringify(r.findings)).not.toContain("aHVudGVyMg==");
    expect(secrets.every((f) => f.currentValue === REDACTED)).toBe(true);
  });

  it("an empty repository: no findings, nothing crashes", () => {
    const r = run({});
    expect(r).toMatchObject({ findings: [], objects: 0, filesScanned: 0 });
  });

  it("a large repository (2,000 manifests) is scanned quickly with stable finding ids", () => {
    const m: Record<string, string> = {};
    for (let i = 0; i < 2000; i++) m[`infra/svc-${i}/deploy.yaml`] = GOOD_DEPLOY.replace("ledger-service", `svc-${i}`).replace("ledger-service", `svc-${i}`).replace("ledger-service", `svc-${i}`);
    const t0 = performance.now();
    const a = run(m);
    const ms = performance.now() - t0;
    expect(a.objects).toBe(2000);
    expect(ms).toBeLessThan(5000);
    expect(run(m).findings.map((f) => f.id)).toEqual(a.findings.map((f) => f.id));
  });
});
