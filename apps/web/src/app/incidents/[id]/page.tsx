import Link from "next/link";
import { Suspense } from "react";
import { io } from "next/cache";
import { AlertTriangle, ChevronRight, CircleCheck, CircleSlash, GitMerge, GitPullRequestArrow, RefreshCw, User, XCircle } from "lucide-react";
import { allowedCommands, type AutonomyLevel } from "@ops/core";
import { EvidenceTabs, PlanPanel } from "@/components/incident";
import { AgentCard, type ReasoningInfo } from "@/components/incident-agent";
import { CauseMenu, IncidentHeaderMenu, type LiveIncident } from "@/components/incident-checkpoints";
import { GitOpsRemediationCard } from "@/components/gitops-remediation";
import { burn, hhmmss, initials, int, minutes, pct, pctSmart, who } from "@/lib/format";
import { getCtx } from "@/server/context";
import { buildRunView, type RunView } from "@/server/view";
import { getIncidentCtx } from "@/server/incidents/context";
import { ensureIncidentForRun, gateView, loadIncident } from "@/server/incidents/service";
import { reasoningStatus } from "@/server/incidents/agent";
import { isLiveFeed, readFixtureIndex } from "@/server/scenarios";
import { PageScenario } from "@/components/page-scenario";
import type { Metadata } from "next";
import { incidentRoute } from "@/server/pages/scenario-state";
import { ScenarioNotice } from "@/components/pages/scenario-notice";
import type { LiveRemediation } from "@ops/adapters/src/db/liveRemediationStore";

type Params = Promise<{ id: string }>;

/**
 * The tab names the incident: "INC-580 · payments-api · SEV-1" for an incident record, "INC-A · <scenario title>" for a
 * scenario's incident. Reads one row (or the catalog); the page body itself already renders per request.
 */
export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const route = incidentRoute((await params).id);
  const site = "Cha-Bagan Ops";
  if (route.kind === "scenario") {
    const entry = readFixtureIndex().scenarios.find((s) => s.id === route.id);
    return { title: entry ? `INC-${route.id} · ${entry.title} · ${site}` : `INC-${route.id} · Incident · ${site}` };
  }
  try {
    const row = await (await getIncidentCtx()).incidents.get(route.id);
    if (row) return { title: [row.id, row.service, row.severity, site].filter(Boolean).join(" · ") };
  } catch {
    // Store unreachable: the page says so; the tab still names what was asked for.
  }
  return { title: `${route.id} · Incident · ${site}` };
}

export default function IncidentPage({ params }: { params: Params }) {
  return (
    <Suspense fallback={<IncidentSkeleton />}>
      <Incident params={params} />
    </Suspense>
  );
}

/** Nothing to show: an incident id the store does not hold, or a scenario id with no run (unknown, R8-72H, live not publishing). */
function IncidentNotFound({ route, failure }: { route: ReturnType<typeof incidentRoute>; failure: string | null }) {
  const name = route.kind === "incident" ? route.id : `INC-${route.id}`;
  return (
    <div className="mx-auto max-w-[720px] px-8 py-24">
      <div className="eyebrow">{name}</div>
      <h1 className="display mt-3 text-[34px] text-ink">
        No incident called {name}. <span className="muted">We won&apos;t guess a similar one.</span>
      </h1>
      {failure || route.kind === "incident" ? (
        <>
          <p className="mt-4 text-[14.5px] text-ink-2">
            {failure ?? "The incident store holds no incident with that id. GET /api/incidents lists the ones that exist; ids are never guessed."}
          </p>
          <Link href={route.kind === "incident" ? "/incidents" : "/incidents/A"} className="btn btn-outline mt-6">
            {route.kind === "incident" ? "All incidents" : "Open INC-A"}
          </Link>
        </>
      ) : (
        <ScenarioNotice id={route.id} hrefFor={(id) => `/incidents/${id}`} className="mt-6" />
      )}
    </div>
  );
}

/** The autonomy the server acts at (GET /api/settings): the plan is gated exactly as the action route will gate it. */
type Autonomy = { autonomy: AutonomyLevel; killSwitch: boolean; effective: AutonomyLevel; known: boolean };

async function serverAutonomy(): Promise<Autonomy> {
  try {
    const s = await (await getIncidentCtx()).settings.get();
    return { autonomy: s.autonomy, killSwitch: s.killSwitch, effective: s.effectiveAutonomy, known: true };
  } catch {
    // Settings store unreachable: show the default gate, and say so on the plan.
    return { autonomy: "L2", killSwitch: false, effective: "L2", known: false };
  }
}

