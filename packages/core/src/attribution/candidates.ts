// Change-event candidates (R10): every revision from every source is scored by how well its object and field
// explain the failing MECHANISM, then by timing relative to onset. Recency alone never ranks a change.

import type { ConfigRevision } from "../types";
import type { FailureMode } from "./modes";
import { classifyPrincipal, normaliseServiceId, type PrincipalClass } from "./identity";

export type MechanismFit = "direct" | "amplifier" | "none";

export interface CandidateTiming {
  committedAtMs: number;
  mergedAtMs?: number;
  syncedAtMs?: number;
  /** When the change took effect in the cluster: sync, else merge, else commit time. */
  effectiveAtMs: number;
  /** Minutes from effect to onset; negative means it landed after the failures began. */
  minutesBeforeOnset: number;
  beforeOnset: boolean;
}

export interface Principals {
  author: string;
  authorKind: PrincipalClass;
  mergedBy?: string;
  mergedByKind?: PrincipalClass;
}

export interface RankedCandidate {
  rank: number;
  revision: ConfigRevision;
  fit: MechanismFit;
  fitReason: string;
  /** The service the changed object governs, normalised; null when the object does not name one. */
  target: string | null;
  timing: CandidateTiming;
  principals: Principals;
}

export interface MechanismContext {
  mode: FailureMode;
  /** The service returning the errors (the symptom). */
  caller: string | null;
  /** The upstream the failing calls go to, when the mechanism involves one. */
  upstream: string | null;
  /** True when failures are concentrated on the canary subset. */
  canary: boolean;
  onsetMs: number;
}

const FIT_SCORE: Record<MechanismFit, number> = { direct: 2, amplifier: 1, none: 0 };

/** The service an object governs. VirtualService "payments-to-ledger" governs the route to ledger(-service). */
function targetOf(rev: ConfigRevision): string | null {
  const name = rev.objectName;
  if (rev.objectKind === "VirtualService" && name.includes("-to-")) {
    return normaliseServiceId(name.split("-to-").pop());
  }
  if (rev.objectKind === "EnvoyFilter") return null;
  return normaliseServiceId(name);
}

/** Exact identity after the "-service" suffix convention; never substring or similarity matching. */
function sameService(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  const strip = (s: string) => s.replace(/-service$/, "");
  return a === b || (strip(a) === strip(b) && a.endsWith("-service") !== b.endsWith("-service"));
}

/** For a limit, only a reduction can produce overflow/shedding. Non-numeric values are not judged. */
function lowered(rev: ConfigRevision): boolean | null {
  const prev = Number(rev.previousValue);
  const cur = Number(rev.currentValue);
  if (!Number.isFinite(prev) || !Number.isFinite(cur)) return null;
  return cur < prev;
}

function fitFor(rev: ConfigRevision, m: MechanismContext, target: string | null): { fit: MechanismFit; reason: string } {
  const f = rev.field;
  const raisedLimit = () => ({
    fit: "none" as const,
    reason: `${f} was raised ${rev.previousValue} → ${rev.currentValue}; a higher limit cannot cause this overflow`,
  });
  const kind = rev.objectKind;
  const onUpstream = sameService(target, m.upstream);
  const onCaller = sameService(target, m.caller);
  const wrongTarget = (what: string) => ({
    fit: "none" as const,
    reason: `${what} on ${kind}/${rev.objectName}, which governs ${target ?? "no named service"}, not the failing upstream ${m.upstream ?? "(unknown)"}`,
  });

  switch (m.mode) {
    case "pool_overflow":
      if (kind === "DestinationRule" && /connectionPool/.test(f)) {
        if (onUpstream && lowered(rev) === false) return raisedLimit();
        return onUpstream
          ? { fit: "direct", reason: `${f} caps connections/pending requests to ${m.upstream}; overflow (UO) is exactly this limit being hit` }
          : wrongTarget("Connection-pool change");
      }
      break;
    case "host_ejection":
      if (kind === "DestinationRule" && /outlierDetection/.test(f)) {
        return onUpstream
          ? { fit: "direct", reason: `${f} controls when ${m.upstream} hosts are ejected; UH means every host was ejected` }
          : wrongTarget("Outlier-detection change");
      }
      break;
    case "deadline_exceeded":
      if (kind === "VirtualService" && /timeout/i.test(f)) {
        return onUpstream
          ? { fit: "direct", reason: `${f} sets the per-route deadline to ${m.upstream}; UT/504 means it expired` }
          : wrongTarget("Timeout change");
      }
      break;
    case "rate_limited":
      if (kind === "EnvoyFilter" || /rate_?limit|token_bucket/i.test(f)) {
        if (lowered(rev) === false) return raisedLimit();
        return { fit: "direct", reason: `${f} sizes the local rate limiter; RL/429 are requests it shed` };
      }
      break;
    case "application_error":
      if (onCaller && kind === "Rollout" && /canary|setWeight/i.test(f) && m.canary) {
        return { fit: "direct", reason: `${f} started sending traffic to the canary subset that is failing` };
      }
      if (onCaller && kind === "Deployment" && /image|env|resources/i.test(f)) {
        return { fit: "direct", reason: `${f} changed the code or runtime of ${m.caller}, which is the service failing` };
      }
      break;
    case "upstream_error":
    case "retries_exhausted":
      if (kind === "VirtualService" && /retries/i.test(f)) {
        return onUpstream
          ? { fit: "amplifier", reason: `${f} multiplies attempts to ${m.upstream}; it amplifies load but does not create the upstream errors` }
          : wrongTarget("Retry-policy change");
      }
      break;
    default:
      break;
  }
  return { fit: "none", reason: `${kind}.${f} does not govern the ${m.mode.replace(/_/g, " ")} mechanism` };
}

export function rankCandidates(revisions: ConfigRevision[], m: MechanismContext): RankedCandidate[] {
  const scored = revisions.map((rev) => {
    const target = targetOf(rev);
    const { fit, reason } = fitFor(rev, m, target);
    const effectiveAtMs = rev.syncedAtMs ?? rev.mergedAtMs ?? rev.committedAtMs;
    const minutesBeforeOnset = (m.onsetMs - effectiveAtMs) / 60_000;
    return {
      rank: 0,
      revision: rev,
      fit,
      fitReason: reason,
      target,
      timing: {
        committedAtMs: rev.committedAtMs,
        mergedAtMs: rev.mergedAtMs,
        syncedAtMs: rev.syncedAtMs,
        effectiveAtMs,
        minutesBeforeOnset,
        beforeOnset: minutesBeforeOnset >= 0,
      },
      principals: {
        author: rev.author,
        authorKind: classifyPrincipal(rev.author, rev.authorKind),
        mergedBy: rev.mergedBy,
        mergedByKind: rev.mergedBy ? classifyPrincipal(rev.mergedBy) : undefined,
      },
    } satisfies RankedCandidate;
  });
  scored.sort(
    (a, b) =>
      FIT_SCORE[b.fit] - FIT_SCORE[a.fit] ||
      Number(b.timing.beforeOnset) - Number(a.timing.beforeOnset) ||
      Math.abs(a.timing.minutesBeforeOnset) - Math.abs(b.timing.minutesBeforeOnset),
  );
  scored.forEach((c, i) => (c.rank = i + 1));
  return scored;
}
