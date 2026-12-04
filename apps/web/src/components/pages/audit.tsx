"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Copy, Filter, Search, X } from "lucide-react";
import { dateLong, hhmmss } from "@/lib/format";
import { EmptyState } from "./frame";

export interface AuditEvent {
  id: string;
  entityId: string;
  eventType: string;
  actor: string;
  tsMs: number;
  payload: Record<string, unknown>;
}

const PAGE = 40;

/* ---------------- vocabulary ---------------- */

function toneOf(type: string): "crit" | "warn" | "ok" | "info" | "mute" {
  if (/refused|failed|escalated|rejected/.test(type)) return "crit";
  if (/kill_switch|settings_changed|config_|severity_changed/.test(type)) return "warn";
  if (/resolved|verified|executed|approval_decided|recovery/.test(type)) return "ok";
  if (/^agent_|attributed|plan_proposed|detected/.test(type)) return "info";
  return "mute";
}

const s = (v: unknown) => (v === undefined || v === null ? "" : String(v));
const pct = (v: unknown) => (typeof v === "number" ? `${+(v * 100).toFixed(3)}%` : s(v));

function summarize(e: AuditEvent): string {
  const p = e.payload ?? {};
  switch (e.eventType) {
    case "config_changed": {
      const b = (p.before as { slo?: Record<string, unknown> })?.slo ?? {};
      const a = (p.after as { slo?: Record<string, unknown> })?.slo ?? {};
      const parts: string[] = [];
      if (b.objective !== a.objective) parts.push(`objective ${pct(b.objective)} → ${pct(a.objective)}`);
      if (JSON.stringify(b.exclusions) !== JSON.stringify(a.exclusions)) parts.push("exclusions edited");
      if (b.historyAssumption !== a.historyAssumption) parts.push(`history ${s(b.historyAssumption)} → ${s(a.historyAssumption)}`);
      return `SLO policy v${s(p.fromVersion)} → v${s(p.toVersion)}${parts.length ? `: ${parts.join(", ")}` : ""}${p.reason ? ` · ${s(p.reason)}` : ""}`;
    }
    case "config_change_reason":
      return `SLO policy v${s(p.version)}: ${s(p.reason)}`;
    case "config_seeded":
      return `Policy v${s(p.version)} seeded from ${s(p.source)}`;
    case "scenario_replayed":
      return `Replayed ${s(p.scenarioId)} · ${s(p.title)}`;
    case "indicator_computed":
      return `Users felt ${pct(p.userVisibleErrorRate)} (dashboard ${pct(p.rawErrorRate)}) · decision ${s(p.decision)}`;
    case "status_changed":
      return `${s(p.from)} → ${s(p.to)}${p.command ? ` via ${s(p.command)}` : ""}`;
    case "severity_changed":
      return `Severity ${p.from ? `${s(p.from)} → ` : ""}${s(p.to)}`;
    case "cause_attributed": {
      const c = p.cause as Record<string, unknown> | undefined;
      return c ? `${s(c.objectKind)}/${s(c.objectName)} ${s(c.field).split(".").pop()} ${s(c.previousValue)} → ${s(c.currentValue)} @ ${s(c.changeEvent)}` : `Attribution: ${s(p.kind)}`;
    }
    case "plan_proposed":
      return `${s(p.planId)} · ${Array.isArray(p.actions) ? p.actions.length : 0} actions`;
    case "approval_decided":
      return `${s(p.decision)} ${s(p.actionId ?? p.subject)}`;
    case "kill_switch":
      return `Kill switch ${p.on ? "pulled" : "released"}${p.reason ? `: ${s(p.reason)}` : ""}`;
    case "settings_changed":
      return `${s(p.field)}: ${s(p.from)} → ${s(p.to)}`;
    case "agent_step":
      return `#${s(p.n)} ${s(p.stage)}${p.tool ? ` · ${s(p.tool)}` : ""}`;
    case "agent_run_started":
      return `Agent run at ${s(p.autonomy)} with ${s(p.adapter)}`;
    case "incident_detected":
      return s(p.summary);
    case "incident_resolved": {
      const b = p.budget as { consumedFraction?: number } | undefined;
      return `Resolved${p.recovery ? `: ${s(p.recovery)}` : ""}${b?.consumedFraction !== undefined ? ` · ${pct(b.consumedFraction)} of budget spent` : ""}`;
    }
    case "action_replayed":
      return `${s(p.actionId) || "Action"} not run twice: same idempotency key${p.originalOutcome ? `, original outcome ${s(p.originalOutcome)}` : p.state ? `, original still ${s(p.state).replace(/_/g, " ")}` : ""}`;
    case "transition_refused":
      return `${s(p.command) || "Transition"} refused in ${s(p.status) || "this state"}: ${s(p.reason) || s(p.code).replace(/_/g, " ").toLowerCase()}`;
    case "action_refused": {
      // Scenario G: the self_heal guard refused because a GitOps controller would put Git's value back.
      const sh = p.selfHealRevert as { controller?: unknown; target?: unknown; reconcileIntervalSeconds?: unknown } | undefined;
      if (sh) {
        const within = typeof sh.reconcileIntervalSeconds === "number" ? `~${sh.reconcileIntervalSeconds} s` : "one reconcile";
        return `Refused: ${s(sh.controller) || "the GitOps controller"} would revert ${s(sh.target) || "the target"} within ${within} — self-heal detected`;
      }
      return `${s(p.actionId) ? `${s(p.actionId)} refused: ` : ""}${s(p.reason ?? p.code)}`;
    }
    case "action_executed": {
      const saga = Array.isArray(p.saga) ? (p.saga as { step?: string; detail?: string }[]) : [];
      const pr = saga.find((x) => x.step === "open_revert_pr" || x.step === "open_pr");
      return pr?.detail ? s(pr.detail) : `${s(p.actionId)} executed${saga.length ? ` · ${saga.map((x) => s(x.step).replace(/_/g, " ")).join(" → ")}` : ""}`;
    }
  }
  return s(p.reason ?? p.summary ?? p.note ?? p.detail ?? "") || Object.keys(p).slice(0, 5).join(", ");
}

