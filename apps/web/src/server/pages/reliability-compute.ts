// Reliability workspace (Part II): pure computations over the fixture files, no Next.js imports, so the same
// code runs under `tsx` for checks. Every number comes from the core evaluated on the records, the same way
// scripts/check-r8.ts and scripts/check-advanced.ts build their inputs — nothing here is a hard-coded result.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  actionDigest,
  advancedSloConfigFrom,
  alertsFromMetrics,
  assessCauseRemoved,
  assessGrayFailure,
  attachRootCause,
  attribute,
  availabilitySeries,
  correlateAlerts,
  digestOf,
  evaluateR8,
  factsFromRawContext,
  generatePostIncidentReview,
  indicatorSnapshots,
  latencySeries,
  measureBlastRadius,
  measureCalibration,
  outcomeFromAttribution,
  serviceGraphFrom,
  sloPolicyFor,
  edgeOf,
  verifyAfterRemediation,
  type AttributionResult,
  type BudgetReport,
  type CalibrationReport,
  type ConfigRevision,
  type GroundTruth,
  type PlatformConfig,
  type PostIncidentReview,
  type ScenarioOutcome,
  type SliReport,
  type TierState,
} from "@ops/core";
import { loadScenarioFile, loadSloCountersFile, type ScenarioData } from "@ops/adapters";

/* ================================================================== */
/* R8: 72 hours of 1-minute counters                                   */
/* ================================================================== */

export interface TierRow {
  tier: number;
  threshold: number;
  action: string;
  longMin: number;
  shortMin: number;
  longBurn: number | null;
  shortBurn: number | null;
  longCoverage: number;
  state: TierState;
  explanation: string;
}

export interface SliCard {
  id: string;
  label: string;
  spec: string;
  objective: number;
  decision: string;
  summary: string;
  tiers: TierRow[];
  budget: BudgetReport;
  onset: { atMs: number; ratio: number } | null;
  firstFiring: { tier: number; atMs: number } | null;
}

export interface Lane {
  id: string;
  label: string;
  sub: string;
  tone: "crit" | "warn" | "info" | "mute" | "violet";
  intervals: { fromMs: number; toMs: number; open: boolean; peakBurn: number | null }[];
}

export interface MerchantRow {
  id: string;
  events: number;
  errors: number;
  errorRate: number;
  share: number;
  status: "surfaced" | "guarded" | "paging" | "ticket" | "ok";
  minutesAlone: number;
  heldTiers: number[];
  explanation: string;
}

export interface R8View {
  service: string;
  file: string;
  window: { startMs: number; endMs: number; minutes: number };
  asOfMs: number;
  stepMin: number;
  objective: number;
  windowDays: number;
  latencyThresholdMs: number;
  latencyObjective: number;
  guard: { minEventsLong: number; minEventsShort: number };
  noDataAfterMin: number;
  routes: number;
  availability: SliCard;
  latency: SliCard;
  /** Down-sampled 72 h: bad ratio (1 − SLI) per step for both SLIs; null = no data. */
  points: { t: number; av: number | null; lat: number | null }[];
  lanes: Lane[];
  gaps: { fromMs: number; toMs: number; minutes: number; fromMinute: number; toMinute: number; text: string }[];
  resets: { atMs: number; minute: number; text: string }[];
  bridges: string[];
  noDataAlerts: { fromMs: number; toMs: number | null; fromIdx: number; toIdx: number | null }[];
  early: {
    explanation: string;
    leadMinutes: number | null;
    latencyOnsetMs: number | null;
    availabilityOnsetMs: number | null;
    latencyOnsetRatio: number | null;
    availabilityOnsetRatio: number | null;
    /** Per-minute bad ratios around the onset (null = minute not observed). */
    minutes: { t: number; err: number | null; slow: number | null }[];
  };
  budgets: { configured: BudgetReport; alternate: BudgetReport };
  budgetingExplanation: string;
  merchants: MerchantRow[];
  surfaced: string[];
  lowTraffic: string[];
  rules: { id: string; text: string }[];
  exports: { openSlo: string; prometheusRules: string };
}

