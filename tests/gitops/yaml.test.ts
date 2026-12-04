// The bounded YAML/JSON reader (adapters/gitops/yaml.ts): real manifest shapes parse with a line per field;
// invalid YAML is an error with its line; features it does not read are reported as unsupported, never guessed.
import { describe, expect, it } from "vitest";
import { parseJson, parseManifestFile, parseYaml, resolvePlain } from "@ops/adapters/src/gitops/yaml";

const DR = `# ledger pool
apiVersion: networking.istio.io/v1
kind: DestinationRule
metadata:
  name: ledger-service
  namespace: payments
  labels: {app: ledger-service, tier: "backend"}
spec:
  host: ledger-service.payments.svc.cluster.local
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 20   # was 200
      http:
        http1MaxPendingRequests: 10
    outlierDetection:
      consecutive5xxErrors: 5
  subsets:
  - name: v1
    labels:
      version: v1
  - name: v2
    labels: {version: v2}
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: ledger-config
data:
  DB_POOL_SIZE: "50"
  FEATURE: on
  script: |
    #!/bin/sh
    echo "hi"

  folded: >-
    one
    two
`;

describe("YAML reader", () => {
  it("parses a multi-document Istio + ConfigMap stream with a line per field", () => {
    const f = parseYaml("infra/mesh/dr.yaml", DR);
    expect(f.errors).toEqual([]);
    expect(f.docs).toHaveLength(2);
    const dr = f.docs[0].value as any;
    expect(dr.spec.trafficPolicy.connectionPool.tcp.maxConnections).toBe(20);
    expect(dr.metadata.labels).toEqual({ app: "ledger-service", tier: "backend" });
    expect(dr.spec.subsets[1].labels.version).toBe("v2");
    expect(f.docs[0].lines["spec.trafficPolicy.connectionPool.tcp.maxConnections"]).toBe(13);
    expect(f.docs[0].lines["spec.subsets[1]"]).toBe(22);
    const cm = f.docs[1].value as any;
    expect(cm.data.DB_POOL_SIZE).toBe("50");
    expect(cm.data.FEATURE).toBe(true); // yaml.v2 (Kubernetes) reads "on" as a boolean
    expect(cm.data.script).toBe('#!/bin/sh\necho "hi"\n');
    expect(cm.data.folded).toBe("one two");
    expect(f.docs[1].lines["data.DB_POOL_SIZE"]).toBe(30);
  });

  it("resolves scalars as Kubernetes does", () => {
    expect(resolvePlain("200")).toBe(200);
    expect(resolvePlain("1.5")).toBe(1.5);
    expect(resolvePlain("~")).toBe(null);
    expect(resolvePlain("yes")).toBe(true);
    expect(resolvePlain("1s")).toBe("1s");
    expect(resolvePlain("v1.2.3")).toBe("v1.2.3");
  });

  it("invalid YAML is an error with its line, not a partial object", () => {
    const f = parseYaml("bad.yaml", "apiVersion: v1\nkind: Service\nmetadata:\n  name: x\n   bad: indent\n");
    expect(f.docs).toHaveLength(0);
    expect(f.errors[0]).toMatchObject({ kind: "yaml", line: 5 });
  });

  it("duplicate keys and tabs are errors", () => {
    expect(parseYaml("d.yaml", "a: 1\na: 2\n").errors[0]).toMatchObject({ line: 2, message: expect.stringMatching(/duplicate key/) });
    expect(parseYaml("t.yaml", "a:\n\tb: 1\n").errors[0]).toMatchObject({ line: 2, message: expect.stringMatching(/tab/) });
  });

  it("anchors, aliases and tags are reported as unsupported, never guessed", () => {
    const f = parseYaml("a.yaml", "base: &b\n  x: 1\nother: *b\n");
    expect(f.errors[0]).toMatchObject({ kind: "unsupported", line: 1 });
    expect(parseYaml("t.yaml", "x: !!str 1\n").errors[0].kind).toBe("unsupported");
  });

  it("an oversized file is not parsed", () => {
    const f = parseYaml("big.yaml", "a: " + "x".repeat(600 * 1024));
    expect(f.errors[0].kind).toBe("too_large");
    expect(f.docs).toHaveLength(0);
  });

  it("an empty file has no documents and no errors", () => {
    expect(parseYaml("e.yaml", "# nothing\n\n")).toMatchObject({ docs: [], errors: [] });
  });

  it("JSON: values and lines; invalid JSON reports its line", () => {
    const ok = parseJson("x.json", '{\n  "kind": "Service",\n  "spec": {\n    "ports": [{"port": 80}]\n  }\n}');
    expect((ok.docs[0].value as any).spec.ports[0].port).toBe(80);
    expect(ok.docs[0].lines["spec.ports"]).toBe(4);
    const bad = parseManifestFile("y.json", '{\n  "a": 1,\n  "b": \n}');
    expect(bad.errors[0]).toMatchObject({ kind: "json", line: 4 });
  });

  it("sequence of mappings with nested lists (a Deployment's containers)", () => {
    const f = parseYaml(
      "d.yaml",
      `spec:
  template:
    spec:
      containers:
        - name: api
          image: "payments-api:1.2"
          ports:
            - containerPort: 8080
              name: http
          args: ["--port", "8080"]
        - name: sidecar
          image: envoy
`,
    );
    expect(f.errors).toEqual([]);
    const c = (f.docs[0].value as any).spec.template.spec.containers;
    expect(c).toHaveLength(2);
    expect(c[0].ports[0]).toEqual({ containerPort: 8080, name: "http" });
    expect(c[0].args).toEqual(["--port", "8080"]); // quoted in the file
    expect(f.docs[0].lines["spec.template.spec.containers[0].ports[0].containerPort"]).toBe(8);
  });
});
