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
    /** Section 20 budget: most actions the platform may execute in any wall-clock hour (escalation excluded). */
    maxExecutedActionsPerHour?: number;
  };
}

export function sloPolicyFor(config: PlatformConfig, service: string): SloPolicy {
  return { ...config.slo.defaults, ...(config.slo.perService[service] ?? {}) };
}