function sliCard(s: SliReport): SliCard {
  return {
    id: s.id,
    label: s.label,
    spec: s.spec,
    objective: s.objective,
    decision: s.atEval.decision,
    summary: s.atEval.summary,
    tiers: s.atEval.tiers.map((t) => ({
      tier: t.tier,
      threshold: t.threshold,
      action: t.action,
      longMin: t.long.minutes,
      shortMin: t.short.minutes,
      longBurn: t.long.burn,
      shortBurn: t.short.burn,
      longCoverage: t.long.coverage,
      state: t.state,
      explanation: t.explanation,
    })),
    budget: s.budget,
    onset: s.onset ? { atMs: s.onset.atMs, ratio: s.onset.ratio } : null,
    firstFiring: s.timeline.firstFiring ? { tier: s.timeline.firstFiring.tier, atMs: s.timeline.firstFiring.atMs } : null,
  };
}

const STEP_MIN = 5;

export function computeR8(root: string, config: PlatformConfig): R8View | null {
  const file = resolve(root, "fixtures/advanced/slo-72h.json");
  if (!existsSync(file)) return null;
  const data = loadSloCountersFile(file);
  const cfg = advancedSloConfigFrom(config);
  const report = evaluateR8(data, cfg, { pointStepMin: STEP_MIN });
  const altMethod = cfg.budgetingMethod === "Occurrences" ? "Timeslices" : "Occurrences";
  const alt = evaluateR8(data, advancedSloConfigFrom(config, undefined, { budgetingMethod: altMethod }), { merchantTimelines: false });

  const end = report.window.endMs;
  const av = report.availability.timeline.points;
  const lat = new Map(report.latency.timeline.points.map((p) => [p.idx, p]));
  const points = av.map((p) => {
    const l = lat.get(p.idx);
    return { t: p.atMs, av: p.sli === null ? null : 1 - p.sli, lat: l && l.sli !== null ? 1 - l.sli : null };
  });

  const iv = (a: { fromMs: number; toMs: number | null; peakBurn: number | null }) => ({ fromMs: a.fromMs, toMs: a.toMs ?? end, open: a.toMs === null, peakBurn: a.peakBurn });
  const ladder = [...cfg.ladder].sort((a, b) => a.tier - b.tier);
  const lanes: Lane[] = ladder.map((t) => ({
    id: `tier${t.tier}`,
    label: `Tier ${t.tier} · ${t.action}`,
    sub: `${t.longWindowMin >= 60 ? `${t.longWindowMin / 60}h` : `${t.longWindowMin}m`} & ${t.shortWindowMin >= 60 ? `${t.shortWindowMin / 60}h` : `${t.shortWindowMin}m`} ≥ ${t.threshold}×`,
    tone: t.tier <= 2 ? "crit" : "warn",
    intervals: report.availability.timeline.alerts.filter((a) => a.alert === `tier${t.tier}`).map(iv),
  }));
  lanes.push({
    id: "latency",
    label: `Latency ≤ ${cfg.latency.thresholdMs} ms`,
    sub: "any tier",
    tone: "info",
    intervals: report.latency.timeline.alerts.filter((a) => a.alert.startsWith("tier")).map(iv),
  });
  lanes.push({ id: "no_data", label: "No data", sub: `no sample ≥ ${cfg.noData.afterMinutes} min`, tone: "mute", intervals: report.noDataAlerts.map(iv) });
  for (const m of report.merchants.filter((x) => x.surfaced)) {
    lanes.push({
      id: `merchant-${m.merchantId}`,
      label: `${m.merchantId} alone`,
      sub: "merchant SLI, aggregate quiet",
      tone: "violet",
      intervals: m.insideHealthyAggregate.map((x) => ({ fromMs: x.fromMs, toMs: x.toMs, open: false, peakBurn: null })),
    });
  }

  // Per-minute view around the onset, straight from the counter series (not the down-sampled points).
  const aS = availabilitySeries(data);
  const lS = latencySeries(data, cfg.latency.thresholdMs);
  const ew = report.earlyWarning;
  const firstOnset = Math.min(ew.latencyOnset?.idx ?? report.asOfIdx, ew.availabilityOnset?.idx ?? report.asOfIdx);
  const toIdx = report.asOfIdx;
  const fromIdx = Math.max(0, Math.min(firstOnset - 30, toIdx - 60));
  const ratioAt = (s: typeof aS, i: number) => (s.observed[i] && s.total[i] > 0 ? (s.total[i] - s.good[i]) / s.total[i] : null);
  const minutes: R8View["early"]["minutes"] = [];
  for (let i = fromIdx; i < toIdx; i++) minutes.push({ t: data.startMs + i * data.stepMs, err: ratioAt(aS, i), slow: ratioAt(lS, i) });

  const merchants: MerchantRow[] = report.merchants.map((m) => {
    const held = m.atEval.tiers.filter((t) => t.state === "insufficient_traffic").map((t) => t.tier);
    const status: MerchantRow["status"] = m.surfaced ? "surfaced" : m.lowTraffic ? "guarded" : m.atEval.decision === "page" ? "paging" : m.atEval.decision === "ticket" ? "ticket" : "ok";
    return {
      id: m.merchantId,
      events: m.events,
      errors: m.errors,
      errorRate: m.errorRate,
      share: m.shareOfTraffic,
      status,
      minutesAlone: m.insideHealthyAggregate.reduce((a, b) => a + b.minutes, 0),
      heldTiers: held,
      explanation: m.explanation,
    };
  });

  const configured = report.availability.budget;
  return {
    service: report.service,
    file: "fixtures/advanced/slo-72h.json",
    window: report.window,
    asOfMs: report.asOfMs,
    stepMin: STEP_MIN,
    objective: cfg.objective,
    windowDays: cfg.windowDays,
    latencyThresholdMs: cfg.latency.thresholdMs,
    latencyObjective: cfg.latency.objective,
    guard: cfg.lowTrafficGuard,
    noDataAfterMin: cfg.noData.afterMinutes,
    routes: new Set(data.edge.map((e) => e.route)).size,
    availability: sliCard(report.availability),
    latency: sliCard(report.latency),
    points,
    lanes,
    gaps: report.scrapeGaps.map((g) => ({ fromMs: g.fromMs, toMs: g.toMs, minutes: g.minutes, fromMinute: g.fromMinute, toMinute: g.toMinute, text: g.text })),
    resets: report.counterResets.map((r) => ({ atMs: r.atMs ?? data.startMs + (r.minute ?? 0) * data.stepMs, minute: r.minute ?? 0, text: r.text })),
    bridges: report.availability.notes.filter((n) => n.rule === "bridge").map((n) => n.text),
    noDataAlerts: report.noDataAlerts.map((a) => ({ fromMs: a.fromMs, toMs: a.toMs, fromIdx: a.fromIdx, toIdx: a.toIdx })),
    early: {
      explanation: ew.explanation,
      leadMinutes: ew.leadMinutes,
      latencyOnsetMs: ew.latencyOnset?.atMs ?? null,
      availabilityOnsetMs: ew.availabilityOnset?.atMs ?? null,
      latencyOnsetRatio: ew.latencyOnset?.ratio ?? null,
      availabilityOnsetRatio: ew.availabilityOnset?.ratio ?? null,
      minutes,
    },
    budgets: { configured, alternate: alt.availability.budget },
    budgetingExplanation: report.budgeting.explanation,
    merchants,
    surfaced: report.surfacedMerchants,
    lowTraffic: report.lowTrafficMerchants,
    rules: report.rules,
    exports: report.exports,
  };
}

