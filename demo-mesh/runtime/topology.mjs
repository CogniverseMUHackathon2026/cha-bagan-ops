// Shared topology of the demo mesh. Service ids match config/platform.json exactly, so the platform's
// dependency graph, owners and edge path apply to the live traffic unchanged.

export const NAMESPACE = "payments";

/** Each service is one real Node process (one "pod") listening on its own port. */
export const SERVICES = {
  "gateway-edge": { port: 7100, upstreams: ["payments-api"] },
  "payments-api": { port: 7101, upstreams: ["ledger-service", "kyc-service", "fx-rates-service"] },
  "ledger-service": { port: 7102, upstreams: [] },
  "kyc-service": { port: 7103, upstreams: [] },
  "fx-rates-service": { port: 7104, upstreams: [] },
};

export const SERVICE_IDS = Object.keys(SERVICES);

/** Where the user-visible indicator is measured, and the service the edge routes to. */
export const EDGE = { gateway: "gateway-edge", service: "payments-api" };

/** VirtualService that governs each caller → upstream route (name "<caller>-to-<upstream>", the platform's routeTemplate). */
export const VIRTUAL_SERVICES = {
  "gateway-edge>payments-api": "edge-to-payments-api",
  "payments-api>ledger-service": "payments-to-ledger",
  "payments-api>kyc-service": "payments-to-kyc",
  "payments-api>fx-rates-service": "payments-to-fx-rates",
};

/** The gateway's local rate limiter (EnvoyFilter). */
export const RATE_LIMIT_FILTER = "edge-local-ratelimit";

/** Envoy cluster name for calls to `service`. */
export const clusterName = (service) => `outbound|8080||${service}.${NAMESPACE}.svc.cluster.local`;

/** ConfigMap delivered to a service as ctx.config. */
export const configMapOf = (service) => `${service}-config`;

/** Mesh directory → Kubernetes kind (the directory name is the resource plural). */
export const MESH_KINDS = {
  destinationrules: "DestinationRule",
  virtualservices: "VirtualService",
  envoyfilters: "EnvoyFilter",
  configmaps: "ConfigMap",
};
