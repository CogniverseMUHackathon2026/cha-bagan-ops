import Link from "next/link";
import { Suspense } from "react";
import { ArrowRight, ArrowUpRight, CircleCheck, GitCommitHorizontal, Info, ShieldAlert, ShieldCheck } from "lucide-react";
import { TerraceBand } from "@/components/brand";
import { ErrorRateChart, LiveBudget, Sparkline, type Marker } from "@/components/charts";
import { BurnLadder, ExclusionWaterfall, Stat } from "@/components/overview";
import { burn, dateLong, hhmm, hhmmss, int, minutes, pct, pctSmart, who } from "@/lib/format";
import { runView } from "@/server/pages/data";
import { liveIncidentFor, statusOf, type LiveIncident } from "@/server/pages/incidents";
import type { RunView } from "@/server/view";
import { isLiveFeed, readFixtureIndex } from "@/server/scenarios";
import { AutoRefresh } from "@/components/auto-refresh";
import { ScenarioNotice } from "@/components/pages/scenario-notice";
import { scenarioState, unknownScenarioMessage } from "@/server/pages/scenario-state";

export default function OverviewPage({ searchParams }: { searchParams: Promise<{ s?: string }> }) {
  return (
    <Suspense fallback={<OverviewSkeleton />}>
      <Overview searchParams={searchParams} />
    </Suspense>
  );
}

async function Overview({ searchParams }: { searchParams: Promise<{ s?: string }> }) {
  const s = ((await searchParams).s ?? "A").toUpperCase();
  let view: RunView | null = null;
  let failure: string | null = null;
  try {
    view = await runView(s);
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  }
  if (!view && isLiveFeed(s)) return <LiveNotPublishing scenario={s} reason={failure} />;
  // In the catalog but not a run (R8-72H, an ungenerated Part II fixture): say what it is, not "not in the index".
  // Not in the catalog at all: the shared unknown-scenario notice (pnpm db:up / fixtures cannot help with a typo).
  const state = !view && !failure ? scenarioState(readFixtureIndex(), s).kind : null;
  if (state === "not-replayable" || state === "unknown")
    return (
      <div className="mx-auto max-w-[720px] px-8 py-24">
        <ScenarioNotice id={s} hrefFor={(id) => `/?s=${id}`} className="" />
      </div>
    );
  if (!view) return <Unavailable scenario={s} reason={failure} />;
  // The real lifecycle status of this replay's incident (same record the incident page acts on).
  const quiet = view.severity.severity === "NONE" || view.attribution.kind === "none";
  const live = await liveIncidentFor(view.run.id, { create: !quiet });
  return (
    <>
      {isLiveFeed(view.run.scenarioId) && <AutoRefresh seconds={15} />}
      <OverviewBody v={view} live={live} />
    </>
  );
}

/* ---------------------------------------------------------------- */

