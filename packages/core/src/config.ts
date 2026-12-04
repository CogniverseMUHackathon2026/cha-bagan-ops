// Platform configuration shapes. Values live in config/platform.json (or the DB), never in code.

export type HistoryAssumption =
  /** The condition seen in the observed data held for the whole long window (Part I, Appendix C reading). */
  | "sustained"
  /** Time before the observed data was healthy at the same request rate (Part II errata #5 reading). */
  | "clean_prior";

export interface BurnTier {
  tier: number;
  longWindowMin: number;
  shortWindowMin: number;
  /** Burn factor that both windows must reach together. */
  threshold: number;
  action: "page" | "ticket";
}

export interface SloPolicy {
  objective: number; // e.g. 0.999
  windowDays: number; // error budget window, e.g. 30
  exclusions: string[]; // enabled exclusion rule ids, applied in this order
  historyAssumption: HistoryAssumption;
}

export interface PlatformConfig {
  services: import("./types").ServiceInfo[];
  dependencies: Record<string, string[]>;
  slo: {
    defaults: SloPolicy;
    perService: Record<string, Partial<SloPolicy>>;
  };
  burnLadder: BurnTier[];
  safety: {
    humanRecencyMinutes: number;
    emergencyPattern: string;
  };
  /** Where users enter the platform. Optional: derived from the topology when absent (older stored configs). */
  edge?: Partial<EdgeConfig>;
}

export interface EdgeConfig {
  /** The service that reports the user-visible indicator (e.g. the edge gateway). */
  gateway: string;
  /** The first service behind the gateway: the one users' requests are measured against. */
  service: string;
  /** Mesh route name for caller → upstream calls. Tokens: {caller}, {upstream} (short names, without -api/-service). */
  routeTemplate: string;
}

const DEFAULT_ROUTE_TEMPLATE = "{caller}-to-{upstream}";

/**
 * The edge of the platform, from config.edge, else derived from the topology: the gateway is the edge-path
 * service no other service depends on, and the entry service is the gateway's first edge-path dependency.
 */
export function edgeOf(config: PlatformConfig): EdgeConfig {
  const services = config.services ?? [];
  const deps = config.dependencies ?? {};
  const onEdge = new Set(services.filter((s) => s.edgePath).map((s) => s.id));
  const called = new Set(Object.values(deps).flat());
  const gateway = config.edge?.gateway ?? services.find((s) => s.edgePath && !called.has(s.id))?.id ?? services[0]?.id ?? "edge";
  const service =
    config.edge?.service ?? (deps[gateway] ?? []).find((d) => onEdge.has(d)) ?? (deps[gateway] ?? [])[0] ?? gateway;
  return { gateway, service, routeTemplate: config.edge?.routeTemplate ?? DEFAULT_ROUTE_TEMPLATE };
}

/** The edge request path as text, e.g. "gateway → api → {a, b}", built from the topology. */
export function edgePathLabel(config: PlatformConfig): string {
  const { gateway, service } = edgeOf(config);
  const onEdge = new Set((config.services ?? []).filter((s) => s.edgePath).map((s) => s.id));
  const next = (config.dependencies?.[service] ?? []).filter((d) => onEdge.has(d));
  const head = gateway === service ? gateway : `${gateway} → ${service}`;
  return next.length ? `${head} → {${next.join(", ")}}` : head;
}

const shortName = (id: string) => id.replace(/-(api|service|svc)$/, "");

/** The mesh route that carries caller → upstream calls, from a route template (see EdgeConfig.routeTemplate). */
export function routeNameFor(caller: string, upstream: string, template: string = DEFAULT_ROUTE_TEMPLATE): string {
  return template.replaceAll("{caller}", shortName(caller)).replaceAll("{upstream}", shortName(upstream));
}

export function sloPolicyFor(config: PlatformConfig, service: string = edgeOf(config).service): SloPolicy {
  return { ...config.slo.defaults, ...(config.slo.perService[service] ?? {}) };
}
