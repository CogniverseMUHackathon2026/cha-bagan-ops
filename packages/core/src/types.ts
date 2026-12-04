// Domain records. Field meanings follow Section 10 of the statement; names are camelCase here.
// Timestamps are stored as epoch milliseconds (UTC) and only formatted to BST (+06:00) for display.

export type Outcome = "success" | "error";

/** One request attempt as seen on the edge request path. */
export interface RequestObservation {
  id: string;
  tsMs: number;
  route: string;
  service: string;
  outcome: Outcome;
  attemptNumber: number;
  isCanary: boolean;
  meshRejected: boolean;
  latencyMs: number;
  statusCode?: number;
  /** Envoy RESPONSE_FLAGS, e.g. "UO", "UH", "UT", "URX", "RL", "-" */
  responseFlags?: string;
  /** Logical request id shared by every retry attempt of the same user request. */
  requestId?: string;
  merchantId?: string;
  pod?: string;
}

export interface MetricSample {
  id: string;
  name: string;
  labels: Record<string, string>;
  windowStartMs: number;
  windowEndMs: number;
  value: number;
}

export interface LogLine {
  id: string;
  tsMs: number;
  service: string;
  level: string;
  message: string;
  traceId?: string;
}

export interface TraceSpan {
  id: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string | null;
  service: string;
  spanKind: "CLIENT" | "SERVER" | "INTERNAL";
  statusCode?: number;
  attributes: Record<string, string | number | boolean>;
}

export type PrincipalKind = "human" | "bot" | "service_account";
export type ChangeSource = "git" | "gitops" | "k8s_audit" | "feature_flag";

export interface ConfigRevision {
  id: string;
  source: ChangeSource;
  repository: string;
  path: string;
  objectKind: string;
  objectName: string;
  field: string;
  previousValue: string;
  currentValue: string;
  commitSha: string;
  author: string;
  authorKind: PrincipalKind;
  mergedBy?: string;
  committedAtMs: number;
  mergedAtMs?: number;
  syncedAtMs?: number;
  message: string;
  isEmergency: boolean;
  changeRecordId?: string;
}

export interface ServiceInfo {
  id: string;
  name: string;
  owner: string;
  edgePath: boolean;
  notes?: string;
}