function OverviewBody({ v, live }: { v: RunView; live: LiveIncident }) {
  const e = v.health.edge;
  const att = v.attribution;
  const resolved = live?.status === "RESOLVED";
  const paging = e.decision === "page" && !resolved;
  const status = statusOf(v, live);
  const excludedShare = e.raw.total ? 1 - e.measured.total / e.raw.total : 0;
  const fastest = e.firing ?? e.tiers[0];
  const cause = att.cause;
  const ce = cause?.changeEvent.kind === "revision" ? cause.changeEvent : null;

  const markers: Marker[] = [];
  if (ce) {
    const near = (t?: number) => t !== undefined && v.run.windowStartMs - t < 15 * 60_000;
    if (near(ce.committedAtMs)) markers.push({ t: ce.committedAtMs, label: `Commit ${ce.commitSha}`, sub: who(cause?.principals?.author), tone: "ink" });
    if (near(ce.mergedAtMs)) markers.push({ t: ce.mergedAtMs!, label: "Merged", tone: "ink" });
    if (near(ce.syncedAtMs)) markers.push({ t: ce.syncedAtMs!, label: "Synced to mesh", tone: "warn" });
  }
  if (att.onsetMs) markers.push({ t: att.onsetMs, label: "Failures begin", tone: "crit" });

  const userSeries = v.series.map((p) => (p.userTotal ? p.userBad / p.userTotal : 0));
  const rawSeries = v.series.map((p) => (p.rawTotal ? p.rawBad / p.rawTotal : 0));
  const firstGate = v.gates[0]?.decision;
  const firstAction = v.plan?.actions[0];
  const incidentHref = `/incidents/${v.run.scenarioId}`;

  return (
    <div className="pb-24">
      {/* ------------------------------------------------ hero */}
      <section className="relative overflow-hidden border-b border-line">
        <div className="guides" />
        <TerraceBand id="hero" className="absolute -bottom-[2px] left-0 h-[300px] w-full [mask-image:linear-gradient(to_right,transparent,black_18%)]" />
        <div className="relative mx-auto grid max-w-[1120px] grid-cols-12 gap-8 px-8 pb-[150px] pt-11">
          <div className="rise col-span-7">
            <div className="eyebrow flex items-center gap-2">
              <span className={`pill ${paging ? "pill-crit" : "pill-ok"} !h-5`}>
                {resolved ? <CircleCheck size={12} /> : <span className="dot dot-live" />}{" "}
                {resolved ? "Resolved" : paging ? "Paging" : e.decision === "ticket" ? "Ticket" : "Healthy"}
              </span>
              Edge health · {dateLong(v.run.evaluationMs)}, {hhmmss(v.run.evaluationMs)} +06:00
            </div>
            <h1 className="display mt-4 text-[40px] text-ink">
              {resolved && e.decision !== "none" ? (
                <>
                  {pctSmart(e.measured.errorRate)} of payments were failing.{" "}
                  <span className="muted">The fix is applied and verified; {live?.id} is closed.</span>
                </>
              ) : paging ? (
                <>
                  {pctSmart(e.measured.errorRate)} of payments are failing.{" "}
                  <span className="muted">The error budget is burning {burn(fastest.short.burn)} too fast.</span>
                </>
              ) : (
                <>
                  Users are fine: {pctSmart(e.measured.errorRate)} failing.{" "}
                  <span className="muted">
                    The dashboard says {pctSmart(e.raw.errorRate)} — {pct(excludedShare, 0)} of that traffic was never a user&apos;s request.
                  </span>
                </>
              )}
            </h1>
            <p className="mt-5 max-w-[540px] text-[15.5px] leading-relaxed text-ink-2">{att.summary}</p>
            <div className="mt-7 flex items-center gap-3">
              <Link href={incidentHref} className="btn btn-primary !h-9 !px-4 !text-[13.5px]">
                {att.kind === "none" && !live ? "Review scenario" : `${resolved ? "Review resolved incident" : "Open incident"} INC-${v.run.scenarioId}`}{" "}
                <ArrowRight size={15} />
              </Link>
              <a href="#sli" className="btn btn-ghost !h-9">
                Why this number? <ArrowUpRight size={14} />
              </a>
            </div>
          </div>

          {/* floating incident card */}
          <div className="rise col-span-5 [animation-delay:120ms]">
            <div className="relative mt-2 rounded-2xl bg-surface shadow-float">
              <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
                <div className="flex items-center gap-2">
                  <span className={`pill ${v.severity.severity === "SEV-1" ? "pill-crit" : v.severity.severity === "SEV-2" ? "pill-warn" : "pill-mute"}`}>
                    {v.severity.severity}
                  </span>
                  <span className="mono text-[12px] font-semibold text-ink-2">INC-{v.run.scenarioId}</span>
                  {live && (
                    <span
                      className="mono rounded-md bg-surface-2 px-1.5 py-0.5 text-[11px] text-ink-3 ring-1 ring-line"
                      title={`Incident record in the API (event-sourced) · ${live.status}`}
                    >
                      {live.id}
                    </span>
                  )}
                </div>
                {live || att.kind !== "none" ? (
                  <span className={`pill pill-${status.tone}`}>{status.label.toLowerCase()}</span>
                ) : (
                  <span className="pill pill-mute">no incident</span>
                )}
              </div>
              <div className="px-5 pt-4">
                <div className="label">{resolved ? "Cause" : "Most likely cause"}</div>
                {cause ? (
                  <>
                    <div className="mt-1 text-[14px] font-semibold tracking-[-0.01em] text-ink">
                      {cause.objectKind}/<span className="text-accent-ink">{cause.objectName}</span>
                    </div>
                    <div className="mono mt-0.5 truncate text-[11.5px] text-ink-3">{cause.field}</div>
                    <div className="diff mt-3 overflow-hidden rounded-lg bg-surface-2 py-1 ring-1 ring-line">
                      <div className="ln del">
                        <span />
                        <span>−</span>
                        <span className="truncate">
                          <span className="tok-k">{cause.field.split(".").pop()}: </span>
                          <span className="tok-v">{cause.previousValue}</span>
                        </span>
                      </div>
                      <div className="ln add">
                        <span />
                        <span>+</span>
                        <span className="truncate">
                          <span className="tok-k">{cause.field.split(".").pop()}: </span>
                          <span className="tok-v">{cause.currentValue}</span>
                        </span>
                      </div>
                    </div>
                    {ce && (
                      <div className="mt-3 flex items-center gap-2 text-[12px] text-ink-3">
                        <GitCommitHorizontal size={14} />
                        <span className="mono font-semibold text-ink-2">{ce.commitSha}</span>
                        <span className="truncate">“{ce.message}”</span>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="mt-1 text-[13.5px] leading-snug text-ink-2">
                    {att.kind === "external"
                      ? `Genuine errors from ${att.externalUpstream}: no configuration change explains them.`
                      : att.kind === "declined"
                        ? "Not enough evidence to name a cause. A human reviews it with the gaps listed."
                        : "Nothing failed for users in this window."}
                  </div>
                )}
              </div>
              <div className="mt-4 border-t border-line px-5 py-3.5">
                <div className="label">{resolved ? "Applied fix" : "Safe next step"}</div>
                {resolved ? (
                  <div className="mt-1.5 flex items-start gap-2.5">
                    <CircleCheck size={18} className="mt-0.5 flex-none text-accent" />
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold text-ink">Fix applied and verified</div>
                      <div className="mt-0.5 line-clamp-2 text-[12px] leading-snug text-ink-3">
                        {live?.id} ran its approved plan, passed verification and is closed. Replay the scenario to open a fresh incident.
                      </div>
                    </div>
                  </div>
                ) : firstAction && firstGate ? (
                  <div className="mt-1.5 flex items-start gap-2.5">
                    {firstGate.outcome === "execute" ? (
                      <ShieldCheck size={18} className="mt-0.5 flex-none text-accent" />
                    ) : (
                      <ShieldAlert size={18} className={`mt-0.5 flex-none ${firstGate.outcome === "refused" ? "text-crit" : "text-warn"}`} />
                    )}
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold text-ink">{firstAction.title}</div>
                      <div className="mt-0.5 line-clamp-2 text-[12px] leading-snug text-ink-3">
                        {firstGate.summary}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="mt-1 text-[12.5px] text-ink-3">No action proposed.</div>
                )}
              </div>
            </div>
          </div>
        </div>
      </section>

      <div className="mx-auto max-w-[1120px] px-8">
        {/* ------------------------------------------------ KPI strip */}
        <section className="rise relative -mt-[86px] grid grid-cols-4 divide-x divide-line rounded-2xl bg-surface shadow-card [animation-delay:200ms]">
          <Stat
            label={
              <>
                <span className="h-2 w-2 rounded-full bg-accent" /> Users felt
              </>
            }
            aside={<Sparkline values={userSeries} tone={paging ? "crit" : "accent"} w={78} />}
            foot={
              <>
                <span className="num">{int(e.measured.bad)}</span> of <span className="num">{int(e.measured.total)}</span> payments failed
              </>
            }
          >
            <span className="num">{pctSmart(e.measured.errorRate)}</span>
          </Stat>
          <Stat
            label={
              <>
                <span className="h-0.5 w-2.5 bg-[var(--chart-raw)]" /> Dashboard counted
              </>
            }
            aside={<Sparkline values={rawSeries} tone="ink" w={78} />}
            foot={
              excludedShare > 0 ? (
                <>
                  <span className="num">{int(e.raw.total - e.measured.total)}</span> attempts weren&apos;t users&apos; requests
                </>
              ) : (
                "Same as users: nothing to exclude"
              )
            }
          >
            <span className="num text-ink-2">{pctSmart(e.raw.errorRate)}</span>
          </Stat>
          <Stat
            label="Fastest burn"
            foot={
              <>
                Tier {fastest.tier} pages at <span className="num">{fastest.threshold}×</span> · SLO {pct(e.policy.objective, 1)}
              </>
            }
          >
            <span className={`num ${fastest.fires ? "text-crit" : ""}`}>{burn(fastest.short.burn)}</span>
          </Stat>
          <Stat
            label={
              <>
                Error budget left <span className="pill pill-mute !h-4 !px-1.5 !text-[10px]">projected</span>
              </>
            }
            foot={
              <>
                <span className="num">{pct(e.budget.consumedFraction, 2)}</span> of {e.policy.windowDays} days&apos; budget used in{" "}
                {minutes((v.run.evaluationMs - v.run.windowStartMs) / 60_000)}
              </>
            }
          >
            <LiveBudget remaining={e.budget.remainingFraction} burnRate={fastest.short.burn} windowDays={e.policy.windowDays} />
          </Stat>
        </section>

        {/* ------------------------------------------------ chart */}
        <section id="sli" className="card mt-6 scroll-mt-20">
          <div className="card-hd !items-start !pt-5">
            <div>
              <div className="card-title">What users felt, against what the dashboard counted</div>
              <div className="card-sub mt-0.5">
                Error rate in 10-second buckets · {hhmm(v.run.windowStartMs)}–{hhmm(v.run.windowEndMs)} +06:00 · hover for exact counts
              </div>
            </div>
            <div className="flex items-center gap-4 text-[12px] text-ink-2">
              <span className="flex items-center gap-1.5">
                <span className="h-[3px] w-4 rounded bg-accent" /> User-visible
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-4 border-t-2 border-dashed border-[var(--chart-raw)]" /> Raw attempts
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-4 border-t border-dashed border-crit" /> Budget line
              </span>
            </div>
          </div>
          <div className="px-3 pb-3 pt-1">
            <ErrorRateChart
              points={v.series}
              bucketMs={v.bucketMs}
              allowed={e.allowedErrorRate}
              markers={markers}
              windowStartMs={v.run.windowStartMs}
              windowEndMs={v.run.windowEndMs}
            />
          </div>
          {v.health.edge.pathsAgree !== null && (
            <div className="flex items-start gap-6 border-t border-line px-5 py-3 text-[12px] leading-relaxed text-ink-3">
              <span className="flex flex-none items-center gap-2">
                <Info size={14} className="text-ink-4" />
                <span>
                  Cross-checked on the edge counters <span className="mono text-ink-2">http_requests_total</span>:{" "}
                  {v.health.edge.pathsAgree ? (
                    <span className="font-semibold text-accent-ink">both paths agree</span>
                  ) : (
                    <span className="font-semibold text-crit-ink">paths disagree</span>
                  )}
                </span>
              </span>
              <span className="ml-auto max-w-[460px] text-right">{e.assumptionNote}</span>
            </div>
          )}
        </section>

        {/* ------------------------------------------------ waterfall + ladder */}
        <section className="mt-6 grid grid-cols-2 gap-6">
          <div className="card">
            <div className="card-hd">
              <div>
                <div className="eyebrow">Honest indicator</div>
                <div className="card-title mt-1">Every request we didn&apos;t count, and why</div>
              </div>
            </div>
            <div className="px-5 pb-4 pt-2">
              <ExclusionWaterfall e={e} />
            </div>
          </div>
          <div id="burn" className="card scroll-mt-20">
            <div className="card-hd">
              <div>
                <div className="eyebrow">Multi-window burn</div>
                <div className="card-title mt-1">Which alarm rings, and why it&apos;s not a blip</div>
              </div>
            </div>
            <div className="px-5 pb-5 pt-3">
              <BurnLadder e={e} />
            </div>
          </div>
        </section>

        {/* ------------------------------------------------ services */}
        <section className="card mt-6 overflow-hidden">
          <div className="card-hd pb-3">
            <div>
              <div className="card-title">Services on the payment path</div>
              <div className="card-sub mt-0.5">Charged to the user-visible budget. Internal services are reported, never charged.</div>
            </div>
            <Link href={`/topology?s=${v.run.scenarioId}`} className="link flex items-center gap-1 text-[12.5px]">
              Topology <ArrowRight size={13} />
            </Link>
          </div>
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-y border-line bg-surface-2 text-left text-[11.5px] font-medium text-ink-3">
                <th className="py-2 pl-5 font-medium">Service</th>
                <th className="py-2 font-medium">Owner</th>
                <th className="py-2 text-right font-medium">Requests</th>
                <th className="py-2 text-right font-medium">Failed</th>
                <th className="py-2 text-right font-medium">Error rate</th>
                <th className="py-2 text-right font-medium">5-min burn</th>
                <th className="py-2 pr-5 text-right font-medium">Role in incident</th>
              </tr>
            </thead>
            <tbody>
              {v.health.services.map((svc) => {
                const ev = svc.evaluation;
                const role = v.blast.affectedServices.find((a) => a.service === svc.id);
                return (
                  <tr key={svc.id} className="border-b border-line-2 transition-colors last:border-0 hover:bg-surface-2">
                    <td className="py-3 pl-5">
                      <div className="font-semibold text-ink">{svc.name}</div>
                      <div className="mono text-[11.5px] text-ink-3">{svc.id}</div>
                    </td>
                    <td className="py-3 text-ink-2">{svc.owner}</td>
                    <td className="num py-3 text-right text-ink-2">{int(ev.measured.total)}</td>
                    <td className="num py-3 text-right text-ink-2">{int(ev.measured.bad)}</td>
                    <td className={`num py-3 text-right font-semibold ${ev.decision === "page" ? "text-crit" : "text-ink"}`}>{pctSmart(ev.measured.errorRate)}</td>
                    <td className="num py-3 text-right text-ink-2">{burn(ev.singleWindow.burn)}</td>
                    <td className="py-3 pr-5 text-right">
                      {role ? (
                        <span
                          className={`pill ${role.role === "cause" ? "pill-crit" : role.role === "constrained" ? "pill-warn" : role.role === "symptom" ? "pill-info" : "pill-mute"}`}
                          title={role.reason}
                        >
                          {role.role}
                        </span>
                      ) : (
                        <span className="text-[12px] text-ink-4">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
              {v.health.internal.map((svc) => (
                <tr key={svc.id} className="border-b border-line-2 bg-[repeating-linear-gradient(135deg,transparent_0_8px,var(--line-2)_8px_9px)] last:border-0">
                  <td className="py-3 pl-5">
                    <div className="font-medium text-ink-2">{svc.name}</div>
                    <div className="mono text-[11.5px] text-ink-4">{svc.id} · off the edge path</div>
                  </td>
                  <td className="py-3 text-ink-3">{svc.owner}</td>
                  <td className="num py-3 text-right text-ink-3">{int(svc.counts.total)}</td>
                  <td className="num py-3 text-right text-ink-3">{int(svc.counts.bad)}</td>
                  <td className="num py-3 text-right text-ink-3">{pctSmart(svc.counts.errorRate)}</td>
                  <td className="py-3 text-right text-[12px] text-ink-4">not charged</td>
                  <td className="py-3 pr-5 text-right text-[12px] text-ink-4">—</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        {/* ------------------------------------------------ replay library */}
        <section className="mt-10">
          <div className="flex items-end justify-between">
            <div>
              <div className="eyebrow">Replay library</div>
              <h2 className="display mt-1.5 text-[24px] text-ink">
                Eight recorded nights. <span className="muted">Replay any of them; every number is recomputed.</span>
              </h2>
            </div>
          </div>
          <div className="mt-5 grid grid-cols-4 gap-4">
            {v.scenarios.map((sc) => {
              const on = sc.id === v.run.scenarioId;
              return (
                <Link
                  key={sc.id}
                  href={`/?s=${sc.id}`}
                  data-on={on}
                  className="group relative overflow-hidden rounded-xl bg-surface p-4 shadow-card transition-all hover:-translate-y-0.5 hover:shadow-pop data-[on=true]:ring-2 data-[on=true]:ring-accent"
                >
                  <div className="flex items-center justify-between">
                    <span className={`grid h-7 min-w-7 place-items-center rounded-lg px-1.5 text-[13px] font-bold ${on ? "bg-accent text-white" : "bg-surface-3 text-ink-2"}`}>
                      {sc.id}
                    </span>
                    <span className="text-[11px] text-ink-4">{isLiveFeed(sc.id) ? (sc.runId ? "live feed" : "not publishing") : sc.runId ? "replayed" : "not yet played"}</span>
                  </div>
                  <div className="mt-3 text-[13px] font-semibold leading-snug text-ink">{sc.title}</div>
                  <ArrowRight size={14} className="absolute bottom-4 right-4 text-ink-4 opacity-0 transition-opacity group-hover:opacity-100" />
                </Link>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- */

function Unavailable({ scenario, reason }: { scenario: string; reason: string | null }) {
  return (
    <div className="mx-auto max-w-[720px] px-8 py-24">
      <div className="eyebrow">Scenario {scenario}</div>
      <h1 className="display mt-3 text-[34px] text-ink">
        We couldn&apos;t load this replay. <span className="muted">Nothing was changed.</span>
      </h1>
      <p className="mt-4 text-[14.5px] leading-relaxed text-ink-2">
        {reason ?? unknownScenarioMessage(scenario)} Start Postgres with <span className="mono">pnpm db:up</span>, generate
        fixtures with <span className="mono">pnpm fixtures</span>, then reload.
      </p>
      <Link href="/?s=A" className="btn btn-outline mt-6">
        Back to scenario A
      </Link>
    </div>
  );
}

function LiveNotPublishing({ scenario, reason }: { scenario: string; reason: string | null }) {
  return (
    <div className="mx-auto max-w-[720px] px-8 py-24">
      <div className="eyebrow">Live feed {scenario}</div>
      <h1 className="display mt-3 text-[34px] text-ink">
        Nothing has been published yet. <span className="muted">Start the demo mesh.</span>
      </h1>
      <p className="mt-4 text-[14.5px] leading-relaxed text-ink-2">
        Run <span className="mono">pnpm mesh</span> in a second terminal. It starts five real services, sends them traffic and posts a
        snapshot of the last 5 minutes here every 30 seconds. This page refreshes on its own.
        {reason ? <span className="mt-2 block text-ink-3">({reason})</span> : null}
      </p>
      <AutoRefresh seconds={10} />
    </div>
  );
}

function OverviewSkeleton() {
  return (
    <div className="pb-24">
      <section className="relative overflow-hidden border-b border-line">
        <div className="guides" />
        <div className="relative mx-auto grid max-w-[1120px] grid-cols-12 gap-8 px-8 pb-[150px] pt-11">
          <div className="col-span-7">
            <div className="skeleton h-5 w-64" />
            <div className="skeleton mt-5 h-11 w-full" />
            <div className="skeleton mt-3 h-11 w-4/5" />
            <div className="skeleton mt-3 h-11 w-3/5" />
            <div className="skeleton mt-6 h-16 w-[520px]" />
          </div>
          <div className="col-span-5">
            <div className="skeleton h-[330px] w-full !rounded-2xl" />
          </div>
        </div>
      </section>
      <div className="mx-auto max-w-[1120px] px-8">
        <div className="skeleton relative -mt-[86px] h-[112px] w-full !rounded-2xl" />
        <div className="skeleton mt-6 h-[380px] w-full !rounded-2xl" />
      </div>
    </div>
  );
}
