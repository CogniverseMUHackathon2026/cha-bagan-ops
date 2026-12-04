// Live feeds: snapshots of real traffic posted by a running system (demo-mesh/) instead of replayed from a fixture.
//
// A snapshot is the same compact scenario document the fixtures use (Appendix A.2: request observations, metric
// series, log lines, trace spans, config revisions, context), so it goes through the same anti-corruption layer
// (parseScenario) and becomes an ordinary immutable run. Every page, the incident API and the agent then read it
// exactly as they read a replay. Only the source differs: these rows were measured, not generated.

import { FixtureFormatError, parseScenario } from "@ops/adapters";
import type { Ctx } from "./context";
import { computeHealth, healthSummary } from "./health";
import { isLiveFeed, LIVE_FEEDS } from "./scenarios";

/** Upper bounds for one snapshot: a 5-minute window at the demo mesh's rates is far below these. */
export const LIVE_LIMITS = { bytes: 16_000_000, requests: 200_000, metrics: 5_000, logs: 5_000, spans: 10_000, revisions: 2_000 } as const;

export class LiveSnapshotError extends Error {
  constructor(
    readonly code: "UNKNOWN_FEED" | "INVALID_SNAPSHOT" | "SNAPSHOT_TOO_LARGE",
    message: string,
    readonly detail: string,
  ) {
    super(message);
  }
}

export type IngestResult = {
  run: Awaited<ReturnType<Ctx["scenarios"]["createRun"]>>;
  counts: Record<string, number>;
  summary: ReturnType<typeof healthSummary>;
};

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Validate a posted snapshot and store it as a new run of its live feed. */
export async function ingestLiveSnapshot(ctx: Ctx, doc: any, actor: string): Promise<IngestResult> {
  const feed = typeof doc?.scenario?.id === "string" ? doc.scenario.id : "";
  if (!isLiveFeed(feed)) {
    throw new LiveSnapshotError("UNKNOWN_FEED", `"${feed}" is not a live feed`, `scenario.id must be one of: ${LIVE_FEEDS.map((f) => f.id).join(", ")}`);
  }
  const sizes = {
    requests: doc?.request_observations?.rows?.length ?? 0,
    metrics: doc?.metric_series?.length ?? 0,
    logs: doc?.log_lines?.length ?? 0,
    spans: doc?.trace_spans?.length ?? 0,
    revisions: doc?.config_revisions?.length ?? 0,
  };
  for (const [k, n] of Object.entries(sizes)) {
    const max = LIVE_LIMITS[k as keyof typeof sizes];
    if (n > max) throw new LiveSnapshotError("SNAPSHOT_TOO_LARGE", `${k}: ${n} items`, `At most ${max} ${k} per snapshot; publish a shorter window`);
  }

  let data;
  try {
    data = parseScenario(doc);
  } catch (e) {
    if (e instanceof FixtureFormatError) throw new LiveSnapshotError("INVALID_SNAPSHOT", "The snapshot is not a valid compact scenario", e.message);
    throw e;
  }
  if (!(data.windowEndMs > data.windowStartMs)) {
    throw new LiveSnapshotError("INVALID_SNAPSHOT", "window.end must be after window.start", `${new Date(data.windowStartMs).toISOString()} .. ${new Date(data.windowEndMs).toISOString()}`);
  }

  const context = { ...data.context, live: { ...((data.context.live as object | undefined) ?? {}), feed, ingestedAt: new Date().toISOString() } };
  const run = await ctx.scenarios.createRun({
    scenarioId: feed,
    title: data.title || LIVE_FEEDS.find((f) => f.id === feed)!.title,
    description: data.description,
    seed: null,
    windowStartMs: data.windowStartMs,
    windowEndMs: data.windowEndMs,
    evaluationMs: data.evaluationMs,
    context,
    requests: data.requests,
    metrics: data.metrics,
    logs: data.logs,
    spans: data.spans,
    revisions: data.revisions,
  });
  const counts = {
    requestObservations: data.requests.length,
    metricSeries: data.metrics.length,
    logLines: data.logs.length,
    traceSpans: data.spans.length,
    configRevisions: data.revisions.length,
  };
  await ctx.audit.append({
    entityId: run.id,
    eventType: "live_snapshot_ingested",
    actor,
    payload: { scenarioId: feed, window: { start: new Date(data.windowStartMs).toISOString(), end: new Date(data.windowEndMs).toISOString() }, counts },
  });
  const summary = healthSummary(await computeHealth(ctx, run));
  await ctx.audit.append({ entityId: run.id, eventType: "indicator_computed", actor: "platform", payload: summary });
  return { run, counts, summary };
}
