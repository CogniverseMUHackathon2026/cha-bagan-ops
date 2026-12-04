"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import {
  Ban,
  Check,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  FileText,
  GitBranch,
  Hand,
  Loader2,
  Network,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Waypoints,
} from "lucide-react";
import type { GateDecision, LogLine, MetricSample, ProposedAction, TraceSpan } from "@ops/core";
import { hhmmss, int } from "@/lib/format";
import { CONSOLE_HUMAN, LEVELS, updateSettings, useSettingsBroadcast, type Level } from "./settings-client";
import { ActorField, apiError, PlanActionCheckpoints, ReasonField, type LiveAction, type LiveIncident } from "./incident-checkpoints";

/* ================================================================ */
/* Evidence tabs                                                     */
/* ================================================================ */

type Tab = "trace" | "logs" | "metrics";

export function EvidenceTabs({
  trace,
  logs,
  metrics,
  why,
}: {
  trace: { traceId: string; spans: TraceSpan[]; orphanIds: string[] } | null;
  logs: LogLine[];
  metrics: MetricSample[];
  why: Record<string, string>;
}) {
  const [tab, setTab] = useState<Tab>(trace ? "trace" : logs.length ? "logs" : "metrics");
  const tabs: { id: Tab; label: string; n: number; icon: typeof Waypoints }[] = [
    { id: "trace", label: "Trace", n: trace?.spans.length ?? 0, icon: Waypoints },
    { id: "logs", label: "Logs", n: logs.length, icon: FileText },
    { id: "metrics", label: "Metrics", n: metrics.length, icon: Network },
  ];
  return (
    <div>
      <div className="flex items-center gap-1 border-b border-line px-5" role="tablist">
        {tabs.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`relative -mb-px flex h-10 items-center gap-2 px-2.5 text-[13px] font-medium transition-colors ${
              tab === t.id ? "text-ink after:absolute after:inset-x-1 after:bottom-0 after:h-[2px] after:rounded-full after:bg-accent" : "text-ink-3 hover:text-ink"
            }`}
          >
            <t.icon size={14} />
            {t.label}
            <span className="num rounded-full bg-surface-3 px-1.5 text-[11px] text-ink-3">{t.n}</span>
          </button>
        ))}
      </div>
      <div className="p-5">
        {tab === "trace" && (trace ? <TraceTree trace={trace} why={why} /> : <Empty text="No trace was kept for this window." />)}
        {tab === "logs" && (logs.length ? <Logs logs={logs} why={why} /> : <Empty text="No log line was cited." />)}
        {tab === "metrics" && (metrics.length ? <Metrics metrics={metrics} why={why} /> : <Empty text="No metric series was cited." />)}
      </div>
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <div className="rounded-lg bg-surface-2 px-4 py-8 text-center text-[13px] text-ink-3">{text}</div>;
}