/* ================================================================== */
/* Scenario fixtures (I–R) and shared helpers                          */
/* ================================================================== */

interface IndexEntry {
  id: string;
  title: string;
  file: string;
  expected?: string;
}

function readIndex(root: string, rel: string): IndexEntry[] {
  const p = resolve(root, "fixtures", rel);
  if (!existsSync(p)) return [];
  return (JSON.parse(readFileSync(p, "utf-8")).scenarios ?? []) as IndexEntry[];
}

function loadScenario(root: string, id: string): { data: ScenarioData; entry: IndexEntry; raw: Record<string, unknown> } | null {
  const entry = [...readIndex(root, "advanced/index.json"), ...readIndex(root, "index.json")].find((e) => e.id === id);
  if (!entry) return null;
  const path = resolve(root, "fixtures", entry.file);
  if (!existsSync(path)) return null;
  return { data: loadScenarioFile(path), entry, raw: JSON.parse(readFileSync(path, "utf-8")) };
}

const attributeOn = (config: PlatformConfig, s: ScenarioData, requests = s.requests): AttributionResult =>
  attribute({
    requests,
    metrics: s.metrics,
    logs: s.logs,
    spans: s.spans,
    revisions: s.revisions,
    facts: factsFromRawContext(s.context),
    services: config.services,
    dependencies: config.dependencies,
    safety: config.safety,
    evaluationMs: s.evaluationMs,
  });

