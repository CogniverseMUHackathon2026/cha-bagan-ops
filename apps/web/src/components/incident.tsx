"use client";

import Link from "next/link";
import { useState } from "react";
import {
  Ban,
  Check,
  CircleDashed,
  Clock,
  FileText,
  GitBranch,
  Hand,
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
                  className="grid grid-cols-[1fr_auto] items-center gap-3 border-t border-dashed border-crit/40 bg-[repeating-linear-gradient(135deg,transparent_0_7px,var(--crit-soft)_7px_8px)] px-4 py-2.5"
                  style={{ paddingLeft: 16 + (d + 1) * 22 }}
                >
                  <div className="flex items-center gap-2.5">
                    <CircleDashed size={15} className="text-crit" />
                    <span className="text-[13px] font-semibold text-crit-ink">{String(peer ?? "upstream")} · SERVER span missing</span>
                  </div>
                  <span className="text-[12px] text-ink-2">The call never reached it: the caller&apos;s sidecar refused it.</span>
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
}: {
  actions: ProposedAction[];
  gates: { actionId: string; decision: GateDecision }[];
  autonomy: string;
  scenario: string;
}) {
  const [sel, setSel] = useState(actions[0]?.id ?? null);
  const [confirm, setConfirm] = useState(false);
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
                <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-ink-3">
                  <span>{a.level.replace("_", " ")}</span>·<span>{a.reversible ? "reversible" : "not reversible"}</span>·<span>{a.channel.replace("_", " ")}</span>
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
                          t.outcome === "block" ? "text-crit" : t.outcome === "hold" ? "text-warn" : "text-accent"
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

          <Verdict gate={gate} />

          <div className="mt-4 flex gap-2">
            {gate.outcome === "execute" ? (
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
            <button className="btn btn-outline">Edit</button>
          </div>
        </div>
      )}

      {confirm && action && gate && <ConfirmDialog action={action} gate={gate} onClose={() => setConfirm(false)} />}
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

function ConfirmDialog({ action, gate, onClose }: { action: ProposedAction; gate: GateDecision; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-[rgb(6_20_14/0.4)] backdrop-blur-[3px]" onMouseDown={onClose}>
      <div className="rise w-[520px] rounded-2xl bg-surface shadow-float" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="px-6 pt-6">
          <div className="eyebrow">{gate.outcome === "requires_approval" ? "Approval" : gate.outcome === "execute" ? "Run action" : "Escalation"}</div>
          <h3 className="display mt-2 text-[22px] text-ink">{action.title}</h3>
          <p className="mt-2 text-[13px] leading-relaxed text-ink-2">{action.description}</p>
          <div className="mono mt-4 overflow-hidden rounded-xl bg-surface-2 p-3.5 text-[11.5px] leading-relaxed text-ink-2 ring-1 ring-line">
            {Object.entries(action.args).map(([k, v]) => (
              <div key={k}>
                <span className="text-ink-3">{k}:</span> <span className="font-semibold text-ink">{String(v)}</span>
              </div>
            ))}
          </div>
          <p className="mt-3 text-[12px] leading-relaxed text-ink-3">
            Your approval covers exactly these arguments. If anything changes, the safety chain asks again. Every decision is written to the audit
            log with your name.
          </p>
        </div>
        <div className="mt-5 flex justify-end gap-2 border-t border-line px-6 py-4">
          <button className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={onClose}>
            {gate.outcome === "requires_approval" ? "Approve and run" : gate.outcome === "execute" ? "Run" : "Escalate"}
          </button>
        </div>
      </div>
    </div>
  );
}
