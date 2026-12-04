"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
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

export function PlanPanel({
  actions,
  gates,
  autonomy,
  scenario,
  incidentId = null,
  liveStatus = null,
}: {
  actions: ProposedAction[];
  gates: { actionId: string; decision: GateDecision }[];
  autonomy: string;
  scenario: string;
  /** The incident the API opened for this replay; the buttons act on it. */
  incidentId?: string | null;
  /** Lifecycle status from the incident API: a resolved or escalated incident no longer invites running an action. */
  liveStatus?: string | null;
}) {
  const [sel, setSel] = useState(actions[0]?.id ?? null);
  const [confirm, setConfirm] = useState(false);
  const [showArgs, setShowArgs] = useState(false);
  const resolved = liveStatus === "RESOLVED" || liveStatus === "CLOSED";
  const escalated = liveStatus === "ESCALATED";
  const action = actions.find((a) => a.id === sel) ?? null;
  const gate = gates.find((g) => g.actionId === sel)?.decision ?? null;

  return (
    <div>
      {/* autonomy */}
      <div className="flex items-center justify-between px-5 pt-4">
        <div className="label">Agent autonomy</div>
        <div className="seg" role="radiogroup" aria-label="Autonomy level">
          {["L0", "L1", "L2", "L3"].map((l) => (
            <Link key={l} href={`/incidents/${scenario}?autonomy=${l}`} data-on={l === autonomy} scroll={false} role="radio" aria-checked={l === autonomy}>
              {l}
            </Link>
          ))}
        </div>
      </div>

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
              const tone =
                t.outcome === "block" ? "text-crit bg-crit-soft ring-crit/30" : t.outcome === "hold" ? "text-warn bg-warn-soft ring-warn/30" : "text-accent bg-accent-soft ring-accent/25";
              return (
                <li key={t.guardId} className="relative flex gap-3 pb-3">
                  {!last && <span className="absolute left-[13px] top-7 h-[calc(100%-22px)] w-px bg-line-strong" />}
                  <span className={`relative z-[1] grid h-[27px] w-[27px] flex-none place-items-center rounded-full ring-1 ${tone}`}>
                    <Icon size={13} strokeWidth={2.4} />
                  </span>
                  <div className="min-w-0 pt-0.5">
                    <div className="flex items-center gap-2">
                      <span className="text-[12.5px] font-semibold text-ink">{t.guardName}</span>
                      <span
                        className={`text-[10.5px] font-bold uppercase tracking-wide ${
                          t.outcome === "block" ? "text-crit" : t.outcome === "hold" ? "text-warn-ink" : "text-accent-ink"
                        }`}
                      >
                        {t.outcome}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[12px] leading-snug text-ink-3 [overflow-wrap:anywhere]">{t.reason}</div>
                  </div>
                </li>
              );
            })}
            {gate.trace.length < 8 && (
              <li className="flex items-center gap-3 pl-[3px] text-[12px] text-ink-4">
                <Ban size={14} /> Chain stopped: later guards are not consulted after a block.
              </li>
            )}
          </ol>

          {resolved ? (
            <div className="mt-2 rounded-xl bg-accent-soft px-3.5 py-3 text-accent-ink ring-1 ring-accent/30" role="status">
              <div className="text-[13px] font-semibold">Resolved: recovery was verified and the incident closed</div>
              <div className="mt-1 text-[12px] leading-snug opacity-90">
                This plan has run. The gate above shows what it checked; replay the scenario to open a fresh incident and act again.
              </div>
            </div>
          ) : (
            <Verdict gate={gate} />
          )}

          {showArgs && (
            <div id="plan-args" className="mono mt-3 overflow-hidden rounded-xl bg-surface-2 p-3 text-[11.5px] leading-relaxed text-ink-2 ring-1 ring-line [overflow-wrap:anywhere]">
              {Object.entries(action.args).map(([k, v]) => (
                <div key={k}>
                  <span className="text-ink-3">{k}:</span> <span className="font-semibold text-ink">{String(v)}</span>
                </div>
              ))}
            </div>
          )}

          <div className="mt-4 flex gap-2">
            {escalated ? (
              <div className="flex h-8 flex-1 items-center justify-center rounded-lg bg-surface-3 text-[12.5px] font-medium text-ink-3">
                Read-only: a human owns this incident
              </div>
            ) : resolved ? (
              <button className="btn btn-outline flex-1" onClick={() => setConfirm(true)}>
                <RotateCcw size={15} /> Replay as a fresh incident
              </button>
            ) : gate.outcome === "execute" ? (
              <button className="btn btn-primary flex-1" onClick={() => setConfirm(true)}>
                <ShieldCheck size={15} /> Run within guardrails
              </button>
            ) : gate.outcome === "requires_approval" ? (
              <button className="btn btn-primary flex-1" onClick={() => setConfirm(true)}>
                <Hand size={15} /> Approve as {gate.approverRole}
              </button>
            ) : (
              <button className="btn btn-outline flex-1" onClick={() => setConfirm(true)}>
                <ShieldX size={15} /> Escalate to a human
              </button>
            )}
            <button className="btn btn-outline" aria-expanded={showArgs} aria-controls="plan-args" onClick={() => setShowArgs((x) => !x)}>
              {showArgs ? "Hide arguments" : "Arguments"}
            </button>
          </div>
        </div>
      )}

      {confirm && action && gate && <ConfirmDialog action={action} gate={gate} onClose={() => setConfirm(false)} incidentId={incidentId} all={actions} scenario={scenario} liveStatus={liveStatus} />}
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
function matchAction(api: ApiAction[], local: ProposedAction, localAll: ProposedAction[]): ApiAction | undefined {
  const same = (a: ProposedAction) => a.level === local.level && a.channel === local.channel;
  const nth = localAll.filter(same).indexOf(local);
  return api.filter(same)[Math.max(0, nth)] ?? api.find((a) => a.title === local.title);
}