const effective = (r: ConfigRevision) => r.syncedAtMs ?? r.mergedAtMs ?? r.committedAtMs;

/* ================================================================== */
/* M: metastable retry storm after the fix                             */
/* ================================================================== */

export interface StormView {
  id: string;
  title: string;
  expected: string | null;
  windowStartMs: number;
  windowEndMs: number;
  objective: number;
  holdMs: number;
  appliedAtMs: number;
  original: { id: string; target: string; field: string; from: string; to: string; commit: string };
  revert: { id: string; target: string; field: string; from: string; to: string; commit: string; source: string };
  before: { kind: string; summary: string; mode: string | null };
  removal: { removed: boolean; evidence: string[] };
  verdict: {
    causeRemoved: boolean;
    symptomResolved: boolean;
    recovered: boolean;
    reason: string;
    metastable: boolean;
    next: string | null;
    explanation: string[];
    rerun: { decision: string; reason: string };
  };
  held: {
    title: string;
    description: string;
    level: string;
    ladderIndex: number;
    reversible: boolean;
    reversibility: string;
    allowlisted: boolean;
    channel: string;
    target: string | null;
    blast: string;
    rationale: string;
    digest: string;
  } | null;
  snapshots: { t: number; errorRate: number; total: number }[];
  /** Finer 10 s buckets for the chart: user-visible error rate, and every attempt vs retries at the caller. */
  chart: { from: number; t: number; errorRate: number; users: number; attempts: number; retries: number }[];
  pre: { errorRate: number; total: number; bad: number };
  post: { errorRate: number; total: number; bad: number; retryAttempts: number; attemptsPerFailed: number | null; load: number; attempts: number };
  saturation: string[];
}