async function Incident({ params }: { params: Params }) {
  // /incidents/A (and INC-A) name a scenario's incident; /incidents/INC-482 names that incident, as the API lists it.
  const rawId = (await params).id;
  const route = incidentRoute(rawId);
  await io(); // the analysis and the incident clock read the wall time: render per request
  const settings = await serverAutonomy();
  let view: RunView | null = null;
  let failure: string | null = null;
  let incidentId: string | null = null;
  try {
    // Configured level + kill switch, exactly as the server's gate runs them (the switch blocks at the autonomy guard).
    const gate = { killSwitch: settings.killSwitch };
    if (route.kind === "incident") {
      // That incident's own run (not necessarily its scenario's latest replay), with that incident's lifecycle.
      const row = await (await getIncidentCtx()).incidents.get(route.id);
      if (row) {
        const ctx = await getCtx();
        const run = await ctx.scenarios.getRun(row.runId);
        if (!run) failure = `Run ${row.runId} of ${row.id} was not found: the incident's telemetry is missing.`;
        else {
          incidentId = row.id;
          view = await buildRunView(ctx, run.scenarioId, settings.autonomy, { ...gate, run });
        }
      }
    } else {
      view = await buildRunView(await getCtx(), route.id, settings.autonomy, gate);
    }
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  }
  if (!view) return <IncidentNotFound route={route} failure={failure} />;
  // Open (or reuse) the API incident for this replay so the plan buttons act on real, audited state.
  let live: Live = null;
  let orders: LiveRemediation[] = [];
  try {
    const ictx = await getIncidentCtx();
    const target = incidentId ?? (await ensureIncidentForRun(ictx, view.run.id)).incident?.id ?? null;
    live = target ? await liveIncident(ictx, target) : null;
    // A live feed (demo-mesh): what the real system did with the approved fix.
    if (live && isLiveFeed(view.run.scenarioId)) orders = await ictx.liveRemediations.list({ incidentId: live.id, limit: 500 });
  } catch {
    live = null;
  }
  return (
    <>
      {/* /incidents/INC-n does not name its scenario: tell the top-bar switcher which one this incident belongs to. */}
      <PageScenario path={`/incidents/${rawId}`} scenario={view.run.scenarioId} />
      <IncidentBody v={view} live={live} settings={settings} reasoning={reasoningInfo()} orders={orders} />
    </>
  );
}

/** What the human checkpoints act on: the API incident's own status, cause, severity and current plan (its action ids). */
async function liveIncident(ctx: Awaited<ReturnType<typeof getIncidentCtx>>, id: string): Promise<LiveIncident> {
  const l = await loadIncident(ctx, id);
  const s = l.state;
  const c = s.processing.attribution?.cause;
  const by = s.decisions.attributionConfirmedBy;
  return {
    id,
    status: s.status,
    severity: l.row.severity ?? s.severity ?? null,
    severityReason: l.row.severityReason ?? s.severityReason ?? null,
    cause: c
      ? { objectKind: c.objectKind, objectName: c.objectName, field: c.field, previousValue: c.previousValue, currentValue: c.currentValue, changeEvent: c.changeEvent }
      : null,
    causeRuledOut: s.processing.attribution?.ruledOut ?? [],
    causeEvidence: s.processing.attribution?.evidence ?? [],
    confirmedBy: by ? { id: by.id, role: by.role } : null,
    allowedCommands: allowedCommands(s.status),
    plan: l.plan
      ? {
          id: l.plan.id,
          actions: l.plan.actions.map((a) => {
            const g = gateView(l, a);
            return {
              id: a.id,
              level: a.level,
              channel: a.channel,
              title: a.title,
              args: a.args as Record<string, string | number | boolean>,
              approverRole: g.approverRole,
              gateOutcome: g.decision.outcome,
            };
          }),
        }
      : null,
    pendingActionId: s.processing.pendingApproval?.actionId ?? null,
  };
}

function reasoningInfo(): ReasoningInfo {
  try {
    const r = reasoningStatus();
    return { adapter: r.adapter, requested: r.requested, model: r.model, degradedReason: r.degradedReason, breaker: r.breaker };
  } catch (e) {
    return { adapter: "unknown", requested: "unknown", model: null, degradedReason: e instanceof Error ? e.message : "reasoning status unavailable", breaker: "n/a" };
  }
}

/* ---------------------------------------------------------------- */

const STAGES = ["Detected", "Attributed", "Planned", "Awaiting approval", "Executing", "Verifying", "Resolved"] as const;

type Live = LiveIncident | null;
/** Lifecycle status from the incident API → stepper position. PLANNING means a plan exists and nothing is approved yet. */
const STATUS_STAGE: Record<string, number> = {
  DETECTED: 0,
  ATTRIBUTING: 0,
  ATTRIBUTED: 1,
  NEEDS_REVIEW: 1,
  PLANNING: 2,
  AWAITING_APPROVAL: 3,
  EXECUTING: 4,
  VERIFYING: 5,
  RESOLVED: 6,
  CLOSED: 6,
  ESCALATED: 3,
};
/** Lifecycle status → the words on the status pill: what the API says, not what the analysis would predict. */
const STATUS_TEXT: Record<string, string> = {
  DETECTED: "detected",
  ATTRIBUTING: "attributing",
  ATTRIBUTED: "attributed",
  PLANNING: "planning · plan ready for review",
  AWAITING_APPROVAL: "awaiting approval",
  EXECUTING: "executing",
  VERIFYING: "verifying recovery",
};

