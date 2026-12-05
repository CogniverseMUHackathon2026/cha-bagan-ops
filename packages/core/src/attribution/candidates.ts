// Change-event candidates (R10): every revision from every source is scored by how well its object and field
// explain the failing MECHANISM, then by timing relative to onset. Recency alone never ranks a change.

import type { ConfigRevision, ServiceInfo } from "../types";
import type { FailureMode } from "./modes";
import { classifyPrincipal, normaliseServiceId, type PrincipalClass } from "./identity";
import type { ReporterSplit, SaturationSignal } from "./signals";
import { variantFit, type MechanismVariant } from "./variants";

/** direct: the change sets the thing that fails; possible: it changes the failing service's runtime but no
 *  evidence ties it to the mechanism; amplifier: it multiplies load without creating the failure. */
export type MechanismFit = "direct" | "possible" | "amplifier" | "none";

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
  /** Part II (optional): 5xx by reporter role for calls to the upstream — the app-vs-limit discriminator. */
  split?: ReporterSplit | null;
  /** Part II (optional): resource saturation the upstream reports about itself. */
  saturation?: SaturationSignal[];
  /** Part II (optional): service catalogue, to explain why an object on another service is not involved. */
  services?: ServiceInfo[];
  /** R10 variants (optional): HTTP/2, ambient waypoint, partial vs full ejection — decides which field binds. */
  variant?: MechanismVariant | null;
}

const FIT_SCORE: Record<MechanismFit, number> = { direct: 3, possible: 2, amplifier: 1, none: 0 };