export function computeStorm(root: string, config: PlatformConfig): StormView | null {
  const loaded = loadScenario(root, "M");
  if (!loaded) return null;
  const s = loaded.data;
  const facts = factsFromRawContext(s.context);
  const policy = sloPolicyFor(config);
  // The revert is the revision that restores another revision's value.
  const revert = s.revisions.find((r) =>
    s.revisions.some((o) => o !== r && o.objectName === r.objectName && o.field === r.field && o.currentValue === r.previousValue && o.committedAtMs < r.committedAtMs),
  );
  if (!revert) return null;
  const appliedAt = effective(revert);
  const original = s.revisions.find((o) => o !== revert && o.objectName === revert.objectName && o.field === revert.field && o.currentValue === revert.previousValue)!;
  const preRows = s.requests.filter((r) => r.tsMs < appliedAt);
  const before = attributeOn(config, s, preRows);
  const removal = assessCauseRemoved({
    cause: { objectKind: original.objectKind, objectName: original.objectName, field: original.field, previousValue: original.previousValue, currentValue: original.currentValue },
    revisions: s.revisions,
    metrics: s.metrics,
    appliedAtMs: appliedAt,
    mechanismSignals: ["upstream_rq_pending_overflow", "upstream_cx_overflow"],
  });
  const snapshots = indicatorSnapshots({ rows: s.requests, services: config.services, policy, fromMs: s.windowStartMs, toMs: s.windowEndMs, bucketMs: 30_000 });
  const postRows = s.requests.filter((r) => r.tsMs >= appliedAt);
  const blastArgs = { metrics: s.metrics, services: config.services, dependencies: config.dependencies, policy, facts, attribution: null };
  const postBlast = measureBlastRadius({ requests: postRows, ...blastArgs });
  const preBlast = measureBlastRadius({ requests: preRows, ...blastArgs });
  const after = attributeOn(config, s, postRows);
  const holdMs = 60_000;
  const verdict = verifyAfterRemediation({
    snapshots,
    objective: policy.objective,
    holdMs,
    nowMs: s.windowEndMs,
    appliedAtMs: appliedAt,
    causeRemoval: removal,
    retry: {
      attemptsPerFailedRequest: postBlast.amplification.attemptsPerFailedRequest,
      retryAttempts: postBlast.amplification.retryAttempts,
      loadAmplification: postBlast.amplification.loadAmplification,
    },
    saturation: after.externalDependency ? [`${after.externalDependency.resource}: ${after.externalDependency.detail}`] : [],
    upstream: after.mechanism?.upstream ?? null,
    caller: after.mechanism?.caller ?? edgeOf(config).service,
    routeTemplate: edgeOf(config).routeTemplate,
    retryRoute: facts.retryPolicy?.route ?? null,
    executedPlanDigest: digestOf({ revert: revert.id }),
    history: [],
  });
  const h = verdict.heldStep;
  const fine = indicatorSnapshots({ rows: s.requests, services: config.services, policy, fromMs: s.windowStartMs, toMs: s.windowEndMs, bucketMs: 10_000 });
  const chart = fine.map((x) => {
    let attempts = 0;
    let retries = 0;
    for (const r of s.requests) {
      if (r.tsMs < x.fromMs || r.tsMs >= x.atMs) continue;
      attempts++;
      if (r.attemptNumber > 1) retries++;
    }
    return { from: x.fromMs, t: x.atMs, errorRate: x.errorRate, users: x.total, attempts, retries };
  });
  return {
    id: s.id,
    title: s.title,
    expected: loaded.entry.expected ?? null,
    windowStartMs: s.windowStartMs,
    windowEndMs: s.windowEndMs,
    objective: policy.objective,
    holdMs,
    appliedAtMs: appliedAt,
    original: { id: original.id, target: `${original.objectKind}/${original.objectName}`, field: original.field, from: original.previousValue, to: original.currentValue, commit: original.commitSha },
    revert: {
      id: revert.id,
      target: `${revert.objectKind}/${revert.objectName}`,
      field: revert.field,
      from: revert.previousValue,
      to: revert.currentValue,
      commit: revert.commitSha,
      source: revert.source,
    },
    before: { kind: before.kind, summary: before.summary, mode: before.mechanism?.mode ?? null },
    removal: { removed: removal.removed, evidence: removal.evidence },
    verdict: {
      causeRemoved: verdict.causeRemoved,
      symptomResolved: verdict.symptomResolved,
      recovered: verdict.recovered,
      reason: verdict.reason,
      metastable: verdict.metastable,
      next: verdict.next ?? null,
      explanation: verdict.explanation,
      rerun: verdict.rerunExecutedPlan,
    },
    held: h
      ? {
          title: h.title,
          description: h.description,
          level: h.level,
          ladderIndex: h.ladderIndex,
          reversible: h.reversible,
          reversibility: h.reversibility,
          allowlisted: h.allowlisted,
          channel: h.channel,
          target: h.target ? `${h.target.kind}/${h.target.name}${h.target.field ? ` ${h.target.field}` : ""}` : null,
          blast: h.blastRadius.description,
          rationale: h.rationale,
          digest: actionDigest(h),
        }
      : null,
    snapshots: snapshots.map((x) => ({ t: x.atMs, errorRate: x.errorRate, total: x.total })),
    chart,
    pre: { errorRate: preBlast.userVisible.errorRate, total: preBlast.userVisible.total, bad: preBlast.userVisible.bad },
    post: {
      errorRate: postBlast.userVisible.errorRate,
      total: postBlast.userVisible.total,
      bad: postBlast.userVisible.bad,
      retryAttempts: postBlast.amplification.retryAttempts,
      attemptsPerFailed: postBlast.amplification.attemptsPerFailedRequest,
      load: postBlast.amplification.loadAmplification,
      attempts: postBlast.amplification.attempts,
    },
    saturation: after.externalDependency ? [`${after.externalDependency.resource}: ${after.externalDependency.detail}`] : [],
  };
}