const alreadyResolved = (incidentId: string | null) => ({
  ok: true,
  message: `${incidentId ?? "This incident"} is already resolved: its recovery was verified and closed. Replay the scenario to open a fresh incident.`,
  canClose: false,
  canReplay: true,
});

function useIncidentFlow(
  incidentId: string | null,
  action: ProposedAction,
  all: ProposedAction[],
  mode: "run" | "escalate",
  scenario: string,
  knownStatus: string | null = null,
) {
  const router = useRouter();
  const [steps, setSteps] = useState<FlowStep[]>(() =>
    mode === "escalate"
      ? [{ key: "escalate", label: "Hand the incident to a human", state: "idle" }]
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

  const replay = async () => {
    setBusy(true);
    const r = await post("/api/incidents", { scenario_id: scenario, actor: "sre-demo" });
    setBusy(false);
    if (!r.ok) return setDone({ ok: false, message: `${r.status} ${r.json?.error}: ${r.json?.message}`, canClose: false });
    setDone({ ok: true, message: `Opened ${r.json?.incident?.id ?? "a new incident"} from a fresh replay. Reloading the page with its evidence…`, canClose: false });
    router.refresh();
  };
  const set = (key: string, state: StepState, detail?: string) => setSteps((s) => s.map((x) => (x.key === key ? { ...x, state, detail } : x)));
  const fail = (key: string, r: { status: number; json: { error?: string; message?: string } | null }) => {
    const msg = `${r.status} ${r.json?.error ?? ""} · ${r.json?.message ?? "request failed"}`;
    set(key, "fail", msg);
    setDone({ ok: false, message: msg, canClose: false });
  };

  const start = async () => {
    if (!incidentId) return;
    setBusy(true);
    setDone(null);
    try {
      const det = await fetch(`/api/incidents/${incidentId}`).then((r) => r.json());
      const apiActions: ApiAction[] = det?.plan?.actions ?? [];
      const target = matchAction(apiActions, action, all);
      if (!target) {
        setDone({ ok: false, message: `${incidentId} has no matching action in its current plan (status ${det?.incident?.status ?? "unknown"}).`, canClose: false });
        return;
      }
      const g: ApiGate | undefined = (det.plan.gates as ApiGate[]).find((x) => x.actionId === target.id);
      const human = DEMO_HUMAN[g?.approverRole ?? "sre-on-call"] ?? "sre-demo";

      if (mode === "escalate") {
        set("escalate", "run");
        const r = await post(`/api/incidents/${incidentId}/approvals`, { decision: "escalate", action_id: target.id, actor: human, reason: "escalated from the console" });
        if (!r.ok) return fail("escalate", r);
        setStatus(r.json?.incident?.status ?? null);
        set("escalate", "ok", `status ${r.json?.incident?.status ?? "ESCALATED"} · owner ${human}`);
        setDone({ ok: true, message: "A human now owns this incident. The agent stays read-only.", canClose: false });
        return;
      }

      if (g?.decision.outcome === "requires_approval") {
        set("approve", "run");
        const r = await post(`/api/incidents/${incidentId}/approvals`, { decision: "approve", action_id: target.id, actor: human, role: g.approverRole });
        if (!r.ok) return fail("approve", r);
        setStatus(r.json?.incident?.status ?? null);
        set("approve", "ok", `${human} (${g.approverRole}) · digest ${String(r.json?.approval?.argsDigest ?? "").slice(0, 12)}`);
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

  const close = async () => {
    if (!incidentId) return;
    setBusy(true);
    const r = await post(`/api/incidents/${incidentId}/closure`, { actor: "sre-demo", recovery: `${action.title} applied and verified from the console` });
    setBusy(false);
    if (r.ok) setStatus("RESOLVED");
    setDone(r.ok ? { ok: true, message: `${incidentId} resolved. Budget consumed is recorded in the audit log.`, canClose: false } : { ok: false, message: `${r.status} ${r.json?.error}: ${r.json?.message}`, canClose: false });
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

function ConfirmDialog({
  action,
  gate,
  onClose,
  incidentId,
  all,
  scenario,
  liveStatus = null,
}: {
  action: ProposedAction;
  gate: GateDecision;
  onClose: () => void;
  incidentId: string | null;
  all: ProposedAction[];
  scenario: string;
  liveStatus?: string | null;
}) {
  const mode = gate.outcome === "refused" ? "escalate" : "run";
  const flow = useIncidentFlow(incidentId, action, all, mode, scenario, liveStatus);
  const box = useRef<HTMLDivElement>(null);
  const { busy } = flow;
  // Modal behaviour: focus lands inside, Esc cancels (not while a request is in flight), focus returns on close.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    box.current?.querySelector<HTMLButtonElement>("[data-autofocus]")?.focus();
    return () => before?.focus();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
  const started = flow.steps.some((s) => s.state !== "idle") || !!flow.done;
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-[rgb(6_20_14/0.4)] backdrop-blur-[3px]" onMouseDown={() => !flow.busy && onClose()}>
      <div
        ref={box}
        className="rise w-[520px] rounded-2xl bg-surface shadow-float"
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
      >
        <div className="px-6 pt-6">
          <div className="eyebrow">{gate.outcome === "requires_approval" ? "Approval" : gate.outcome === "execute" ? "Run action" : "Escalation"}</div>
          <h3 id="confirm-title" className="display mt-2 text-[22px] text-ink">
            {action.title}
          </h3>
          <p className="mt-2 text-[13px] leading-relaxed text-ink-2">{action.description}</p>
          <div className="mono mt-4 overflow-hidden rounded-xl bg-surface-2 p-3.5 text-[11.5px] leading-relaxed text-ink-2 ring-1 ring-line">
            {Object.entries(action.args).map(([k, v]) => (
              <div key={k}>
                <span className="text-ink-3">{k}:</span> <span className="font-semibold text-ink">{String(v)}</span>
              </div>
            ))}
          </div>
          {!started ? (
            <p className="mt-3 text-[12px] leading-relaxed text-ink-3">
              Your approval covers exactly these arguments. If anything changes, the safety chain asks again. The server re-runs every guard
              before acting, and every decision is written to the audit log with your name.
            </p>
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
            >
              {flow.done.message}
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
          <button className="btn btn-ghost" onClick={onClose} disabled={flow.busy} data-autofocus>
            {flow.done ? "Done" : "Cancel"}
          </button>
          {flow.done?.canReplay ? (
            <button className="btn btn-primary" onClick={flow.replay} disabled={flow.busy}>
              {flow.busy && <Loader2 size={14} className="animate-spin" />} Replay as a fresh incident
            </button>
          ) : flow.done?.canClose ? (
            <button className="btn btn-primary" onClick={flow.close} disabled={flow.busy}>
              <CircleCheck size={15} /> Close incident
            </button>
          ) : (
            !flow.done && (
              <button className="btn btn-primary" onClick={flow.start} disabled={flow.busy || !incidentId}>
                {flow.busy && <Loader2 size={14} className="animate-spin" />}
                {gate.outcome === "requires_approval" ? "Approve and run" : gate.outcome === "execute" ? "Run" : "Escalate"}
              </button>
            )
          )}
        </div>
      </div>
    </div>
  );
}
