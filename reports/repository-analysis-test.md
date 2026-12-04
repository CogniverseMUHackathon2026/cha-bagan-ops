# Repository analysis: test report

Files: `tests/gitops/yaml.test.ts`, `tests/gitops/analyze.test.ts`, the scan case in `tests/gitops/saga-local.test.ts`.
Run: `npx vitest run tests/gitops` on 2026-12-05.

## Parser

| Case | Result |
|---|---|
| Multi-document Istio + ConfigMap stream, a line number for every field | PASS |
| Scalars resolved as Kubernetes does (YAML 1.1 booleans, quoted "8080" stays a string, numbers, null) | PASS |
| Invalid YAML → error with its line, no partial object | PASS |
| Duplicate keys and tabs → errors | PASS |
| Anchors, aliases, tags → "unsupported", never expanded | PASS |
| File over 512 KB → not parsed, reported | PASS |
| Empty file → no documents, no errors | PASS |
| JSON with line numbers; invalid JSON reports its line | PASS |
| Nested sequences of mappings (Deployment containers) | PASS |

## Rules

| Case | Expectation | Result |
|---|---|---|
| Valid manifests | no syntax/schema findings | PASS |
| Invalid YAML | critical `syntax.*` finding at the right line | PASS |
| Deployment without required fields / probes / requests / memory limit | findings on the right object and line | PASS |
| Service selector matching nothing; targetPort not exposed | both found | PASS |
| DestinationRule pool, **no evidence** | not judged (listed under "not judged"), no finding | PASS |
| DestinationRule pool, demand + history | finding; suggestion = the value before the cut, from that commit | PASS |
| Demand above the limit, no history value covering it | high finding, **no suggested value** (never invented) | PASS |
| VirtualService: retries × perTryTimeout > timeout, aggressive retries, weights ≠ 100, undefined subset | all found | PASS |
| GitOps: two controllers on one path, self-heal ownership, duplicate objects, drift vs live (labelled SIMULATED when live is simulated) | all found | PASS |
| Kustomize missing resource; Helm Chart missing fields, `image.tag: latest` | found | PASS |
| Committed Secret object; plaintext credential in a ConfigMap | found, values redacted | PASS |
| Empty repository | no findings, no crash | PASS |
| 2,000 manifests | scanned within the test timeout, stable finding ids | PASS |
| Scenario A repository (real Git) with the scenario A run | app roots `infra/mesh`, `infra/services` detected from Argo CD Applications; `istio.connection_pool_sharp_reduction` on `maxConnections` (L11) and `http1MaxPendingRequests` (L13) of `infra/mesh/destinationrules/ledger-service.yaml`, with the commit (history) and `MET-A593` (telemetry) as evidence | PASS |

Observed on scenario A: the peak `upstream_cx_active` in the window is 20, equal to the new limit (the limit itself caps
the metric). The analysis therefore reports a *sharp reduction* with medium confidence rather than claiming demand
exceeds the limit: saturation at the cap is not proof of higher demand. The incident attribution (which also reads the
overflow counters and 503 UO responses) is what names the cause.