/* ================================================================== */
/* N: gray failure                                                     */
/* ================================================================== */

export interface GrayView {
  id: string;
  title: string;
  expected: string | null;
  thresholdMs: number;
  objective: number;
  availabilityObjective: number;
  classification: string;
  latency: { fires: boolean; slowShare: number; total: number; slow: number; tier: number | null; burnLong: number | null; burnShort: number | null; threshold: number | null; decision: string };
  availability: { fires: boolean; errorRate: number; total: number; bad: number; tier: number | null; burnLong: number | null; threshold: number | null; decision: string };
  routes: {
    route: string;
    requests: number;
    slow: number;
    slowRate: number;
    burn: number;
    p99Ms: number;
    p50Ms: number;
    affected: boolean;
    /** Slow share per 10 s bucket (first attempts), for a sparkline. */
    spark: (number | null)[];
  }[];
  slowPods: { pod: string; service: string | null; signals: string[]; probesGreen: boolean; evidenceIds: string[] }[];
  explanation: string[];
  windowStartMs: number;
  windowEndMs: number;
}

export function computeGray(root: string, config: PlatformConfig): GrayView | null {
  const loaded = loadScenario(root, "N");
  if (!loaded) return null;
  const s = loaded.data;
  const facts = factsFromRawContext(s.context);
  const policy = sloPolicyFor(config);
  const thresholdMs = facts.latencySlo?.thresholdMs ?? 500;
  const objective = facts.latencySlo?.objective ?? 0.99;
  const g = assessGrayFailure({
    requests: s.requests,
    metrics: s.metrics,
    logs: s.logs,
    spans: s.spans,
    services: config.services,
    policy,
    ladder: config.burnLadder,
    nowMs: s.evaluationMs,
    dataStartMs: s.windowStartMs,
    thresholdMs,
    objective,
  });
  // Per-route 10 s buckets of first attempts: slow share over time and p50 (for the table's sparklines).
  const bucket = 10_000;
  const nB = Math.max(1, Math.ceil((s.windowEndMs - s.windowStartMs) / bucket));
  const per = new Map<string, { n: number[]; slow: number[]; lat: number[] }>();
  for (const r of s.requests) {
    if (r.attemptNumber !== 1 || r.isCanary || r.meshRejected) continue;
    const x = per.get(r.route) ?? { n: new Array<number>(nB).fill(0), slow: new Array<number>(nB).fill(0), lat: [] as number[] };
    const b = Math.min(nB - 1, Math.max(0, Math.floor((r.tsMs - s.windowStartMs) / bucket)));
    x.n[b]++;
    if (r.latencyMs > thresholdMs) x.slow[b]++;
    x.lat.push(r.latencyMs);
    per.set(r.route, x);
  }
  const routes = g.routes.map((r) => {
    const x = per.get(r.route);
    const sorted = x ? [...x.lat].sort((a, b) => a - b) : [];
    return {
      route: r.route,
      requests: r.requests,
      slow: r.slow,
      slowRate: r.slowRate,
      burn: r.burn,
      p99Ms: r.p99Ms,
      p50Ms: sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0,
      affected: r.affected,
      spark: x ? x.n.map((n, i) => (n > 0 ? x.slow[i] / n : null)) : [],
    };
  });
  const lf = g.latency.firing;
  const af = g.availability.firing;
  return {
    id: s.id,
    title: s.title,
    expected: loaded.entry.expected ?? null,
    thresholdMs,
    objective,
    availabilityObjective: policy.objective,
    classification: g.classification,
    latency: {
      fires: g.latencyFires,
      slowShare: g.latency.measured.errorRate,
      total: g.latency.measured.total,
      slow: g.latency.measured.bad,
      tier: lf?.tier ?? null,
      burnLong: lf?.long.burn ?? g.latency.tiers[0]?.long.burn ?? null,
      burnShort: lf?.short.burn ?? g.latency.tiers[0]?.short.burn ?? null,
      threshold: lf?.threshold ?? g.latency.tiers[0]?.threshold ?? null,
      decision: g.latency.decision,
    },
    availability: {
      fires: g.availabilityFires,
      errorRate: g.availability.measured.errorRate,
      total: g.availability.measured.total,
      bad: g.availability.measured.bad,
      tier: af?.tier ?? null,
      burnLong: af?.long.burn ?? g.availability.tiers[0]?.long.burn ?? null,
      threshold: af?.threshold ?? g.availability.tiers[0]?.threshold ?? null,
      decision: g.availability.decision,
    },
    routes,
    slowPods: g.slowPods,
    explanation: g.explanation,
    windowStartMs: s.windowStartMs,
    windowEndMs: s.windowEndMs,
  };
}