function IncidentBody({ v, live, settings, reasoning, orders = [] }: { v: RunView; live: Live; settings: Autonomy; reasoning: ReasoningInfo; orders?: LiveRemediation[] }) {
  const incidentId = live?.id ?? null;
  const e = v.health.edge;
  const att = v.attribution;
  const cause = att.cause;
  const ce = cause?.changeEvent.kind === "revision" ? cause.changeEvent : null;
  const mech = att.mechanism;
  const firstGate = v.gates[0]?.decision;
  // Without an API incident (store unavailable), fall back to what the analysis and gate imply.
  const derived =
    att.status === "NEEDS_REVIEW" ? 1 : !v.plan ? 1 : firstGate?.outcome === "requires_approval" ? 3 : firstGate?.outcome === "execute" ? 4 : 2;
  const stage = live && live.status in STATUS_STAGE ? STATUS_STAGE[live.status] : derived;
  const step = live?.status === "RESOLVED" || live?.status === "CLOSED" ? STAGES.length : stage;
  // Tones follow the incident list (server/pages/incidents.ts statusOf): resolved ok, human-owned warn, in flight info.
  const statusPill =
    live?.status === "RESOLVED" || live?.status === "CLOSED"
      ? { tone: "pill-ok", text: "resolved" }
      : live?.status === "ESCALATED"
        ? { tone: "pill-warn", text: "escalated to a human" }
        : att.status === "NEEDS_REVIEW" || live?.status === "NEEDS_REVIEW"
          ? { tone: "pill-warn", text: "needs human review" }
          : { tone: "pill-info", text: (live && STATUS_TEXT[live.status]) ?? STAGES[stage].toLowerCase() };
  const why: Record<string, string> = {};
  for (const r of [...att.evidence.metrics, ...att.evidence.logs, ...att.evidence.spans]) why[r.id] = r.why;
  // The incident's severity (a human may have changed it), else the assessment.
  const severity = live?.severity ?? v.severity.severity;
  const sevChanged = !!live?.severity && live.severity !== v.severity.severity;
  const sevTone = severity === "SEV-1" ? "pill-crit" : severity === "SEV-2" ? "pill-warn" : "pill-mute";
  const caller = mech?.caller ?? v.entryService;

  return (
    <div className="pb-24">
      {/* ------------------------------------------------ header */}
      <section className="relative overflow-hidden border-b border-line bg-[var(--terrace-soft)]">
        <div className="guides" />
        <div className="relative mx-auto max-w-[1120px] px-8 pb-7 pt-7">
          <nav className="flex items-center gap-1.5 text-[12.5px] text-ink-3" aria-label="Breadcrumb">
            <Link href={`/incidents?s=${v.run.scenarioId}`} className="hover:text-ink">
              Incidents
            </Link>
            <ChevronRight size={13} />
            <span className="mono font-semibold text-ink-2">INC-{v.run.scenarioId}</span>
            {incidentId && (
              <span className="mono ml-1 rounded-md bg-surface px-1.5 py-0.5 text-[11px] text-ink-3 ring-1 ring-line" title="Incident record in the API (event-sourced)">
                {incidentId}
              </span>
            )}
          </nav>
          <div className="rise mt-4 flex items-center gap-2">
            <span className={`pill ${sevTone}`} title={sevChanged ? `Changed by a human (assessed ${v.severity.severity}): ${live?.severityReason ?? ""}` : undefined}>
              {severity}
              {sevChanged && <span className="font-normal opacity-75">· set by a human</span>}
            </span>
            <span className={`pill ${statusPill.tone}`}>{statusPill.text}</span>
            <span className="text-[12.5px] text-ink-3">
              Detected {hhmmss(v.run.evaluationMs)} +06:00 · replay of “{v.run.title}”
            </span>
            {live && (
              <div className="ml-auto">
                <IncidentHeaderMenu live={live} />
              </div>
            )}
          </div>
          <h1 className="display rise mt-3 max-w-[900px] text-[34px] text-ink [animation-delay:60ms]">
            {att.kind === "attributed" && cause ? (
              <>
                {caller} {live?.status === "RESOLVED" ? "was" : "is"} failing because {cause.objectKind}/{cause.objectName} changed.{" "}
                <span className="muted">
                  {cause.field.split(".").pop()} went from {cause.previousValue} to {cause.currentValue}
                  {ce ? ` in ${ce.commitSha}` : ""}.
                </span>
              </>
            ) : att.kind === "external" ? (
              <>
                {att.externalUpstream} is returning genuine errors.{" "}
                <span className="muted">No configuration change explains it, so nothing gets reverted.</span>
              </>
            ) : att.kind === "declined" ? (
              <>
                We can&apos;t name a cause yet. <span className="muted">Here is exactly what evidence is missing.</span>
              </>
            ) : (
              <>
                Nothing is failing for users. <span className="muted">No incident to run.</span>
              </>
            )}
          </h1>

          {/* lifecycle (all complete once the API has resolved the incident) */}
          <ol className="rise mt-7 grid grid-cols-7 gap-1.5 [animation-delay:120ms]" aria-label="Incident lifecycle">
            {STAGES.map((s, i) => (
              <li key={s} className="min-w-0">
                <div className={`h-1 rounded-full ${i < step ? "bg-accent" : i === step ? "bg-warn" : "bg-line-strong/70"}`} />
                <div className={`mt-2 flex items-center gap-1.5 text-[12px] ${i === step ? "font-semibold text-ink" : i < step ? "text-ink-2" : "text-ink-4"}`}>
                  {i < step ? <CircleCheck size={13} className="text-accent" /> : i === step ? <span className="dot dot-live text-warn" /> : null}
                  <span className="truncate">{s}</span>
                </div>
              </li>
            ))}
          </ol>

          {/* key numbers */}
          <div className="rise mt-7 grid grid-cols-5 divide-x divide-line rounded-2xl bg-surface shadow-card [animation-delay:180ms]">
            <Key k="Users affected" v={int(v.blast.userVisible.bad)} sub={`of ${int(v.blast.userVisible.total)} payments`} />
            <Key k="User-visible errors" v={pctSmart(v.blast.userVisible.errorRate)} sub={`internal ${pctSmart(v.blast.internal.errorRate)}`} tone={e.decision === "page" ? "crit" : undefined} />
            <Key k="Burn rate" v={burn(e.singleWindow.burn)} sub={e.firing ? `tier ${e.firing.tier} paging` : "no tier firing"} />
            <Key k="Budget used" v={pct(e.budget.consumedFraction, 2)} sub={`of ${e.policy.windowDays}-day budget`} />
            <Key k="Severity basis" v={v.severity.severity} sub={v.severity.threshold !== null ? `page threshold ${v.severity.threshold}×` : "no page threshold crossed"} small />
          </div>
        </div>
      </section>

      <div className="mx-auto grid max-w-[1120px] grid-cols-12 gap-6 px-8 pt-7">
        {/* ================================================ story */}
        <div className="col-span-7 flex min-w-0 flex-col gap-6">
          {/* cause */}
          {cause && (
            <section className="card overflow-hidden">
              <div className="card-hd">
                <div className="min-w-0 flex-1">
                  <div className="eyebrow">
                    Cause ·{" "}
                    {live?.status === "RESOLVED"
                      ? "attributed, fix verified"
                      : live?.status === "NEEDS_REVIEW"
                        ? "sent back for human review"
                        : live?.confirmedBy
                          ? `confirmed by ${live.confirmedBy.id}`
                          : att.status === "ATTRIBUTED"
                            ? "attributed, awaiting human confirmation"
                            : att.status.toLowerCase().replace(/_/g, " ")}
                  </div>
                  <div className="card-title mt-1">The change that did it</div>
                </div>
                <div className="flex flex-none items-center gap-2">
                  {ce && (
                    // A real Git sha is 40 characters: show 12 (the full sha is on hover and in the diff below) so the title keeps its room.
                    <span className="mono flex items-center gap-1.5 rounded-lg bg-surface-3 px-2 py-1 text-[12px] font-semibold text-ink-2" title={ce.commitSha}>
                      <GitMerge size={13} /> {ce.commitSha.slice(0, 12)}
                    </span>
                  )}
                  {live && <CauseMenu live={live} />}
                </div>
              </div>
              {ce && (
                <div className="mt-3 flex items-center gap-3 px-5">
                  <Avatar email={cause.principals?.author} />
                  <div className="min-w-0 text-[13px]">
                    <div className="truncate font-semibold text-ink">“{ce.message}”</div>
                    <div className="truncate text-[12px] text-ink-3">
                      by <b className="font-semibold text-ink-2">{who(cause.principals?.author)}</b>
                      <KindTag k={cause.principals?.authorKind} />
                      {cause.principals?.mergedBy && (
                        <>
                          {" "}
                          · merged by <b className="font-semibold text-ink-2">{who(cause.principals.mergedBy)}</b>
                          <KindTag k={cause.principals.mergedByKind} />
                        </>
                      )}
                    </div>
                  </div>
                </div>
              )}
              {/* the diff is the last block when there is no commit timeline and no intent note: keep the card padding */}
              <div className={`mx-5 mt-4 overflow-hidden rounded-xl ring-1 ring-line ${!ce && att.intent.hints.length === 0 ? "mb-5" : ""}`}>
                <div className="flex items-center gap-2 border-b border-line bg-surface-2 px-3.5 py-2 text-[12px]">
                  <GitPullRequestArrow size={13} className="text-ink-3" />
                  <span className="mono text-ink-2">
                    {ce ? `${ce.repository} / ${ce.path}` : `${cause.objectKind}/${cause.objectName}`}
                  </span>
                  <span className="ml-auto text-ink-4">
                    {1 + att.relatedChanges.length} field{att.relatedChanges.length ? "s" : ""} changed
                  </span>
                </div>
                <YamlDiff changes={[cause, ...att.relatedChanges]} />
              </div>
              {ce && (
                <ChangeTimeline
                  points={[
                    { t: ce.committedAtMs, label: "Committed" },
                    ...(ce.mergedAtMs ? [{ t: ce.mergedAtMs, label: "Merged" }] : []),
                    ...(ce.syncedAtMs ? [{ t: ce.syncedAtMs, label: "Synced to mesh", tone: "warn" as const }] : []),
                    ...(att.onsetMs ? [{ t: att.onsetMs, label: "Failures begin", tone: "crit" as const }] : []),
                    { t: v.run.evaluationMs, label: "Detected", tone: "accent" as const },
                  ]}
                />
              )}
              {att.intent.hints.length > 0 && (
                <div className="mx-5 mb-5 mt-1 flex gap-3 rounded-xl bg-warn-soft px-4 py-3 ring-1 ring-warn/25">
                  <AlertTriangle size={16} className="mt-0.5 flex-none text-warn" />
                  <div>
                    <div className="text-[12.5px] font-semibold text-warn-ink">Intent reading: {att.intent.reading.replace("_", " ")}</div>
                    <div className="mt-0.5 text-[12.5px] leading-relaxed text-ink-2">{att.intent.hints.join(" ")}</div>
                  </div>
                </div>
              )}
            </section>
          )}

          {/* the bounded AI agent: a second opinion a human may adopt */}
          {live && <AgentCard live={live} reasoning={reasoning} platformLabel="attribution engine" />}

          {/* mechanism */}
          {mech && (
            <section className="card">
              <div className="card-hd">
                <div>
                  <div className="eyebrow">Mechanism</div>
                  <div className="card-title mt-1">{mech.label}</div>
                </div>
                <div className="flex gap-1">
                  {mech.flags.map((f) => (
                    <span key={f} className="mono rounded-md bg-warn-soft px-1.5 py-0.5 text-[11.5px] font-bold text-warn-ink">
                      {f}
                    </span>
                  ))}
                  {mech.statusCodes.map((c) => (
                    <span key={c} className="mono rounded-md bg-crit-soft px-1.5 py-0.5 text-[11.5px] font-bold text-crit-ink">
                      {c}
                    </span>
                  ))}
                </div>
              </div>
              <p className="px-5 pt-2 text-[13px] leading-relaxed text-ink-2">{mech.signal}</p>
              <ModeBar modes={att.modes} />
              <div className="grid grid-cols-3 gap-3 px-5 pb-5 pt-4">
                <Mini k="Who reports it" v={mech.caller ?? "—"} sub="the caller's sidecar" />
                <Mini k="Constrained upstream" v={mech.upstream ?? "—"} sub={mech.segment === "all" ? "all traffic" : `${mech.segment} only`} />
                <Mini
                  k="Would a restart help?"
                  v={mech.restartHelps ? "Possibly" : "No"}
                  sub={
                    mech.configuredLimit
                      ? "a limit we configured, not a crash"
                      : mech.segment === "pod" && mech.pod
                        ? "it is already restarting in a loop; the crash cause stays"
                        : mech.mode === "upstream_error"
                          ? "the upstream is genuinely failing"
                          : "the cause is not inside this service"
                  }
                  tone={mech.restartHelps ? undefined : "crit"}
                />
              </div>
            </section>
          )}

          {/* evidence */}
          <section className="card overflow-hidden">
            <div className="card-hd pb-1">
              <div>
                <div className="eyebrow">Evidence</div>
                <div className="card-title mt-1">Every claim points at a record you can open</div>
              </div>
              <span className="text-[12px] text-ink-3">
                {att.evidence.metrics.length} metrics · {att.evidence.logs.length} logs · {att.evidence.spans.length} spans
              </span>
            </div>
            <EvidenceTabs trace={v.trace} logs={v.evidenceLogs} metrics={v.evidenceMetrics} why={why} />
          </section>

          {/* ruled out + unknowns */}
          {(att.ruledOut.length > 0 || att.unknowns.length > 0 || att.missingEvidence.length > 0) && (
            <section className="card">
              <div className="card-hd">
                <div>
                  <div className="eyebrow">Ruled out</div>
                  <div className="card-title mt-1">What else it could have been, and why it isn&apos;t</div>
                </div>
              </div>
              <ul className="px-5 pb-4 pt-2">
                {att.ruledOut.map((r, i) => (
                  <li key={`${i}:${r.alternative}`}className="flex gap-3 border-t border-line-2 py-3 first:border-0">
                    <XCircle size={16} className="mt-0.5 flex-none text-ink-4" />
                    <div>
                      <div className="text-[13px] font-semibold text-ink-2 line-through decoration-ink-4/60">{r.alternative}</div>
                      <div className="mt-0.5 text-[12.5px] leading-relaxed text-ink-3">{r.reason}</div>
                    </div>
                  </li>
                ))}
                {[...att.missingEvidence, ...att.unknowns].map((u) => (
                  <li key={u} className="flex gap-3 border-t border-line-2 py-3 first:border-0">
                    <CircleSlash size={16} className="mt-0.5 flex-none text-warn" />
                    <div className="text-[12.5px] leading-relaxed text-ink-2">{u}</div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* blast radius */}
          <section className="card">
            <div className="card-hd">
              <div>
                <div className="eyebrow">Blast radius</div>
                <div className="card-title mt-1">Who felt it, and what was only internal noise</div>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-6 px-5 pb-5 pt-3">
              <div>
                <div className="label">Routes, by user-visible failures</div>
                <div className="mt-2 flex flex-col gap-2.5">
                  {v.routes.slice(0, 6).map((r) => {
                    const rate = r.total ? r.bad / r.total : 0;
                    const max = Math.max(...v.routes.map((x) => (x.total ? x.bad / x.total : 0)), 0.0001);
                    return (
                      <div key={r.route}>
                        <div className="flex items-center justify-between text-[12.5px]">
                          <span className="mono truncate text-ink-2">{r.route}</span>
                          <span className="num font-semibold text-ink">{pctSmart(rate)}</span>
                        </div>
                        <div className="mt-1 h-1.5 rounded-full bg-surface-3">
                          <div className={`h-full rounded-full ${rate > e.allowedErrorRate ? "bg-crit" : "bg-accent"}`} style={{ width: `${(rate / max) * 100}%` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="mt-4 grid grid-cols-2 gap-2">
                  <Mini k="Attempts per failed request" v={v.blast.amplification.attemptsPerFailedRequest?.toFixed(2) ?? "1.00"} />
                  <Mini k="Load amplification" v={`×${v.blast.amplification.loadAmplification.toFixed(3)}`} />
                </div>
              </div>
              <div>
                <div className="label">Services</div>
                <div className="mt-2 flex flex-col gap-2">
                  {v.blast.affectedServices.map((a) => (
                    <div key={a.service} className="rounded-xl px-3 py-2.5 ring-1 ring-line">
                      <div className="flex items-center justify-between">
                        <span className="text-[13px] font-semibold text-ink">{a.service}</span>
                        <span className={`pill ${a.role === "cause" ? "pill-crit" : a.role === "constrained" ? "pill-warn" : a.role === "symptom" ? "pill-info" : "pill-mute"}`}>
                          {a.role}
                        </span>
                      </div>
                      <div className="mt-1 text-[12px] leading-snug text-ink-3">{a.reason}</div>
                    </div>
                  ))}
                  {v.blast.excludedServices.map((x) => (
                    <div key={x.service} className="rounded-xl border border-dashed border-line-strong px-3 py-2.5">
                      <div className="flex items-center justify-between">
                        <span className="text-[13px] font-medium text-ink-3">{x.service}</span>
                        <span className="pill pill-mute">not affected</span>
                      </div>
                      <div className="mt-1 text-[12px] leading-snug text-ink-4">{x.reason}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
            <div className="border-t border-line px-5 py-3 text-[12.5px] text-ink-2">
              <b className="font-semibold text-ink">{v.severity.severity}</b> — {v.severity.reason}
            </div>
          </section>
        </div>

        {/* ================================================ decision rail */}
        <aside className="col-span-5 min-w-0">
          <div className="sticky top-[72px] flex flex-col gap-4">
            <section className="card overflow-hidden">
              <div className="border-b border-line bg-surface-2 px-5 py-3.5">
                <div className="eyebrow">Recommended plan</div>
                <div className="mt-1 text-[14px] font-semibold tracking-[-0.01em] text-ink">Least invasive first. Never restart the victim.</div>
              </div>
              {live?.status === "ESCALATED" && (
                <div className="flex gap-2.5 border-b border-line bg-warn-soft px-5 py-3 text-[12.5px] leading-snug text-warn-ink" role="status">
                  <AlertTriangle size={15} className="mt-[1px] flex-none" />
                  <span>
                    <b className="font-semibold">Escalated:</b> a human owns this incident; the agent is read-only.
                  </span>
                </div>
              )}
              {v.plan && v.plan.actions.length ? (
                <PlanPanel
                  actions={v.plan.actions}
                  gates={v.gates}
                  autonomy={settings.autonomy}
                  killSwitch={settings.killSwitch}
                  effectiveAutonomy={settings.effective}
                  settingsKnown={settings.known}
                  scenario={v.run.scenarioId}
                  incidentId={incidentId}
                  liveStatus={live?.status ?? null}
                  livePlan={live?.plan ?? null}
                />
              ) : (
                <div className="px-5 py-6 text-[13px] leading-relaxed text-ink-3">
                  No plan yet: the cause is not established. A human reviews the evidence gaps first.
                </div>
              )}
            </section>
            {orders.length > 0 && <LiveOrders orders={orders} />}
            {incidentId && <GitOpsRemediationCard incidentId={incidentId} />}
            {v.plan?.notes.length ? (
              <div className="rounded-xl bg-surface-2 px-4 py-3 text-[12px] leading-relaxed text-ink-3 ring-1 ring-line">
                {v.plan.notes.map((n) => (
                  <p key={n} className="[&+p]:mt-1.5">
                    {n}
                  </p>
                ))}
              </div>
            ) : null}
            <Link href={`/?s=${v.run.scenarioId}`} className="link flex items-center gap-1.5 px-1 text-[12.5px]">
              <RefreshCw size={13} /> Back to edge health
            </Link>
          </div>
        </aside>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- */

/** One compact line per remediation order of a live feed: applied to the real system, waiting, or failed. */
function LiveOrders({ orders }: { orders: LiveRemediation[] }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-xl bg-surface-2 px-4 py-3 text-[12.5px] leading-snug ring-1 ring-line" role="status">
      {orders.map((o) => (
        <div key={o.id} className="flex items-start gap-2">
          {o.status === "applied" ? (
            <CircleCheck size={14} className="mt-[1px] flex-none text-accent" />
          ) : o.status === "failed" ? (
            <XCircle size={14} className="mt-[1px] flex-none text-crit" />
          ) : (
            <span className="dot dot-live mt-[5px] flex-none text-warn" />
          )}
          <span className="min-w-0 text-ink-2">
            {o.status === "applied" ? (
              <>
                Applied to the real system by {o.feed === "LIVE" ? "demo-mesh" : o.feed} at <span className="num">{o.finishedAt ? hhmmss(Date.parse(o.finishedAt)) : "?"}</span>
                {o.revertRevisionId && (
                  <span className="text-ink-3">
                    {" "}
                    (revert <span className="mono">{o.revertRevisionId}</span>)
                  </span>
                )}
              </>
            ) : o.status === "failed" ? (
              <>
                <span className="font-semibold text-crit-ink">{o.feed === "LIVE" ? "demo-mesh" : o.feed} could not apply <span className="mono">{o.id}</span>:</span> <span className="text-ink-3">{o.detail}</span>
              </>
            ) : (
              <>
                Waiting for {o.feed === "LIVE" ? "demo-mesh" : o.feed} to apply <span className="mono">{o.id}</span>{" "}
                <span className="text-ink-3">
                  ({o.objectKind}/{o.objectName} {o.field} → {o.toValue})
                </span>
              </>
            )}
          </span>
        </div>
      ))}
    </div>
  );
}

function Key({ k, v, sub, tone, small }: { k: string; v: string; sub?: string; tone?: "crit"; small?: boolean }) {
  return (
    <div className="min-w-0 px-4 py-3.5">
      <div className="label">{k}</div>
      <div className={`num mt-1 font-semibold tracking-[-0.02em] ${small ? "text-[16px]" : "text-[21px]"} ${tone === "crit" ? "text-crit" : "text-ink"}`}>{v}</div>
      {sub && <div className="mt-0.5 truncate text-[11.5px] text-ink-3">{sub}</div>}
    </div>
  );
}

function Mini({ k, v, sub, tone }: { k: string; v: string; sub?: string; tone?: "crit" }) {
  return (
    <div className="rounded-xl bg-surface-2 px-3 py-2.5 ring-1 ring-line-2">
      <div className="text-[11px] font-medium text-ink-3">{k}</div>
      <div className={`mt-0.5 truncate text-[13.5px] font-semibold ${tone === "crit" ? "text-crit-ink" : "text-ink"}`}>{v}</div>
      {sub && <div className="mt-0.5 text-[11.5px] leading-snug text-ink-3">{sub}</div>}
    </div>
  );
}

function Avatar({ email }: { email?: string }) {
  return (
    <span className="grid h-9 w-9 flex-none place-items-center rounded-full bg-[conic-gradient(from_140deg,#13955f,#a8e6b9,#f3d27a,#13955f)] p-[2px]">
      <span className="grid h-full w-full place-items-center rounded-full bg-surface text-[11.5px] font-bold text-ink">{email ? initials(email) : <User size={14} />}</span>
    </span>
  );
}

function KindTag({ k }: { k?: string }) {
  if (!k) return null;
  const tone = k === "human" ? "bg-info-soft text-info-ink" : k === "bot" ? "bg-violet/10 text-violet" : "bg-surface-3 text-ink-3";
  return <span className={`ml-1.5 rounded px-1 py-[1px] text-[10.5px] font-semibold ${tone}`}>{k.replace("_", " ")}</span>;
}

function YamlDiff({ changes }: { changes: { field: string; previousValue: string; currentValue: string }[] }) {
  type L = { kind: "ctx" | "del" | "add"; indent: number; text: string };
  const lines: L[] = [];
  const opened: string[] = [];
  for (const c of changes) {
    const segs = c.field.split(".");
    const leaf = segs.pop()!;
    let common = 0;
    while (common < segs.length && opened[common] === segs[common]) common++;
    opened.length = common;
    for (let i = common; i < segs.length; i++) {
      lines.push({ kind: "ctx", indent: i, text: `${segs[i]}:` });
      opened.push(segs[i]);
    }
    lines.push({ kind: "del", indent: segs.length, text: `${leaf}: ${c.previousValue}` });
    lines.push({ kind: "add", indent: segs.length, text: `${leaf}: ${c.currentValue}` });
  }
  let n = 10;
  return (
    <div className="diff py-1.5">
      {lines.map((l, i) => {
        const num = l.kind === "add" ? "" : String(++n);
        const [k, ...rest] = l.text.split(": ");
        return (
          <div key={i} className={`ln ${l.kind === "ctx" ? "" : l.kind}`}>
            <span>{num}</span>
            <span>{l.kind === "del" ? "−" : l.kind === "add" ? "+" : ""}</span>
            <span style={{ paddingLeft: l.indent * 14 }}>
              <span className="tok-k">{k}</span>
              {rest.length > 0 && (
                <>
                  <span className="tok-k">: </span>
                  <span className="tok-v">{rest.join(": ")}</span>
                </>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function ChangeTimeline({ points }: { points: { t: number; label: string; tone?: "warn" | "crit" | "accent" }[] }) {
  const t0 = points[0].t;
  void t0;
  return (
    <div className="px-5 pb-6 pt-8">
      <div className="relative mx-2 h-[54px]">
        <div className="absolute left-0 right-0 top-[7px] h-[2px] rounded-full bg-gradient-to-r from-line-strong via-warn/60 to-crit/70" />
        {points.slice(1).map((p, i) => (
          <span
            key={p.label}
            className="num absolute top-[-14px] -translate-x-1/2 rounded-full bg-surface px-1.5 text-[10.5px] font-semibold text-ink-3 ring-1 ring-line"
            style={{ left: `${((i + 0.5) / Math.max(1, points.length - 1)) * 100}%` }}
          >
            +{minutes((p.t - points[i].t) / 60_000)}
          </span>
        ))}
        {points.map((p, i) => {
          const left = (i / Math.max(1, points.length - 1)) * 100;
          const c = p.tone === "crit" ? "border-crit" : p.tone === "warn" ? "border-warn" : p.tone === "accent" ? "border-accent" : "border-ink-3";
          const align = i === 0 ? "items-start" : i === points.length - 1 ? "items-end" : "items-center";
          const shift = i === 0 ? "translate-x-0" : i === points.length - 1 ? "-translate-x-full" : "-translate-x-1/2";
          return (
            <div key={p.label} className={`absolute top-0 flex flex-col ${align} ${shift}`} style={{ left: `${left}%` }}>
              <span className={`h-4 w-4 rounded-full border-[3px] bg-surface ${c}`} />
              <span className="mt-1.5 whitespace-nowrap text-[12px] font-semibold text-ink">{p.label}</span>
              <span className="num whitespace-nowrap text-[11px] text-ink-3">
                {hhmmss(p.t)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ModeBar({ modes }: { modes: { mode: string; label: string; attempts: number }[] }) {
  const total = modes.reduce((s, m) => s + m.attempts, 0) || 1;
  const colors = ["bg-crit", "bg-warn", "bg-info", "bg-violet", "bg-ink-3"];
  return (
    <div className="px-5 pt-4">
      <div className="flex h-2.5 overflow-hidden rounded-full bg-surface-3">
        {modes.map((m, i) => (
          <div key={m.mode} className={`${colors[i % colors.length]} h-full`} style={{ width: `${(m.attempts / total) * 100}%` }} title={`${m.label}: ${m.attempts}`} />
        ))}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
        {modes.map((m, i) => (
          <span key={m.mode} className="flex items-center gap-1.5 text-[12px] text-ink-2">
            <span className={`h-2 w-2 rounded-sm ${colors[i % colors.length]}`} />
            {m.label}
            <span className="num text-ink-3">{int(m.attempts)}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function IncidentSkeleton() {
  return (
    <div>
      <section className="border-b border-line">
        <div className="mx-auto max-w-[1120px] px-8 pb-7 pt-7">
          <div className="skeleton h-4 w-40" />
          <div className="skeleton mt-6 h-9 w-[820px]" />
          <div className="skeleton mt-3 h-9 w-[540px]" />
          <div className="skeleton mt-8 h-[78px] w-full !rounded-2xl" />
        </div>
      </section>
      <div className="mx-auto grid max-w-[1120px] grid-cols-12 gap-6 px-8 pt-7">
        <div className="col-span-7 flex flex-col gap-6">
          <div className="skeleton h-[360px] !rounded-2xl" />
          <div className="skeleton h-[240px] !rounded-2xl" />
        </div>
        <div className="skeleton col-span-5 h-[520px] !rounded-2xl" />
      </div>
    </div>
  );
}