/** The service an object governs. VirtualService "payments-to-ledger" governs the route to ledger(-service). */
function targetOf(rev: ConfigRevision): string | null {
  const name = rev.objectName;
  if (rev.objectKind === "VirtualService" && name.includes("-to-")) {
    return normaliseServiceId(name.split("-to-").pop());
  }
  if (rev.objectKind === "EnvoyFilter") return null;
  if (/^(ConfigMap|Secret)$/.test(rev.objectKind)) return normaliseServiceId(name.replace(/-(config|configmap|env|settings|secret)$/, ""));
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

  if (/^metadata\.(annotations|labels)(\.|$)/.test(f)) {
    return { fit: "none", reason: `${f} is metadata only (annotation/label): it changes no limit, route or code, so it cannot affect traffic` };
  }
  const offPath = (t: string | null) => {
    const svc = t ? m.services?.find((s) => s.id === t) : undefined;
    return svc && !svc.edgePath ? ` (${t} is off the edge request path)` : "";
  };
  const fromVariant = variantFit(rev, m.mode, m.upstream, onUpstream, m.variant);
  if (fromVariant) return fromVariant;
  const MESH_KINDS = /^(DestinationRule|VirtualService|EnvoyFilter|Sidecar|PeerAuthentication|AuthorizationPolicy|ServiceEntry)$/;

  switch (m.mode) {
    case "pool_overflow":
      if (onUpstream && kind === "Deployment" && /image|env|resources|replicas/i.test(f)) {
        const sp = m.split;
        const observed = sp
          ? `observed ${sp.source.toLocaleString("en-US")} × 503 ${sp.sourceFlags.join("/") || ""} at reporter=source and ${sp.destination.toLocaleString("en-US")} × 503 at reporter=destination`
          : "the failing calls carry UO, which the caller's sidecar sets before any request reaches the upstream";
        return {
          fit: "none",
          reason: `an application change to ${m.upstream} would make ${m.upstream} itself answer 503 (seen at BOTH reporters); ${observed}, so the calls were refused by the pool limit in the caller's sidecar, not by the new ${m.upstream} build`,
        };
      }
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
      // A lowered concurrency cap with a pending queue left open does not overflow (UO): calls wait in the queue for a
      // connection until the route deadline expires (UT/504). Only caps on concurrent work qualify, not the queue size.
      if (kind === "DestinationRule" && /connectionPool\.(tcp\.maxConnections|http\.http2MaxRequests)$/.test(f)) {
        if (!onUpstream) return wrongTarget("Connection-pool change");
        if (lowered(rev) === false) return raisedLimit();
        if (lowered(rev) === true) {
          return {
            fit: "direct",
            reason: `${f} ${rev.previousValue} → ${rev.currentValue} caps concurrent calls to ${m.upstream}; with the pending queue still open, calls wait for a connection until the deadline expires (UT/504) instead of overflowing (UO)`,
          };
        }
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
      if (m.mode === "upstream_error" && onUpstream && /^(ConfigMap|Secret|Deployment|StatefulSet|FeatureFlag)$/.test(kind)) {
        const resourceField = /pool|conn|thread|worker|queue|max_?size|capacity/i.test(f);
        const sat = m.saturation ?? [];
        const cur = Number(rev.currentValue);
        const atLimit = sat.find((s) => s.limit !== null && Number.isFinite(cur) && s.limit === cur);
        const satTxt = sat.map((s) => s.text).join("; ");
        if (resourceField && lowered(rev) === true && sat.length > 0) {
          return {
            fit: "direct",
            reason:
              `${f} ${rev.previousValue} → ${rev.currentValue} shrinks a resource inside ${m.upstream}, and ${m.upstream} reports that resource saturated (${satTxt})` +
              (atLimit ? `; the observed limit ${atLimit.limit} is exactly the new value` : "") +
              `. Genuine 503s at both reporters are what an exhausted pool produces`,
          };
        }
        return {
          fit: "possible",
          reason:
            `${kind}/${rev.objectName} changes ${m.upstream}'s own runtime (${f} ${rev.previousValue} → ${rev.currentValue}), so it could create genuine upstream errors` +
            (sat.length ? `, but it does not set the saturated resource (${satTxt})` : ", but no evidence ties it to the failing mechanism"),
        };
      }
      if (m.mode === "upstream_error" && MESH_KINDS.test(kind) && !/retries/i.test(f)) {
        return onUpstream
          ? {
              fit: "none",
              reason: `${kind}.${f} is a mesh limit: when it binds, the caller's sidecar refuses calls (UO/UH/UT flags at reporter=source only); here ${m.upstream} itself answered 503 with no response flag, so mesh configuration is exonerated`,
            }
          : {
              fit: "none",
              reason: `${kind}/${rev.objectName} governs ${target ?? "no named service"}${offPath(target)}, a different object from the failing upstream ${m.upstream ?? "(unknown)"}; identity is exact, never by similar name`,
            };
      }
      if (kind === "VirtualService" && /retries/i.test(f)) {
        return onUpstream
          ? { fit: "amplifier", reason: `${f} multiplies attempts to ${m.upstream}; it amplifies load but does not create the upstream errors` }
          : wrongTarget("Retry-policy change");
      }
      break;
    default:
      break;
  }
  const elsewhere = target && m.upstream && !onUpstream && !onCaller ? ` (it governs ${target}${offPath(target)}, not ${m.upstream})` : "";
  return { fit: "none", reason: `${kind}.${f} does not govern the ${m.mode.replace(/_/g, " ")} mechanism${elsewhere}` };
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
  // A revision whose field a later revision overwrote is no longer the value in force: with equal fit, the revision
  // still in force ranks first. (A live window can still hold failures from an earlier break of the same field, which
  // would otherwise make the overwritten revision look closest "before onset".)
  const fieldKey = (r: ConfigRevision) => `${r.objectKind}/${r.objectName}/${r.field}`;
  const effective = (r: ConfigRevision) => r.syncedAtMs ?? r.mergedAtMs ?? r.committedAtMs;
  const latestByField = new Map<string, number>();
  for (const r of revisions) latestByField.set(fieldKey(r), Math.max(latestByField.get(fieldKey(r)) ?? -Infinity, effective(r)));
  const superseded = (r: ConfigRevision) => effective(r) < (latestByField.get(fieldKey(r)) ?? -Infinity);
  scored.sort(
    (a, b) =>
      FIT_SCORE[b.fit] - FIT_SCORE[a.fit] ||
      Number(superseded(a.revision)) - Number(superseded(b.revision)) ||
      Number(b.timing.beforeOnset) - Number(a.timing.beforeOnset) ||
      Math.abs(a.timing.minutesBeforeOnset) - Math.abs(b.timing.minutesBeforeOnset),
  );
  scored.forEach((c, i) => (c.rank = i + 1));
  return scored;
}