/* ================================================================== */
/* O: alert storm → one incident                                       */
/* ================================================================== */

export interface AlertStormView {
  id: string;
  title: string;
  expected: string | null;
  totalServices: number;
  alertingServices: number;
  alerts: number;
  explanation: string;
  attribution: { kind: string; summary: string; upstream: string | null; caller: string | null };
  incidents: {
    id: string;
    rootService: string;
    rootCause: string | null;
    coverage: number;
    firstMs: number;
    lastMs: number;
    explanation: string;
    alerts: { service: string; alertname: string; firedAtMs: number; link: string; path: string[]; explanation: string; owner: string }[];
  }[];
  notAffected: { service: string; owner: string; reason: string }[];
  blastServices: { service: string; role: string }[];
}

export function computeAlertStorm(root: string, config: PlatformConfig): AlertStormView | null {
  const loaded = loadScenario(root, "O");
  if (!loaded) return null;
  const s = loaded.data;
  const facts = factsFromRawContext(s.context);
  const policy = sloPolicyFor(config);
  const a = attributeOn(config, s);
  const alerts = alertsFromMetrics(s.metrics);
  const graph = serviceGraphFrom(config.services, config.dependencies, facts.extraServices ?? []);
  const owner = new Map(graph.map((n) => [n.id, n.owner]));
  let corr = correlateAlerts(alerts, graph, { rootHint: a.mechanism?.upstream ?? null });
  corr = attachRootCause(corr, a.mechanism?.upstream ?? null, a.cause ? `${a.cause.objectKind}/${a.cause.objectName} ${a.cause.field} ${a.cause.previousValue}→${a.cause.currentValue}` : null);
  const blast = measureBlastRadius({ requests: s.requests, metrics: s.metrics, services: config.services, dependencies: config.dependencies, policy, facts, attribution: a });
  return {
    id: s.id,
    title: s.title,
    expected: loaded.entry.expected ?? null,
    totalServices: corr.totalServices,
    alertingServices: corr.alertingServices,
    alerts: corr.alerts,
    explanation: corr.explanation,
    attribution: { kind: a.kind, summary: a.summary, upstream: a.mechanism?.upstream ?? null, caller: a.mechanism?.caller ?? null },
    incidents: corr.incidents.map((i) => ({
      id: i.id,
      rootService: i.rootService,
      rootCause: i.rootCause,
      coverage: i.coverage,
      firstMs: i.firstMs,
      lastMs: i.lastMs,
      explanation: i.explanation,
      alerts: i.alerts.map((l) => ({
        service: l.alert.service,
        alertname: l.alert.alertname,
        firedAtMs: l.alert.firedAtMs,
        link: l.link,
        path: l.path,
        explanation: l.explanation,
        owner: owner.get(l.alert.service) ?? "unknown",
      })),
    })),
    notAffected: corr.notAffected,
    blastServices: blast.affectedServices.map((x) => ({ service: x.service, role: x.role })),
  };
}