function TraceTree({ trace, why }: { trace: { traceId: string; spans: TraceSpan[]; orphanIds: string[] }; why: Record<string, string> }) {
  const bySpan = new Map(trace.spans.map((s) => [s.spanId, s]));
  const depth = (s: TraceSpan): number => {
    let d = 0;
    let p = s.parentSpanId ? bySpan.get(s.parentSpanId) : undefined;
    while (p && d < 10) {
      d++;
      p = p.parentSpanId ? bySpan.get(p.parentSpanId) : undefined;
    }
    return d;
  };
  // Depth-first order.
  const kids = (id: string | null | undefined) => trace.spans.filter((s) => (s.parentSpanId ?? null) === (id ?? null));
  const ordered: TraceSpan[] = [];
  const walk = (id: string | null) => {
    for (const k of kids(id)) {
      ordered.push(k);
      walk(k.spanId);
    }
  };
  walk(null);
  for (const s of trace.spans) if (!ordered.includes(s)) ordered.push(s);

  return (
    <div>
      <div className="mb-3 flex items-center gap-2 text-[12px] text-ink-3">
        <span className="label">Trace</span>
        <span className="mono text-ink-2">{trace.traceId.slice(0, 16)}…</span>
      </div>
      <div className="overflow-hidden rounded-xl ring-1 ring-line">
        {ordered.map((s, i) => {
          const d = depth(s);
          const bad = (s.statusCode ?? 0) >= 500 || s.statusCode === 429;
          const orphan = trace.orphanIds.includes(s.id);
          const flags = s.attributes["envoy.response_flags"];
          const peer = s.attributes["peer.service"];
          return (
            <div key={s.id}>
              <SpanRow
                depth={d}
                service={s.service}
                kind={s.spanKind}
                status={s.statusCode}
                bad={bad}
                note={why[s.id]}
                meta={[flags ? `flag ${flags}` : null, peer ? `→ ${peer}` : null, String(s.attributes["http.route"] ?? "")].filter(Boolean) as string[]}
                first={i === 0}
              />
              {orphan && (
                <div
                  className="border-t border-dashed border-crit/40 bg-[repeating-linear-gradient(135deg,transparent_0_7px,var(--crit-soft)_7px_8px)] px-4 py-2.5"
                  style={{ paddingLeft: 16 + (d + 1) * 22 }}
                >
                  <div className="flex items-center gap-2.5">
                    <CircleDashed size={15} className="flex-none text-crit" />
                    <span className="text-[13px] font-semibold text-crit-ink">{String(peer ?? "upstream")} · SERVER span missing</span>
                  </div>
                  <div className="mt-0.5 pl-[25px] text-[12px] leading-snug text-ink-2">The call never reached it: the caller&apos;s sidecar refused it.</div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SpanRow({
  depth,
  service,
  kind,
  status,
  bad,
  note,
  meta,
  first,
}: {
  depth: number;
  service: string;
  kind: string;
  status?: number;
  bad: boolean;
  note?: string;
  meta: string[];
  first: boolean;
}) {
  return (
    <div className={`grid grid-cols-[1fr_auto] items-start gap-3 px-4 py-2.5 ${first ? "" : "border-t border-line-2"}`} style={{ paddingLeft: 16 + depth * 22 }}>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2.5">
          {depth > 0 && <span className="h-3 w-3 flex-none rounded-bl-[5px] border-b border-l border-line-strong" style={{ marginTop: -8 }} />}
          <span className={`h-2 w-2 flex-none rounded-full ${bad ? "bg-crit" : "bg-accent"}`} />
          <span className="truncate text-[13px] font-semibold text-ink">{service}</span>
          <span className="mono rounded bg-surface-3 px-1.5 text-[10.5px] font-semibold text-ink-3">{kind}</span>
          {meta.map((m) => (
            <span key={m} className="mono truncate text-[11.5px] text-ink-3">
              {m}
            </span>
          ))}
        </div>
        {note && <div className="mt-0.5 pl-[18px] text-[11.5px] leading-snug text-accent-ink" style={{ paddingLeft: depth > 0 ? 40 : 18 }}>{note}</div>}
      </div>
      <span className={`num mono text-[12px] font-semibold ${bad ? "text-crit" : "text-ink-3"}`}>{status ?? "—"}</span>
    </div>
  );
}

function highlight(msg: string) {
  const parts = msg.split(/(\b(?:UO|UH|UT|URX|UF|UC|RL)\b|\b5\d\d\b|\b429\b|overflow)/g);
  return parts.map((p, i) =>
    /^(UO|UH|UT|URX|UF|UC|RL|overflow)$/.test(p) ? (
      <mark key={i} className="rounded bg-warn-soft px-0.5 font-semibold text-warn-ink">
        {p}
      </mark>
    ) : /^(5\d\d|429)$/.test(p) ? (
      <span key={i} className="font-semibold text-crit-ink">
        {p}
      </span>
    ) : (
      p
    ),
  );
}

function Logs({ logs, why }: { logs: LogLine[]; why: Record<string, string> }) {
  return (
    <div className="flex flex-col gap-2">
      {logs.map((l) => (
        <div key={l.id} className="overflow-hidden rounded-xl ring-1 ring-line">
          <div className="flex items-center gap-2 bg-surface-2 px-3.5 py-2 text-[12px]">
            <span className={`pill !h-5 ${l.level === "error" ? "pill-crit" : l.level.startsWith("warn") ? "pill-warn" : "pill-mute"}`}>{l.level}</span>
            <span className="font-semibold text-ink">{l.service}</span>
            <span className="num text-ink-3">{hhmmss(l.tsMs)}</span>
            <span className="mono ml-auto text-ink-4">{l.id}</span>
          </div>
          <div className="mono break-all px-3.5 py-2.5 text-[12px] leading-relaxed text-ink-2">{highlight(l.message)}</div>
          {why[l.id] && <div className="border-t border-line-2 px-3.5 py-2 text-[12px] text-accent-ink">Why it matters: {why[l.id]}</div>}
        </div>
      ))}
    </div>
  );
}

function Metrics({ metrics, why }: { metrics: MetricSample[]; why: Record<string, string> }) {
  return (
    <div className="overflow-hidden rounded-xl ring-1 ring-line">
      {metrics.map((m, i) => (
        <div key={m.id} className={`grid grid-cols-[1fr_auto] gap-4 px-4 py-3 ${i ? "border-t border-line-2" : ""}`}>
          <div className="min-w-0">
            <div className="mono text-[12.5px] font-semibold text-ink">{m.name}</div>
            <div className="mt-1 flex flex-wrap gap-1">
              {Object.entries(m.labels).map(([k, val]) => (
                <span key={k} className="mono rounded-md bg-surface-3 px-1.5 py-0.5 text-[10.5px] text-ink-2">
                  {k}=<b className="font-semibold text-ink">{val}</b>
                </span>
              ))}
            </div>
            {why[m.id] && <div className="mt-1.5 text-[12px] text-accent-ink">{why[m.id]}</div>}
          </div>
          <div className="text-right">
            <div className="num text-[16px] font-semibold text-ink">{int(m.value)}</div>
            <div className="num text-[11px] text-ink-4">
              {hhmmss(m.windowStartMs).slice(0, 5)}–{hhmmss(m.windowEndMs).slice(0, 5)}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

/* ================================================================ */
/* Plan + safety chain                                               */
/* ================================================================ */

const GUARD_ICON: Record<string, typeof Clock> = {
  human_recency: Hand,
  emergency: ShieldAlert,
  self_heal: RotateCcw,
  sync_window: Clock,
  idempotency: Check,
  blast_radius: Network,
  autonomy: ShieldCheck,
  approval: GitBranch,
};

/** Confirmation copy for a change of the platform-wide autonomy level. */
const LEVEL_CHANGE: Record<Level, string> = {
  L0: "The agent only observes and explains; every action is refused.",
  L1: "The agent suggests; a human confirms each action.",
  L2: "A named human approves each exact action and its arguments.",
  L3: "Allowlisted, idempotent, reversible actions run without approval. Git changes and anything off the allowlist still need a human.",
};

/**
 * The real autonomy setting (PUT /api/settings), not a preview: the server gates every action at this level,
 * so the plan below is re-gated by the server after a change. One inline confirmation; audited as the console's human.
 */
function AutonomyControl({
  autonomy,
  killSwitch,
  effective,
  known,
}: {
  autonomy: Level;
  killSwitch: boolean;
  effective: Level;
  known: boolean;
}) {
  const router = useRouter();
  const [pending, setPending] = useState<Level | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [refreshing, startRefresh] = useTransition();

  const apply = async () => {
    if (!pending) return;
    setBusy(true);
    setErr(null);
    const r = await updateSettings({ autonomy: pending }, "changed from the incident console");
    setBusy(false);
    if (!r.ok) return setErr(r.message);
    setPending(null);
    startRefresh(() => router.refresh());
  };

  return (
    <div className="px-5 pt-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="label">Agent autonomy</div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11.5px] text-ink-3">
            {refreshing ? (
              <>
                <Loader2 size={11} className="animate-spin" /> re-gating the plan…
              </>
            ) : killSwitch ? (
              <span className="font-semibold text-crit-ink">kill switch on · effective L0</span>
            ) : known ? (
              "server setting · every incident"
            ) : (
              "settings unavailable · showing L2"
            )}
          </div>
        </div>
        <div className="seg" role="radiogroup" aria-label="Autonomy level (changes the server setting for every incident)">
          {LEVELS.map((l) => (
            <button
              key={l}
              type="button"
              role="radio"
              aria-checked={l === autonomy}
              data-on={l === autonomy}
              disabled={busy || refreshing || !known}
              onClick={() => {
                setErr(null);
                setPending(l === autonomy ? null : l);
              }}
              className={`${l === pending ? "ring-1 ring-warn" : ""} ${killSwitch && l === autonomy ? "line-through decoration-crit/70" : ""} disabled:cursor-default`}
            >
              {l}
            </button>
          ))}
        </div>
      </div>
      {killSwitch && (
        <div className="mt-2.5 flex gap-2 rounded-lg bg-crit-soft px-3 py-2 text-[12px] leading-snug text-crit-ink ring-1 ring-crit/25" role="status">
          <Ban size={14} className="mt-[1px] flex-none" />
          <span>
            Kill switch is on: the agent runs at L0 and every action below is refused. Set to {autonomy}; release the switch in the sidebar to return to it.
          </span>
        </div>
      )}
      {pending && (
        <div className="rise mt-2.5 rounded-lg bg-surface-2 p-3 ring-1 ring-line" role="group" aria-label={`Confirm autonomy ${pending}`}>
          <div className="text-[12.5px] font-semibold text-ink">
            Set autonomy {autonomy} → {pending} for every incident?
          </div>
          <div className="mt-1 text-[12px] leading-snug text-ink-2">
            {LEVEL_CHANGE[pending]} <span className="text-ink-4">Audited as {CONSOLE_HUMAN}.</span>
          </div>
          <div className="mt-2.5 flex gap-2">
            <button className="btn btn-primary !h-7 !px-2.5 !text-[12px]" onClick={apply} disabled={busy} autoFocus>
              {busy && <Loader2 size={12} className="animate-spin" />} Set {pending}
            </button>
            <button className="btn btn-ghost !h-7 !px-2.5 !text-[12px]" onClick={() => setPending(null)} disabled={busy}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {err && (
        <div className="mt-2 text-[12px] leading-snug text-crit-ink [overflow-wrap:anywhere]" role="alert">
          {err}
        </div>
      )}
      {effective !== autonomy && !killSwitch && <div className="mt-1 text-[11.5px] text-ink-3">Effective level {effective}.</div>}
    </div>
  );
}

/** A latest lifecycle detail for an incident that is mid-flight: what last happened to its action. */
function useInFlightDetail(incidentId: string | null, enabled: boolean) {
  const [detail, setDetail] = useState<{ since: string | null; last: string | null; executions: { actionId: string; state: string }[] } | null>(null);
  useEffect(() => {
    if (!incidentId || !enabled) return;
    let live = true;
    fetch(`/api/incidents/${incidentId}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!live || !d) return;
        const notes = ((d.notifications ?? []) as { body?: string; subject?: string; created_at?: string }[])
          .filter((n) => n.created_at)
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        setDetail({
          since: d.incident?.updatedAt ?? null,
          last: notes[0] ? `${notes[0].subject ?? ""}${notes[0].body ? ` — ${notes[0].body}` : ""}` : null,
          executions: ((d.remediation?.executions ?? []) as { actionId: string; state: string }[]).map((x) => ({ actionId: x.actionId, state: x.state })),
        });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [incidentId, enabled]);
  return detail;
}

function InFlightCard({ status, incidentId }: { status: "EXECUTING" | "VERIFYING"; incidentId: string | null }) {
  const d = useInFlightDetail(incidentId, true);
  const executing = status === "EXECUTING";
  return (
    <div className="mt-2 rounded-xl bg-info-soft px-3.5 py-3 text-info-ink ring-1 ring-info/30" role="status">
      <div className="flex items-center gap-2 text-[13px] font-semibold">
        <span className="dot dot-live" />
        {executing ? "Executing: an approved action started and has not finished" : "Verifying: the fix was applied; recovery is not confirmed yet"}
      </div>
      <div className="mt-1 text-[12px] leading-snug opacity-90 [overflow-wrap:anywhere]">
        {executing
          ? "Approving again would not help: the approval is already on record. If it is stuck, hand it to a human; nothing else runs meanwhile."
          : "Check recovery now (cause removed and symptom resolved), or hand the incident to a human."}
      </div>
      {d && (
        <div className="mono mt-2 text-[11px] leading-snug text-ink-3 [overflow-wrap:anywhere]">
          {d.executions.length > 0 && <div>executions: {d.executions.map((x) => `${x.actionId} ${x.state}`).join(" · ")}</div>}
          {d.last && <div className="mt-0.5">last: {d.last.length > 220 ? `${d.last.slice(0, 220)}…` : d.last}</div>}
          {d.since && <div className="mt-0.5">status since {d.since.replace("T", " ").slice(0, 19)} UTC</div>}
        </div>
      )}
    </div>
  );
}

export function PlanPanel({
  actions,
  gates,
  autonomy,
  killSwitch = false,
  effectiveAutonomy,
  settingsKnown = true,
  scenario,
  incidentId = null,
  liveStatus = null,
  livePlan = null,
}: {
  actions: ProposedAction[];
  gates: { actionId: string; decision: GateDecision }[];
  /** The server's configured autonomy level (GET /api/settings); the gates were evaluated at it. */
  autonomy: Level;
  killSwitch?: boolean;
  effectiveAutonomy?: Level;
  /** False when the settings store could not be read (the gates then show the L2 default). */
  settingsKnown?: boolean;
  scenario: string;
  /** The incident the API opened for this replay; the buttons act on it. */
  incidentId?: string | null;
  /** Lifecycle status from the incident API: a resolved or escalated incident no longer invites running an action. */
  liveStatus?: string | null;
  /** The incident API's current plan (its own action ids, and arguments a human may have edited). */
  livePlan?: LiveIncident["plan"];
}) {
  const router = useRouter();
  const [sel, setSel] = useState(actions[0]?.id ?? null);
  const [confirm, setConfirm] = useState<null | FlowMode>(null);
  const [showArgs, setShowArgs] = useState(false);
  const resolved = liveStatus === "RESOLVED" || liveStatus === "CLOSED";
  const escalated = liveStatus === "ESCALATED";
  const inFlight = liveStatus === "EXECUTING" || liveStatus === "VERIFYING" ? liveStatus : null;
  const action = actions.find((a) => a.id === sel) ?? null;
  const gate = gates.find((g) => g.actionId === sel)?.decision ?? null;
  // The API's action for each shown action (ids differ; a human edit lives only in the API plan).
  const liveOf = (a: ProposedAction): LiveAction | null => (livePlan ? (matchAction(livePlan.actions, a, actions) ?? null) : null);
  const liveAction = action ? liveOf(action) : null;
  const editedArgs = (a: ProposedAction, la: LiveAction | null) =>
    la ? Object.keys(la.args).filter((k) => String(la.args[k]) !== String((a.args as Record<string, unknown>)[k])) : [];
  const shownArgs: Record<string, unknown> = liveAction?.args ?? action?.args ?? {};
  const edited = action ? editedArgs(action, liveAction) : [];
  // Another tab (or the sidebar's kill switch in another tab) changed the setting: re-gate from the server.
  const refresh = useCallback(() => router.refresh(), [router]);
  useSettingsBroadcast(refresh);

  return (
    <div>
      {/* autonomy: the server's setting, not a preview */}
      <AutonomyControl autonomy={autonomy} killSwitch={killSwitch} effective={effectiveAutonomy ?? (killSwitch ? "L0" : autonomy)} known={settingsKnown} />

      {/* actions */}
      <div className="mt-3 flex flex-col gap-1.5 px-3">
        {actions.map((a, i) => {
          const g = gates.find((x) => x.actionId === a.id)?.decision;
          const on = a.id === sel;
          return (
            <button
              key={a.id}
              onClick={() => setSel(a.id)}
              data-on={on}
              className="group flex items-start gap-3 rounded-xl px-2.5 py-2.5 text-left transition-colors hover:bg-surface-2 data-[on=true]:bg-accent-soft-2 data-[on=true]:ring-1 data-[on=true]:ring-accent/40"
            >
              <span
                className={`mt-0.5 grid h-6 w-6 flex-none place-items-center rounded-full text-[11px] font-bold ${
                  on ? "bg-accent text-white" : "bg-surface-3 text-ink-3"
                }`}
              >
                {i + 1}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-semibold leading-snug text-ink">{a.title}</span>
                <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11.5px] text-ink-3">
                  {[a.level.replace(/_/g, " "), a.reversible ? "reversible" : "not reversible", a.channel.replace(/_/g, " ")].map((m, k) => (
                    <span key={m} className="whitespace-nowrap">
                      {k > 0 && <span className="mr-1.5 text-ink-4">·</span>}
                      {m}
                    </span>
                  ))}
                </span>
                {(() => {
                  const la = liveOf(a);
                  const ed = editedArgs(a, la);
                  return la && ed.length > 0 ? (
                    <span className="mono mt-1 inline-flex items-center gap-1 rounded-md bg-info-soft px-1.5 py-[1px] text-[10.5px] font-semibold text-info-ink" title="A human edited this action's arguments (a new plan version)">
                      edited · {ed.map((k) => `${k} ${String((a.args as Record<string, unknown>)[k])} → ${String(la.args[k])}`).join(", ")}
                    </span>
                  ) : null;
                })()}
              </span>
              {g && <GateBadge g={g} />}
            </button>
          );
        })}
      </div>

      {action && gate && (
        <div className="mt-3 border-t border-line px-5 pb-5 pt-4">
          <div className="text-[12.5px] leading-relaxed text-ink-2 [overflow-wrap:anywhere]">{action.rationale}</div>
          <div className="mt-3 grid grid-cols-3 gap-2">
            <Fact k="Idempotency" v={action.idempotency.replace("_", "-")} />
            <Fact k="Blast radius" v={action.blastRadius.scope.replace("_", " ")} />
            <Fact k="Undo" v={action.reversible ? "yes" : "no"} />
          </div>

          <div className="mt-5 label">Safety chain · checked in order</div>
          <ol className="relative mt-2">
            {gate.trace.map((t, i) => {
              const Icon = GUARD_ICON[t.guardId] ?? ShieldCheck;
              const last = i === gate.trace.length - 1;
              // The core records guards after a block as "pass" with facts.skipped: they were never consulted.
              const skipped = t.facts?.skipped === true;
              const nextSkipped = gate.trace[i + 1]?.facts?.skipped === true;
              const tone = skipped
                ? "text-ink-4 bg-surface ring-0 border border-dashed border-line-strong"
                : t.outcome === "block"
                  ? "text-crit bg-crit-soft ring-1 ring-crit/30"
                  : t.outcome === "hold"
                    ? "text-warn bg-warn-soft ring-1 ring-warn/30"
                    : "text-accent bg-accent-soft ring-1 ring-accent/25";
              return (
                <li key={t.guardId} className="relative flex gap-3 pb-3">
                  {!last && (
                    <span
                      className={`absolute left-[13px] top-7 h-[calc(100%-22px)] w-0 border-l ${nextSkipped ? "border-dashed border-line-strong" : "border-line-strong"}`}
                    />
                  )}
                  <span className={`relative z-[1] grid h-[27px] w-[27px] flex-none place-items-center rounded-full ${tone}`}>
                    <Icon size={13} strokeWidth={skipped ? 2 : 2.4} />
                  </span>
                  <div className="min-w-0 pt-0.5">
                    <div className="flex items-center gap-2">
                      <span className={`text-[12.5px] font-semibold ${skipped ? "text-ink-3" : "text-ink"}`}>{t.guardName}</span>
                      <span
                        className={`text-[10.5px] font-bold uppercase tracking-wide ${
                          skipped ? "text-ink-4" : t.outcome === "block" ? "text-crit" : t.outcome === "hold" ? "text-warn-ink" : "text-accent-ink"
                        }`}
                      >
                        {skipped ? "skipped" : t.outcome}
                      </span>
                    </div>
                    <div className={`mt-0.5 text-[12px] leading-snug [overflow-wrap:anywhere] ${skipped ? "text-ink-4" : "text-ink-3"}`}>
                      {skipped ? "Not consulted: the chain stopped at the block above." : t.reason}
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>

          {resolved ? (
            <div className="mt-2 rounded-xl bg-accent-soft px-3.5 py-3 text-accent-ink ring-1 ring-accent/30" role="status">
              <div className="text-[13px] font-semibold">Resolved: recovery was verified and the incident closed</div>
              <div className="mt-1 text-[12px] leading-snug opacity-90">
                This plan has run. The gate above shows what it checked; replay the scenario to open a fresh incident and act again.
              </div>
            </div>
          ) : inFlight ? (
            <InFlightCard status={inFlight} incidentId={incidentId} />
          ) : (
            <Verdict gate={gate} />
          )}

          {showArgs && (
            <div id="plan-args" className="mono mt-3 overflow-hidden rounded-xl bg-surface-2 p-3 text-[11.5px] leading-relaxed text-ink-2 ring-1 ring-line [overflow-wrap:anywhere]">
              {Object.entries(shownArgs).map(([k, v]) => (
                <div key={k}>
                  <span className="text-ink-3">{k}:</span> <span className="font-semibold text-ink">{String(v)}</span>
                  {edited.includes(k) && <span className="ml-1.5 font-sans text-[10.5px] font-semibold text-info-ink">edited</span>}
                </div>
              ))}
              {liveAction && <div className="mt-1 font-sans text-[10.5px] text-ink-4">{liveAction.id} in {livePlan?.id}</div>}
            </div>
          )}

          <div className="mt-4 flex gap-2">
            {escalated ? (
              <div className="flex h-8 flex-1 items-center justify-center rounded-lg bg-surface-3 text-[12.5px] font-medium text-ink-3">
                Read-only: a human owns this incident
              </div>
            ) : resolved ? (
              <button className="btn btn-outline flex-1" onClick={() => setConfirm("run")}>
                <RotateCcw size={15} /> Replay as a fresh incident
              </button>
            ) : inFlight === "EXECUTING" ? (
              <button className="btn btn-outline flex-1" onClick={() => setConfirm("escalate")}>
                <ShieldX size={15} /> Escalate to a human
              </button>
            ) : inFlight === "VERIFYING" ? (
              <>
                <button className="btn btn-primary flex-1" onClick={() => setConfirm("verify")}>
                  <CircleCheck size={15} /> Check recovery
                </button>
                <button className="btn btn-outline" onClick={() => setConfirm("escalate")}>
                  <ShieldX size={15} /> Escalate
                </button>
              </>
            ) : gate.outcome === "execute" ? (
              <button className="btn btn-primary flex-1" onClick={() => setConfirm("run")}>
                <ShieldCheck size={15} /> Run within guardrails
              </button>
            ) : gate.outcome === "requires_approval" ? (
              <button className="btn btn-primary flex-1" onClick={() => setConfirm("run")}>
                <Hand size={15} /> Approve as {gate.approverRole}
              </button>
            ) : (
              <button className="btn btn-outline flex-1" onClick={() => setConfirm("escalate")}>
                <ShieldX size={15} /> Escalate to a human
              </button>
            )}
            <button className="btn btn-outline" aria-expanded={showArgs} aria-controls="plan-args" onClick={() => setShowArgs((x) => !x)}>
              {showArgs ? "Hide arguments" : "Arguments"}
            </button>
          </div>
          {!escalated && !resolved && <PlanActionCheckpoints incidentId={incidentId} status={liveStatus} action={liveAction} />}
          {edited.length > 0 && !resolved && (
            <div className="mt-2 text-[11.5px] leading-snug text-ink-3">
              The safety chain above was drawn for the proposed arguments; the server re-runs every guard on the edited ones before anything is approved or run.
            </div>
          )}
        </div>
      )}

      {confirm && action && gate && (
        <ConfirmDialog
          action={action}
          gate={gate}
          mode={confirm}
          onClose={() => setConfirm(null)}
          incidentId={incidentId}
          all={actions}
          scenario={scenario}
          liveStatus={liveStatus}
          args={shownArgs}
        />
      )}
    </div>
  );
}

function Fact({ k, v }: { k: string; v: string }) {
  return (
    <div className="rounded-lg bg-surface-2 px-2.5 py-2 ring-1 ring-line-2">
      <div className="text-[10.5px] font-medium text-ink-4">{k}</div>
      <div className="mt-0.5 text-[12.5px] font-semibold capitalize text-ink">{v}</div>
    </div>
  );
}

export function GateBadge({ g }: { g: GateDecision }) {
  if (g.outcome === "execute") return <span className="pill pill-ok flex-none">{g.mode === "autonomous" ? "can run" : "approved"}</span>;
  if (g.outcome === "requires_approval") return <span className="pill pill-warn flex-none">needs approval</span>;
  return <span className="pill pill-crit flex-none">refused</span>;
}

function Verdict({ gate }: { gate: GateDecision }) {
  const tone =
    gate.outcome === "execute"
      ? "bg-accent-soft text-accent-ink ring-accent/30"
      : gate.outcome === "requires_approval"
        ? "bg-warn-soft text-warn-ink ring-warn/30"
        : "bg-crit-soft text-crit-ink ring-crit/30";
  const title =
    gate.outcome === "execute"
      ? gate.mode === "autonomous"
        ? "Safe to run on the agent's own authority"
        : "Approved: ready to run"
      : gate.outcome === "requires_approval"
        ? `Needs a ${gate.approverRole} to approve this exact action`
        : gate.escalate
          ? "Refused: a human now owns this"
          : "Refused";
  return (
    <div className={`mt-2 rounded-xl px-3.5 py-3 ring-1 ${tone}`}>
      <div className="text-[13px] font-semibold">{title}</div>
      <div className="mt-1 text-[12px] leading-snug opacity-90 [overflow-wrap:anywhere]">{gate.summary}</div>
    </div>
  );
}

/* ---------------------------------------------------------------- */
/* Live run against the incident API: approve → execute → verify → close */
/* ---------------------------------------------------------------- */
const DEMO_HUMAN: Record<string, string> = {
  "platform-engineer": "platform-demo",
  "service-owner": "owner-demo",
  "sre-on-call": "sre-demo",
  "engineering-manager": "manager-demo",
};

type StepState = "idle" | "run" | "ok" | "fail" | "skip";
interface FlowStep {
  key: string;
  label: string;
  state: StepState;
  detail?: string;
}

async function post(path: string, body: Record<string, unknown>) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = await r.json().catch(() => null);
  return { status: r.status, ok: r.ok, json };
}

type ApiAction = ProposedAction & { id: string };
interface ApiGate {
  actionId: string;
  approverRole: string;
  decision: GateDecision;
  exemptFromGate?: boolean;
}

/** Find the API plan's action matching the one shown on the page (ids differ: match by ladder level and channel, then position). */
function matchAction<T extends { level: string; channel: string; title: string }>(api: T[], local: ProposedAction, localAll: ProposedAction[]): T | undefined {
  const same = (a: { level: string; channel: string }) => a.level === local.level && a.channel === local.channel;
  const nth = localAll.filter(same).indexOf(local);
  return api.filter(same)[Math.max(0, nth)] ?? api.find((a) => a.title === local.title);
}

const alreadyResolved = (incidentId: string | null) => ({
  ok: true,
  message: `${incidentId ?? "This incident"} is already resolved: its recovery was verified and closed. Replay the scenario to open a fresh incident.`,
  canClose: false,
  canReplay: true,
});

/** run: approve (when the gate holds) → execute → verify; escalate: hand to a human; verify: re-check recovery (VERIFYING). */
type FlowMode = "run" | "escalate" | "verify";

function useIncidentFlow(
  incidentId: string | null,
  action: ProposedAction,
  all: ProposedAction[],
  mode: FlowMode,
  scenario: string,
  knownStatus: string | null = null,
) {
  const router = useRouter();
  const [steps, setSteps] = useState<FlowStep[]>(() =>
    mode === "escalate"
      ? [{ key: "escalate", label: "Hand the incident to a human", state: "idle" }]
      : mode === "verify"
        ? [{ key: "verify", label: "Verify: cause removed and symptom resolved", state: "idle" }]
        : [
          { key: "approve", label: "Record approval for these exact arguments", state: "idle" },
          { key: "execute", label: "Execute once (idempotency key)", state: "idle" },
          { key: "verify", label: "Verify: cause removed and symptom resolved", state: "idle" },
        ],
  );
  const [busy, setBusy] = useState(false);
  // The page already knows a resolved status: start from it rather than offering to run the plan again.
  const [done, setDone] = useState<null | { ok: boolean; message: string; canClose: boolean; canReplay?: boolean }>(() =>
    knownStatus === "RESOLVED" || knownStatus === "CLOSED" ? alreadyResolved(incidentId) : null,
  );
  const [status, setStatus] = useState<string | null>(knownStatus);

  // Read the incident's lifecycle status as the dialog opens: a resolved incident cannot run actions again.
  useEffect(() => {
    if (!incidentId) return;
    let live = true;
    fetch(`/api/incidents/${incidentId}`)
      .then((r) => r.json())
      .then((d) => {
        if (!live) return;
        const st: string | null = d?.incident?.status ?? null;
        if (st) setStatus(st);
        if (st === "RESOLVED" || st === "CLOSED") setDone(alreadyResolved(incidentId));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [incidentId]);

  const errLine = (r: { status: number; json: unknown }) => {
    const e = apiError({ ...r, ok: false });
    return `${e.head} · ${e.message}${e.detail ? ` — ${e.detail}` : ""}`;
  };
  const replay = async () => {
    setBusy(true);
    const r = await post("/api/incidents", { scenario_id: scenario, actor: "sre-demo" });
    setBusy(false);
    if (!r.ok) return setDone({ ok: false, message: errLine(r), canClose: false });
    setDone({ ok: true, message: `Opened ${r.json?.incident?.id ?? "a new incident"} from a fresh replay. Reloading the page with its evidence…`, canClose: false });
    router.refresh();
  };
  const set = (key: string, state: StepState, detail?: string) => setSteps((s) => s.map((x) => (x.key === key ? { ...x, state, detail } : x)));
  const fail = (key: string, r: { status: number; json: unknown }) => {
    const msg = errLine(r);
    set(key, "fail", msg);
    setDone({ ok: false, message: msg, canClose: false });
  };

  /** The human (directory id, role from the directory) and their reason travel with every call of the flow. */
  const start = async ({ actor, reason }: { actor: string; reason: string }) => {
    if (!incidentId) return;
    setBusy(true);
    setDone(null);
    try {
      const dr = await fetch(`/api/incidents/${incidentId}`, { cache: "no-store" });
      const det = await dr.json().catch(() => null);
      if (!dr.ok) {
        setDone({ ok: false, message: errLine({ status: dr.status, json: det }), canClose: false });
        return;
      }
      const st: string | null = det?.incident?.status ?? null;
      if (st) setStatus(st);

      if (mode === "verify") {
        set("verify", "run");
        const v = await post(`/api/incidents/${incidentId}/verification`, { actor: "auto-agent" });
        if (!v.ok) return fail("verify", v);
        setStatus(v.json?.incident?.status ?? null);
        const vr = v.json?.verification;
        const recovered = !!vr?.recovered;
        set("verify", recovered ? "ok" : "fail", `cause removed: ${vr?.causeRemoved ? "yes" : "no"} · symptom resolved: ${vr?.symptomResolved ? "yes" : "no"}`);
        setDone({
          ok: recovered,
          message: recovered ? "Recovery verified. A human can now close the incident." : vr?.reason ?? "Not recovered yet: the incident goes back to planning.",
          canClose: recovered,
        });
        return;
      }

      const apiActions: ApiAction[] = det?.plan?.actions ?? [];
      // A stuck EXECUTING incident is escalated against the action a human already approved, when it is in this plan.
      const approved = ((det?.decisions?.approvals ?? []) as { actionId: string; decision: string }[])
        .filter((a) => a.decision === "approved" && apiActions.some((x) => x.id === a.actionId))
        .at(-1)?.actionId;
      const target =
        mode === "escalate" && st === "EXECUTING" && approved ? apiActions.find((x) => x.id === approved) : matchAction(apiActions, action, all);
      if (!target) {
        setDone({ ok: false, message: `${incidentId} has no matching action in its current plan (status ${st ?? "unknown"}).`, canClose: false });
        return;
      }
      const g: ApiGate | undefined = ((det.plan?.gates ?? []) as ApiGate[]).find((x) => x.actionId === target.id);

      if (mode === "escalate") {
        set("escalate", "run");
        const r = await post(`/api/incidents/${incidentId}/approvals`, { decision: "escalate", action_id: target.id, actor, reason });
        if (!r.ok) return fail("escalate", r);
        setStatus(r.json?.incident?.status ?? null);
        set("escalate", "ok", `status ${r.json?.incident?.status ?? "ESCALATED"} · owner ${actor}`);
        setDone({ ok: true, message: "A human now owns this incident. The agent stays read-only.", canClose: false });
        return;
      }

      if (g?.decision.outcome === "requires_approval") {
        set("approve", "run");
        // No "role": the server takes it from the directory and the approval guard checks it against the gate.
        const r = await post(`/api/incidents/${incidentId}/approvals`, { decision: "approve", action_id: target.id, actor, reason });
        if (!r.ok) return fail("approve", r);
        setStatus(r.json?.incident?.status ?? null);
        set("approve", "ok", `${actor} (${r.json?.approval?.role ?? g.approverRole}) · digest ${String(r.json?.approval?.argsDigest ?? "").slice(0, 12)}`);
      } else set("approve", "skip", g?.decision.outcome === "execute" ? "not needed at this autonomy level" : undefined);

      set("execute", "run");
      const ex = await post(`/api/incidents/${incidentId}/actions`, {
        plan_id: det.plan.id,
        action_id: target.id,
        actor: "auto-agent",
        idempotency_key: `console-${incidentId}-${target.id}`,
      });
      if (!ex.ok) return fail("execute", ex);
      setStatus(ex.json?.incident?.status ?? null);
      const saga = (ex.json?.saga?.log ?? []) as { step: string; ok: boolean }[];
      set(
        "execute",
        "ok",
        `${ex.json?.replayed ? "replayed original outcome" : ex.json?.outcome?.status ?? "applied"}${saga.length ? " · " + saga.map((s) => s.step.replace(/_/g, " ")).join(" → ") : ""}`,
      );

      set("verify", "run");
      const v = await post(`/api/incidents/${incidentId}/verification`, { actor: "auto-agent" });
      if (!v.ok) return fail("verify", v);
      setStatus(v.json?.incident?.status ?? null);
      const vr = v.json?.verification;
      const recovered = !!vr?.recovered;
      set("verify", recovered ? "ok" : "fail", `cause removed: ${vr?.causeRemoved ? "yes" : "no"} · symptom resolved: ${vr?.symptomResolved ? "yes" : "no"}`);
      setDone({
        ok: recovered,
        message: recovered ? "Recovery verified. A human can now close the incident." : vr?.reason ?? "Not recovered yet: the incident goes back to planning.",
        canClose: recovered,
      });
    } catch (e) {
      setDone({ ok: false, message: `Network error: ${(e as Error).message}`, canClose: false });
    } finally {
      setBusy(false);
      router.refresh();
    }
  };

  /** Closure takes the human's note as `recovery` (the endpoint has no separate reason field). */
  const close = async ({ actor, reason }: { actor: string; reason: string }) => {
    if (!incidentId) return;
    setBusy(true);
    const r = await post(`/api/incidents/${incidentId}/closure`, { actor, recovery: reason });
    setBusy(false);
    if (r.ok) setStatus("RESOLVED");
    setDone(r.ok ? { ok: true, message: `${incidentId} resolved by ${actor}. Budget consumed is recorded in the audit log.`, canClose: false } : { ok: false, message: errLine(r), canClose: true });
    router.refresh();
  };

  return { steps, busy, done, start, close, replay, status };
}

function StepIcon({ s }: { s: StepState }) {
  if (s === "run") return <Loader2 size={14} className="animate-spin text-accent" />;
  if (s === "ok") return <CircleCheck size={15} className="text-accent" />;
  if (s === "fail") return <CircleX size={15} className="text-crit" />;
  if (s === "skip") return <CircleDashed size={15} className="text-ink-4" />;
  return <span className="block h-[13px] w-[13px] rounded-full border border-line-strong" />;
}

/** Default reason per step: the human may edit it, never send it empty. */
const DEFAULT_REASON: Record<FlowMode | "approve", string> = {
  approve: "Approved from the console after reviewing the safety chain",
  run: "Run from the console after reviewing the safety chain",
  escalate: "Escalated from the console: a human takes ownership",
  verify: "Recovery check requested from the console",
};

function ConfirmDialog({
  action,
  gate,
  mode: asked,
  onClose,
  incidentId,
  all,
  scenario,
  liveStatus = null,
  args,
}: {
  action: ProposedAction;
  gate: GateDecision;
  mode: FlowMode;
  onClose: () => void;
  incidentId: string | null;
  all: ProposedAction[];
  scenario: string;
  liveStatus?: string | null;
  /** The arguments that will be approved: the API plan's (a human may have edited them). */
  args?: Record<string, unknown>;
}) {
  // A refused gate can only be escalated, whatever button opened the dialog.
  const mode: FlowMode = asked === "run" && gate.outcome === "refused" ? "escalate" : asked;
  const flow = useIncidentFlow(incidentId, action, all, mode, scenario, liveStatus);
  const approving = mode === "run" && gate.outcome === "requires_approval";
  const eyebrow = mode === "escalate" ? "Escalation" : mode === "verify" ? "Verification" : approving ? "Approval" : "Run action";
  const primary = mode === "escalate" ? "Escalate" : mode === "verify" ? "Check recovery" : approving ? "Approve and run" : "Run";
  // Who signs: the approver role the gate names (approve), the on-call SRE otherwise. Directory ids only.
  const needs = approving ? (gate.approverRole ?? "sre-on-call") : null;
  const [actor, setActor] = useState(DEMO_HUMAN[needs ?? "sre-on-call"] ?? "sre-demo");
  const [reason, setReason] = useState(
    mode === "escalate" && liveStatus === "EXECUTING"
      ? `Escalated from the console: ${action.title} was approved but its execution did not finish`
      : DEFAULT_REASON[approving ? "approve" : mode],
  );
  const [closeReason, setCloseReason] = useState(`${action.title}: applied and verified from the console; cause removed and the user-visible symptom cleared`);
  // A human signs approvals and escalations; verification and an autonomous run are the platform's own steps.
  const humanStep = approving || mode === "escalate";
  const [touched, setTouched] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const { busy } = flow;
  // Modal behaviour: focus lands inside, Esc cancels (not while a request is in flight), Tab stays inside, focus returns on close.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    box.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    return () => before?.focus();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
      if (e.key === "Tab" && box.current) {
        const items = [...box.current.querySelectorAll<HTMLElement>("button:not([disabled]), textarea:not([disabled]), select:not([disabled]), input:not([disabled])")];
        if (!items.length) return;
        const edge = e.shiftKey ? items[0] : items[items.length - 1];
        if (document.activeElement === edge) {
          e.preventDefault();
          (e.shiftKey ? items[items.length - 1] : items[0]).focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
  const started = flow.steps.some((s) => s.state !== "idle") || !!flow.done;
  const shownArgs = args ?? (action.args as Record<string, unknown>);
  const go = () => {
    setTouched(true);
    if (humanStep && !reason.trim()) return;
    void flow.start({ actor, reason: reason.trim() });
  };
  const doClose = () => {
    setTouched(true);
    if (!closeReason.trim()) return;
    void flow.close({ actor, reason: closeReason.trim() });
  };
  return createPortal(
    <div className="fixed inset-0 z-50 grid place-items-center bg-[rgb(6_20_14/0.4)] backdrop-blur-[3px]" onMouseDown={() => !flow.busy && onClose()}>
      <div
        ref={box}
        className="rise max-h-[calc(100vh-48px)] w-[520px] overflow-y-auto rounded-2xl bg-surface shadow-float"
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
      >
        <div className="px-6 pt-6">
          <div className="eyebrow">{eyebrow}</div>
          <h3 id="confirm-title" className="display mt-2 text-[22px] text-ink">
            {action.title}
          </h3>
          <p className="mt-2 text-[13px] leading-relaxed text-ink-2">{action.description}</p>
          <div className="mono mt-4 overflow-hidden rounded-xl bg-surface-2 p-3.5 text-[11.5px] leading-relaxed text-ink-2 ring-1 ring-line">
            {Object.entries(shownArgs).map(([k, v]) => (
              <div key={k}>
                <span className="text-ink-3">{k}:</span> <span className="font-semibold text-ink">{String(v)}</span>
              </div>
            ))}
          </div>
          {!started ? (
            <>
              <p className="mt-3 text-[12px] leading-relaxed text-ink-3">
                {mode === "escalate"
                  ? `A named human takes ownership${liveStatus ? ` of this ${liveStatus.toLowerCase().replace(/_/g, " ")} incident` : ""}; the agent goes read-only and nothing more runs automatically. The hand-over is written to the audit log.`
                  : mode === "verify"
                    ? "Re-reads the live config and the user-visible error rate: was the cause removed, and did the symptom clear? Nothing is changed."
                    : "Your approval covers exactly these arguments. If anything changes, the safety chain asks again. The server re-runs every guard before acting, and every decision is written to the audit log with your name."}
              </p>
              {incidentId && humanStep && (
                <div className="mt-4 flex flex-col gap-3.5">
                  <ReasonField
                    value={reason}
                    onChange={setReason}
                    autoFocus
                    disabled={busy}
                    invalid={touched && !reason.trim()}
                    hint={touched && !reason.trim() ? <span className="text-crit-ink">A reason is required for every human checkpoint.</span> : undefined}
                  />
                  <ActorField value={actor} onChange={setActor} needs={needs} disabled={busy} />
                </div>
              )}
            </>
          ) : (
            <ol className="mt-4 flex flex-col gap-2.5" aria-live="polite">
              {flow.steps.map((s) => (
                <li key={s.key} className="flex gap-2.5">
                  <span className="mt-[2px] grid w-4 flex-none place-items-center">
                    <StepIcon s={s.state} />
                  </span>
                  <div className="min-w-0">
                    <div className={`text-[12.5px] font-medium ${s.state === "skip" ? "text-ink-4" : "text-ink"}`}>{s.label}</div>
                    {s.detail && <div className="mono mt-0.5 text-[11px] leading-snug text-ink-3 [overflow-wrap:anywhere]">{s.detail}</div>}
                  </div>
                </li>
              ))}
            </ol>
          )}
          {flow.done && (
            <div
              className={`mt-4 rounded-xl px-3.5 py-3 text-[12.5px] leading-snug ring-1 [overflow-wrap:anywhere] ${
                flow.done.ok ? "bg-accent-soft text-accent-ink ring-accent/30" : "bg-crit-soft text-crit-ink ring-crit/30"
              }`}
              role={flow.done.ok ? "status" : "alert"}
            >
              {flow.done.message}
            </div>
          )}
          {flow.done?.canClose && (
            <div className="mt-4 flex flex-col gap-3.5">
              <ReasonField
                label="Recovery note"
                value={closeReason}
                onChange={setCloseReason}
                disabled={busy}
                invalid={touched && !closeReason.trim()}
                hint={touched && !closeReason.trim() ? <span className="text-crit-ink">A reason is required to close.</span> : undefined}
              />
              <ActorField value={actor} onChange={setActor} disabled={busy} />
            </div>
          )}
          {!incidentId && (
            <div className="mt-4 rounded-xl bg-surface-2 px-3.5 py-3 text-[12.5px] text-ink-2 ring-1 ring-line">
              This replay did not open an incident (the users&apos; error budget is not burning), so there is nothing to act on.
            </div>
          )}
        </div>
        <div className="mt-5 flex items-center justify-end gap-2 border-t border-line px-6 py-4">
          {incidentId && (
            <span className="mono mr-auto text-[11px] text-ink-4">
              {incidentId}
              {flow.status && ` · ${flow.status.toLowerCase().replace(/_/g, " ")}`}
            </span>
          )}
          <button className="btn btn-ghost" onClick={onClose} disabled={flow.busy} data-autofocus={started || !incidentId || !humanStep ? "" : undefined}>
            {flow.done ? "Done" : "Cancel"}
          </button>
          {flow.done?.canReplay ? (
            <button className="btn btn-primary" onClick={flow.replay} disabled={flow.busy}>
              {flow.busy && <Loader2 size={14} className="animate-spin" />} Replay as a fresh incident
            </button>
          ) : flow.done?.canClose ? (
            <button className="btn btn-primary" onClick={doClose} disabled={flow.busy}>
              {flow.busy ? <Loader2 size={14} className="animate-spin" /> : <CircleCheck size={15} />} Close incident
            </button>
          ) : (
            !flow.done && (
              <button className="btn btn-primary" onClick={go} disabled={flow.busy || !incidentId}>
                {flow.busy && <Loader2 size={14} className="animate-spin" />}
                {primary}
              </button>
            )
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
