// R8 record shapes: 1-minute counters over 72 h, translated at the adapter boundary (anti-corruption layer)
// into these core types. Times are epoch milliseconds; a sample at minute m covers [m, m+1).

import { edgeOf, type BurnTier, type PlatformConfig } from "../../config";

/** One scrape of a Prometheus-style CUMULATIVE counter pair at the edge, per route. */
export interface EdgeCounterSample {
  minute: number;
  route: string;
  requestsTotal: number;
  errorsTotal: number;
}

/** Per-minute request counts in cumulative latency buckets (le). */
export interface LatencyHistogramSample {
  minute: number;
  /** Bucket upper bounds in ms, ascending; Infinity for +Inf. */
  le: number[];
  /** Cumulative counts per bucket, same order as `le`. */
  counts: number[];
}

/** Per-minute (non-cumulative) user-visible requests and errors for one merchant. */
export interface MerchantCounterSample {
  minute: number;
  merchantId: string;
  requests: number;
  errors: number;
}

export interface SloCounterData {
  startMs: number;
  endMs: number;
  stepMs: number;
  minutes: number;
  edge: EdgeCounterSample[];
  latency: LatencyHistogramSample[];
  merchants: MerchantCounterSample[];
}

export type BudgetingMethod = "Occurrences" | "Timeslices";

/** Everything the R8 evaluator needs; built from platform configuration, never from constants in code. */
export interface AdvancedSloConfig {
  service: string;
  objective: number;
  windowDays: number;
  ladder: BurnTier[];
  budgetingMethod: BudgetingMethod;
  /** Timeslices: a minute is good when its SLI is at or above this target (default: the objective). */
  timesliceTarget: number;
  latency: { thresholdMs: number; objective: number };
  merchant: { objective: number };
  /** Low-traffic guard: a tier may only fire when both windows carry at least this many events. */
  lowTrafficGuard: { minEventsLong: number; minEventsShort: number };
  noData: {
    /** A no-data alert fires once the newest sample is this many minutes old. */
    afterMinutes: number;
    /** Below this share of observed minutes in the short window a tier reports no_data, never "ok". */
    minShortWindowCoverage: number;
  };
  /** Onset of a degradation: the first run of this many consecutive observed minutes with the SLI below objective. */
  onset: { sustainMinutes: number };
  export: {
    totalMetric: string;
    errorMetric: string;
    latencyBucketMetric: string;
    selector: Record<string, string>;
  };
}

export const ADVANCED_SLO_DEFAULTS: Omit<AdvancedSloConfig, "service" | "objective" | "windowDays" | "ladder" | "timesliceTarget" | "merchant"> = {
  budgetingMethod: "Occurrences",
  latency: { thresholdMs: 500, objective: 0.99 },
  lowTrafficGuard: { minEventsLong: 100, minEventsShort: 10 },
  noData: { afterMinutes: 3, minShortWindowCoverage: 0.5 },
  onset: { sustainMinutes: 3 },
  export: {
    totalMetric: "http_requests_total",
    errorMetric: "http_requests_errors_total",
    latencyBucketMetric: "http_request_duration_ms_bucket",
    /** Empty: filled from the platform edge (edgeOf) unless config.r8.export.selector sets it. */
    selector: {},
  },
};

export type AdvancedSloOverrides = Partial<Omit<AdvancedSloConfig, "latency" | "merchant" | "lowTrafficGuard" | "noData" | "onset" | "export">> & {
  latency?: Partial<AdvancedSloConfig["latency"]>;
  merchant?: Partial<AdvancedSloConfig["merchant"]>;
  lowTrafficGuard?: Partial<AdvancedSloConfig["lowTrafficGuard"]>;
  noData?: Partial<AdvancedSloConfig["noData"]>;
  onset?: Partial<AdvancedSloConfig["onset"]>;
  export?: Partial<AdvancedSloConfig["export"]>;
};

/**
 * Resolve the R8 configuration: objective, budget window and ladder come from the platform's SLO policy;
 * the R8-specific knobs come from an optional `r8` block in the platform configuration, then explicit overrides.
 */
export function advancedSloConfigFrom(
  config: PlatformConfig & { r8?: AdvancedSloOverrides },
  service: string = edgeOf(config).service,
  overrides: AdvancedSloOverrides = {},
): AdvancedSloConfig {
  const policy = { ...config.slo.defaults, ...(config.slo.perService[service] ?? {}) };
  const fromFile = config.r8 ?? {};
  const pick = <K extends "latency" | "lowTrafficGuard" | "noData" | "onset" | "export">(k: K) =>
    ({ ...ADVANCED_SLO_DEFAULTS[k], ...(fromFile[k] ?? {}), ...(overrides[k] ?? {}) }) as AdvancedSloConfig[K];
  const objective = overrides.objective ?? fromFile.objective ?? policy.objective;
  return {
    service,
    objective,
    windowDays: overrides.windowDays ?? fromFile.windowDays ?? policy.windowDays,
    ladder: overrides.ladder ?? fromFile.ladder ?? config.burnLadder,
    budgetingMethod: overrides.budgetingMethod ?? fromFile.budgetingMethod ?? ADVANCED_SLO_DEFAULTS.budgetingMethod,
    timesliceTarget: overrides.timesliceTarget ?? fromFile.timesliceTarget ?? objective,
    latency: pick("latency"),
    merchant: { objective: overrides.merchant?.objective ?? fromFile.merchant?.objective ?? objective },
    lowTrafficGuard: pick("lowTrafficGuard"),
    noData: pick("noData"),
    onset: pick("onset"),
    export: { ...pick("export"), selector: { reporter: edgeOf(config).gateway, ...ADVANCED_SLO_DEFAULTS.export.selector, service, ...(fromFile.export?.selector ?? {}), ...(overrides.export?.selector ?? {}) } },
  };
}