/* ================================================================== */
/* R14: calibration over every scenario with ground truth             */
/* ================================================================== */

export interface CalibrationView {
  report: CalibrationReport;
  titles: Record<string, string>;
  scenarios: number;
}

/** Ground truth is data derived from each fixture's own records (never from the platform's output). Mirrors scripts/check-advanced.ts. */
function truthFor(config: PlatformConfig, id: string, s: ScenarioData): GroundTruth | null {
  const facts = factsFromRawContext(s.context);
  const rev = (pred: (r: ConfigRevision) => boolean) => s.revisions.find(pred);
  const attr = (r: ConfigRevision | undefined): GroundTruth | null => (r ? { scenarioId: id, expected: "attribute", cause: { objectKind: r.objectKind, objectName: r.objectName, field: r.field } } : null);
  const serverErr = s.spans.find(
    (x) => x.spanKind === "SERVER" && (x.statusCode ?? 0) >= 500 && x.parentSpanId && s.spans.some((p) => p.spanId === x.parentSpanId && p.spanKind === "CLIENT"),
  )?.service;
  switch (id) {
    case "A":
    case "G":
    case "I":
    case "J":
    case "O":
    case "Q":
      return attr(
        [...s.revisions]
          .filter((r) => /connectionPool\.tcp\.maxConnections/.test(r.field) && Number(r.currentValue) < Number(r.previousValue))
          .sort((x, y) => effective(y) - effective(x))[0],
      );
    case "B":
      return attr(rev((r) => r.objectKind === "Rollout"));
    case "C":
      return attr(rev((r) => r.objectKind === "EnvoyFilter"));
    case "D":
    case "L":
      return serverErr ? { scenarioId: id, expected: "external", upstream: serverErr } : null;
    case "E": {
      const pod = Object.values(facts.workloads).flatMap((w) => w.notReady)[0]?.name;
      return pod ? { scenarioId: id, expected: "attribute", cause: { objectKind: "Pod", objectName: pod } } : null;
    }
    case "F":
      return attr(rev((r) => new RegExp(config.safety.emergencyPattern).test(r.message)));
    case "H":
      return attr(rev((r) => /outlierDetection/.test(r.field)));
    case "K": {
      const lim = s.metrics.find((m) => m.labels.pool_max !== undefined && m.value >= Number(m.labels.pool_max));
      return attr(rev((r) => r.currentValue === lim?.labels.pool_max));
    }
    case "P":
      return { scenarioId: id, expected: "abstain" };
    default:
      return null;
  }
}

export const CALIBRATION_IDS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "O", "P", "Q"];

export function computeCalibration(root: string, config: PlatformConfig): CalibrationView | null {
  const outcomes: ScenarioOutcome[] = [];
  const truth: GroundTruth[] = [];
  const titles: Record<string, string> = {};
  for (const id of CALIBRATION_IDS) {
    const loaded = loadScenario(root, id);
    if (!loaded) continue;
    const s = loaded.data;
    titles[id] = s.title;
    outcomes.push(outcomeFromAttribution(id, attributeOn(config, s), s));
    const t = truthFor(config, id, s);
    if (t) truth.push(t);
  }
  if (outcomes.length === 0) return null;
  return { report: measureCalibration(outcomes, truth), titles, scenarios: outcomes.length };
}

/* ================================================================== */
/* R14: post-incident review from a fixture (fallback when no incident is resolved yet) */
/* ================================================================== */

export function computeFixtureReview(root: string, config: PlatformConfig, id = "A"): PostIncidentReview | null {
  const loaded = loadScenario(root, id);
  if (!loaded) return null;
  const s = loaded.data;
  const a = attributeOn(config, s);
  const policy = sloPolicyFor(config);
  const blast = measureBlastRadius({ requests: s.requests, metrics: s.metrics, services: config.services, dependencies: config.dependencies, policy, facts: factsFromRawContext(s.context), attribution: a });
  return generatePostIncidentReview({ incidentId: `REPLAY-${id}`, title: s.title, events: [], attribution: a, blast, status: "replay (no incident resolved yet)" });
}