function ago(ms: number) {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s ago`;
  const m = Math.round(sec / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/* ---------------- filter chip (native select for keyboard + a11y) ---------------- */

function FilterChip({ label, value, options, onChange }: { label: string; value: string; options: [string, number][]; onChange: (v: string) => void }) {
  const on = value !== "";
  return (
    <span
      className={`relative inline-flex h-8 items-center gap-1.5 rounded-full pl-3 pr-2.5 text-[12.5px] font-medium transition-shadow focus-within:shadow-[var(--ring)] ${
        on ? "bg-accent-soft text-accent-ink shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--accent)_35%,transparent)]" : "bg-surface text-ink-2 shadow-[inset_0_0_0_1px_var(--line-strong)] border-dashed"
      }`}
    >
      {on ? <Check size={13} /> : <Filter size={12} className="text-ink-4" />}
      {label}
      {on && <span className="mono max-w-[160px] truncate text-[11.5px] font-semibold">{value}</span>}
      <ChevronDown size={13} className="opacity-60" />
      <select
        aria-label={`Filter by ${label.toLowerCase()}`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="absolute inset-0 cursor-pointer opacity-0"
      >
        <option value="">Any {label.toLowerCase()}</option>
        {options.map(([o, n]) => (
          <option key={o} value={o}>
            {o} ({n})
          </option>
        ))}
      </select>
    </span>
  );
}

function countBy(events: AuditEvent[], k: (e: AuditEvent) => string): [string, number][] {
  const m = new Map<string, number>();
  for (const e of events) m.set(k(e), (m.get(k(e)) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/* ---------------- main ---------------- */

export function AuditLog({ events, nowMs, initial }: { events: AuditEvent[]; nowMs: number; initial: { entity: string; actor: string; type: string } }) {
  const [entity, setEntityRaw] = useState(initial.entity);
  const [actor, setActorRaw] = useState(initial.actor);
  const [type, setTypeRaw] = useState(initial.type);
  const [q, setQ] = useState("");
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState<AuditEvent | null>(null);
  const setEntity = (v: string) => (setEntityRaw(v), setPage(0));
  const setActor = (v: string) => (setActorRaw(v), setPage(0));
  const setType = (v: string) => (setTypeRaw(v), setPage(0));
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const entities = useMemo(() => countBy(events, (e) => e.entityId), [events]);
  const actors = useMemo(() => countBy(events, (e) => e.actor), [events]);
  const types = useMemo(() => countBy(events, (e) => e.eventType), [events]);

  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return events.filter(
      (e) =>
        (!entity || e.entityId === entity) &&
        (!actor || e.actor === actor) &&
        (!type || e.eventType === type) &&
        (!t || `${e.eventType} ${e.entityId} ${e.actor} ${JSON.stringify(e.payload)}`.toLowerCase().includes(t)),
    );
  }, [events, entity, actor, type, q]);

  // Keep filters in the URL so a filtered view can be shared; no server round-trip.
  useEffect(() => {
    const u = new URL(window.location.href);
    for (const [k, v] of [["entity", entity], ["actor", actor], ["type", type]] as const) {
      if (v) u.searchParams.set(k, v);
      else u.searchParams.delete(k);
    }
    window.history.replaceState(null, "", u.toString());
  }, [entity, actor, type]);

  const pages = Math.max(1, Math.ceil(shown.length / PAGE));
  const slice = shown.slice(page * PAGE, page * PAGE + PAGE);
  const any = entity || actor || type || q;

  const onRowKey = (e: React.KeyboardEvent, i: number) => {
    if (e.key === "ArrowDown" || e.key === "j") {
      e.preventDefault();
      rowRefs.current[Math.min(slice.length - 1, i + 1)]?.focus();
    } else if (e.key === "ArrowUp" || e.key === "k") {
      e.preventDefault();
      rowRefs.current[Math.max(0, i - 1)]?.focus();
    }
  };

  return (
    <>
      <div className="card overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 px-5 py-3.5">
          <FilterChip label="Entity" value={entity} options={entities} onChange={setEntity} />
          <FilterChip label="Actor" value={actor} options={actors} onChange={setActor} />
          <FilterChip label="Event" value={type} options={types} onChange={setType} />
          {any && (
            <button
              className="btn btn-ghost !h-8 !px-2.5 !text-[12.5px]"
              onClick={() => {
                setEntity("");
                setActor("");
                setType("");
                setQ("");
              }}
            >
              Clear
            </button>
          )}
          <label className="relative ml-auto flex h-8 w-[240px] items-center">
            <Search size={14} className="pointer-events-none absolute left-2.5 text-ink-4" />
            <input
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setPage(0);
              }}
              placeholder="Search payloads"
              aria-label="Search event payloads"
              className="h-8 w-full rounded-lg bg-surface-2 pl-8 pr-3 text-[13px] text-ink shadow-[inset_0_0_0_1px_var(--line)] outline-none placeholder:text-ink-4 focus:shadow-[inset_0_0_0_1px_var(--accent),var(--ring)]"
            />
          </label>
        </div>

        <div className="grid grid-cols-[112px_168px_minmax(0,1fr)_150px] gap-x-4 border-y border-line bg-surface-2 px-5 py-2 text-[11.5px] font-medium text-ink-3">
          <span>When</span>
          <span>Event</span>
          <span>What happened</span>
          <span>Actor</span>
        </div>

        {slice.length === 0 ? (
          <EmptyState title={events.length ? "No events match these filters" : "The history is empty"} icon={Filter}>
            {events.length
              ? "Every state change is recorded here. Loosen a filter or clear the search."
              : "Replay a scenario from the Overview; every computation, decision and approval is appended here and never edited."}
          </EmptyState>
        ) : (
          <ul>
            {slice.map((e, i) => {
              const tone = toneOf(e.eventType);
              const kind = s(e.payload?.actorKind);
              return (
                <li key={e.id}>
                  <button
                    ref={(el) => {
                      rowRefs.current[i] = el;
                    }}
                    onClick={() => setOpen(e)}
                    onKeyDown={(k) => onRowKey(k, i)}
                    className={`grid w-full grid-cols-[112px_168px_minmax(0,1fr)_150px] items-center gap-x-4 border-b border-line-2 px-5 py-2.5 text-left transition-colors last:border-b-0 hover:bg-surface-2 focus-visible:!rounded-none focus-visible:bg-accent-soft-2 ${
                      open?.id === e.id ? "bg-accent-soft-2" : ""
                    }`}
                  >
                    <span className="min-w-0">
                      <span className="num block text-[12.5px] font-medium text-ink">{hhmmss(e.tsMs)}</span>
                      <span className="num block text-[11px] text-ink-4">{ago(nowMs - e.tsMs)}</span>
                    </span>
                    <span className="min-w-0">
                      <span className={`pill pill-${tone} mono !h-[20px] max-w-full !text-[10.5px]`}>
                        <span className="truncate">{e.eventType}</span>
                      </span>
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-[13px] text-ink">{summarize(e)}</span>
                      <span className="mono block truncate text-[11px] text-ink-4">{e.entityId}</span>
                    </span>
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        className={`grid h-5 w-5 flex-none place-items-center rounded-full text-[9px] font-bold ${
                          kind === "agent" ? "bg-info-soft text-info-ink" : kind === "system" ? "bg-surface-3 text-ink-3" : "bg-accent-soft text-accent-ink"
                        }`}
                        aria-hidden="true"
                      >
                        {e.actor.replace(/[^a-z]/gi, "").slice(0, 2).toUpperCase()}
                      </span>
                      <span className="min-w-0">
                        <span className="block truncate text-[12.5px] text-ink-2">{e.actor.split("@")[0]}</span>
                        {kind && <span className="block text-[10.5px] text-ink-4">{kind}</span>}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        <div className="flex items-center justify-between border-t border-line bg-surface-2 px-5 py-2.5 text-[12px] text-ink-3">
          <span className="num">
            {shown.length ? `${page * PAGE + 1}–${Math.min(shown.length, page * PAGE + PAGE)} of ${shown.length}` : "0"} events
            {shown.length !== events.length && <span className="text-ink-4"> · {events.length} loaded</span>}
          </span>
          <span className="flex items-center gap-1">
            <span className="mr-2 hidden items-center gap-1 text-ink-4 lg:flex">
              <span className="kbd">↑</span>
              <span className="kbd">↓</span> move · <span className="kbd">Enter</span> open
            </span>
            <button className="btn btn-outline !h-7 !w-7 !p-0" disabled={page === 0} onClick={() => setPage(page - 1)} aria-label="Previous page">
              <ChevronLeft size={14} />
            </button>
            <button className="btn btn-outline !h-7 !w-7 !p-0" disabled={page >= pages - 1} onClick={() => setPage(page + 1)} aria-label="Next page">
              <ChevronRight size={14} />
            </button>
          </span>
        </div>
      </div>

      {open && (
        <Drawer
          e={open}
          nowMs={nowMs}
          onClose={() => setOpen(null)}
          onFilter={(k, v) => {
            if (k === "entity") setEntity(v);
            if (k === "actor") setActor(v);
            if (k === "type") setType(v);
            setOpen(null);
          }}
        />
      )}
    </>
  );
}

/* ---------------- drawer ---------------- */

function Drawer({ e, nowMs, onClose, onFilter }: { e: AuditEvent; nowMs: number; onClose: () => void; onFilter: (k: "entity" | "actor" | "type", v: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const back = useRef<Element | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    back.current = document.activeElement;
    ref.current?.focus();
    const onKey = (k: KeyboardEvent) => {
      if (k.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      (back.current as HTMLElement | null)?.focus?.();
    };
  }, [onClose]);

  const json = JSON.stringify(e.payload, null, 2);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(e, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      /* clipboard unavailable */
    }
  };

  return (
    <div className="fixed inset-0 z-40" role="presentation">
      <div className="absolute inset-0 bg-[rgb(6_20_14/0.22)]" onMouseDown={onClose} />
      <aside
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={`Event ${e.eventType}`}
        className="rise absolute bottom-3 right-3 top-3 flex w-[480px] flex-col overflow-hidden rounded-2xl bg-surface shadow-float outline-none"
      >
        <header className="border-b border-line px-5 pb-4 pt-4">
          <div className="flex items-center gap-2">
            <span className={`pill pill-${toneOf(e.eventType)} mono !text-[11px]`}>{e.eventType}</span>
            <button className="btn btn-ghost ml-auto !h-7 !px-2 !text-[12px]" onClick={copy}>
              {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "Copied" : "Copy JSON"}
            </button>
            <button className="btn btn-ghost !h-7 !w-7 !p-0" onClick={onClose} aria-label="Close">
              <X size={15} />
            </button>
          </div>
          <h2 className="mt-3 text-[15px] font-semibold leading-snug tracking-[-0.01em] text-ink">{summarize(e)}</h2>
          <dl className="mt-3 grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[12.5px]">
            <dt className="text-ink-3">When</dt>
            <dd className="num text-ink">
              {dateLong(e.tsMs)} · {hhmmss(e.tsMs)} <span className="text-ink-3">+06:00 · {ago(nowMs - e.tsMs)}</span>
            </dd>
            <dt className="text-ink-3">Entity</dt>
            <dd className="flex items-center gap-2">
              <span className="mono truncate text-ink">{e.entityId}</span>
              <button className="link text-[11.5px]" onClick={() => onFilter("entity", e.entityId)}>
                only this
              </button>
            </dd>
            <dt className="text-ink-3">Actor</dt>
            <dd className="flex items-center gap-2">
              <span className="truncate text-ink">{e.actor}</span>
              {e.payload?.actorRole ? <span className="pill pill-mute !h-[18px] !text-[10.5px]">{s(e.payload.actorRole)}</span> : null}
              <button className="link text-[11.5px]" onClick={() => onFilter("actor", e.actor)}>
                only this
              </button>
            </dd>
            <dt className="text-ink-3">Event id</dt>
            <dd className="mono truncate text-[11.5px] text-ink-3">{e.id}</dd>
          </dl>
        </header>
        <div className="flex items-center justify-between px-5 pb-2 pt-4">
          <span className="label">Payload</span>
          <span className="mono text-[11px] text-ink-4">{json.split("\n").length} lines · append-only</span>
        </div>
        <pre className="mono mx-5 mb-5 flex-1 overflow-auto whitespace-pre-wrap rounded-xl [overflow-wrap:anywhere] bg-sunken p-4 text-[12px] leading-[1.7] shadow-[inset_0_0_0_1px_var(--line)]">
          <Json text={json} />
        </pre>
      </aside>
    </div>
  );
}

/** Minimal JSON highlighter: keys, strings, numbers, literals. */
function Json({ text }: { text: string }) {
  const parts: React.ReactNode[] = [];
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(<span key={k++} className="text-ink-4">{text.slice(last, m.index)}</span>);
    if (m[1] && m[2]) {
      parts.push(
        <span key={k++} className="text-ink-2">
          {m[1]}
        </span>,
      );
      parts.push(<span key={k++} className="text-ink-4">{m[2]}</span>);
    } else if (m[1]) parts.push(<span key={k++} className="text-accent-ink">{m[1]}</span>);
    else if (m[3]) parts.push(<span key={k++} className="text-warn-ink">{m[3]}</span>);
    else parts.push(<span key={k++} className="text-info-ink">{m[4]}</span>);
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(<span key={k++} className="text-ink-4">{text.slice(last)}</span>);
  return <>{parts}</>;
}
