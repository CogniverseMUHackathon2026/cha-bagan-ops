"use client";

import Link from "next/link";
import { useState } from "react";
import { ArrowLeft, ArrowRight, Info, Route } from "lucide-react";
import { useWidth } from "@/components/charts";
import { int, pctSmart } from "@/lib/format";
import type { Role, TopoNode, TopologyView } from "@/server/pages/topology";

const H = 524;
const NW = 176;
const NW_OFF = 204;
const NH = 58;
const EDGE_ZONE = { y: 10, h: 306 };
const OFF_ZONE = { y: 346, h: 168 };

// Hand-laid positions: [column 0..2, y px]. Unknown ids fall back to free slots in their zone.
const POS: Record<string, [number, number]> = {
  "gateway-edge": [0, 166],
  "payments-api": [1, 166],
  "fx-rates-service": [2, 66],
  "kyc-service": [2, 166],
  "ledger-service": [2, 266],
  "notification-service": [0, 440],
  "settlement-service": [1, 440],
  "fx-rates-cache": [2, 440],
};
const colX = (col: number, w: number, nw: number) => (col === 0 ? 8 + nw / 2 : col === 2 ? w - 8 - nw / 2 : w / 2);

const ROLE: Record<Role, { label: string; cls: string; text: string }> = {
  symptom: { label: "symptom", cls: "bg-crit text-white", text: "Returns the errors users see." },
  constrained: { label: "constrained", cls: "bg-warn text-white dark:text-[#1a1200]", text: "Healthy, but squeezed by a limit set elsewhere." },
  cause: { label: "cause", cls: "bg-ink text-canvas", text: "Where the failure originates." },
  subset: { label: "subset", cls: "bg-warn text-white dark:text-[#1a1200]", text: "Only part of it is failing." },
};

function tone(n: TopoNode) {
  const rate = n.health?.errorRate ?? n.callerSide?.errorRate;
  if (rate === undefined) return "none" as const;
  const e = rate;
  if (e >= 0.01) return "crit" as const;
  if (e >= 0.001) return "warn" as const;
  return "ok" as const;
}
const TONE_VAR = { crit: "var(--crit)", warn: "var(--warn)", ok: "var(--accent)", none: "var(--ink-4)" };

export function TopologyMap({ v }: { v: TopologyView }) {
  const [ref, w] = useWidth<HTMLDivElement>(680);
  const [sel, setSel] = useState<string>(v.defaultSelected);
  const byId = new Map(v.nodes.map((n) => [n.id, n]));

  let fallback = 0;
  const pos = new Map<string, { x: number; y: number; nw: number }>();
  for (const n of v.nodes) {
    // A node seen only at its caller carries "x% at caller" next to its team: give it the wider box so the team fits.
    const nw = n.edgePath && !n.callerSide ? NW : NW_OFF;
    const p = POS[n.id] ?? [fallback++ % 3, n.edgePath ? 266 : 440];
    pos.set(n.id, { x: Math.round(colX(p[0], w, nw)), y: p[1], nw });
  }

  const path = (from: string, to: string) => {
    const a = pos.get(from)!;
    const b = pos.get(to)!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    if (Math.abs(dx) > Math.abs(dy) * 0.6) {
      const sx = a.x + (dx > 0 ? a.nw / 2 : -a.nw / 2);
      const tx = b.x - (dx > 0 ? b.nw / 2 : -b.nw / 2) - (dx > 0 ? 4 : -4);
      const mx = (sx + tx) / 2;
      return { d: `M${sx},${a.y} C${mx},${a.y} ${mx},${b.y} ${tx},${b.y}`, mid: { x: mx, y: (a.y + b.y) / 2 } };
    }
    const sy = a.y + (dy > 0 ? NH / 2 : -NH / 2);
    const ty = b.y - (dy > 0 ? NH / 2 : -NH / 2) - (dy > 0 ? 4 : -4);
    const my = (sy + ty) / 2;
    return { d: `M${a.x},${sy} C${a.x},${my} ${b.x},${my} ${b.x},${ty}`, mid: { x: (a.x + b.x) / 2, y: my } };
  };

  const isFailing = (e: { from: string; to: string }) => v.failing?.from === e.from && v.failing?.to === e.to;
  const isSymptom = (e: { from: string; to: string }) => v.symptomPath?.from === e.from && v.symptomPath?.to === e.to;
  const selected = byId.get(sel) ?? v.nodes[0];
  const look = v.lookAlikes.find((l) => pos.has(l.a) && pos.has(l.b));

  return (
    <div className="grid grid-cols-[minmax(0,1fr)_264px]">
      <div className="min-w-0 p-4">
        <div ref={ref} className="relative" style={{ height: H }}>
          <svg width={w} height={H} className="absolute inset-0" aria-hidden="true">
            <defs>
              <marker id="topo-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L8,4 L0,8 Z" fill="var(--line-strong)" />
              </marker>
              <marker id="topo-arrow-crit" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L8,4 L0,8 Z" fill="var(--crit)" />
              </marker>
              <pattern id="topo-dots" width="16" height="16" patternUnits="userSpaceOnUse">
                <circle cx="1" cy="1" r="0.9" fill="var(--line-strong)" />
              </pattern>
            </defs>

            {/* zones */}
            <rect x="0.5" y={EDGE_ZONE.y} width={w - 1} height={EDGE_ZONE.h} rx="14" fill="var(--accent-soft-2)" stroke="var(--line)" />
            <rect x="0.5" y={EDGE_ZONE.y} width={w - 1} height={EDGE_ZONE.h} rx="14" fill="url(#topo-dots)" opacity="0.55" />
            <rect x="0.5" y={OFF_ZONE.y} width={w - 1} height={OFF_ZONE.h} rx="14" fill="none" stroke="var(--line-strong)" strokeDasharray="5 5" />

            {/* edges */}
            {v.edges.map((e) => {
              if (!pos.has(e.from) || !pos.has(e.to)) return null;
              const { d } = path(e.from, e.to);
              const fail = isFailing(e);
              const sym = isSymptom(e);
              const off = !byId.get(e.from)?.edgePath || !byId.get(e.to)?.edgePath;
              if (fail || sym) {
                return (
                  <g key={`${e.from}-${e.to}`}>
                    <path d={d} fill="none" stroke="var(--crit)" strokeOpacity="0.14" strokeWidth="8" strokeLinecap="round" />
                    <path d={d} fill="none" stroke="var(--crit)" strokeWidth="2" className={fail ? "flow" : ""} markerEnd="url(#topo-arrow-crit)" strokeDasharray={fail ? undefined : "0"} />
                  </g>
                );
              }
              return (
                <path
                  key={`${e.from}-${e.to}`}
                  d={d}
                  fill="none"
                  stroke="var(--line-strong)"
                  strokeWidth="1.5"
                  strokeDasharray={off ? "4 4" : undefined}
                  markerEnd="url(#topo-arrow)"
                />
              );
            })}

          </svg>

          {/* zone labels */}
          <div className="pointer-events-none absolute left-4 top-[22px] flex items-center gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-accent-ink">Edge request path</span>
            <span className="text-[11.5px] text-ink-3">counted toward the SLO</span>
          </div>
          <div className="pointer-events-none absolute left-4 flex items-center gap-2" style={{ top: OFF_ZONE.y + 12 }}>
            <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-3">Off the user path</span>
            <span className="text-[11.5px] text-ink-4">internal metrics only, never charged to the budget</span>
          </div>

          {/* failing-edge label */}
          {v.failing && pos.has(v.failing.from) && pos.has(v.failing.to) && (() => {
            const { mid } = path(v.failing.from, v.failing.to);
            return (
              <span
                className="mono absolute z-[2] -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-md bg-crit px-1.5 py-[1px] text-[10.5px] font-semibold text-white shadow-[0_0_0_3px_var(--accent-soft-2)] dark:text-[#1a0005]"
                style={{ left: mid.x, top: mid.y }}
              >
                {v.failing.label}
              </span>
            );
          })()}

          {look && (() => {
            const b = pos.get(look.b)!;
            return (
              <span
                className="absolute z-[2] -translate-x-1/2 whitespace-nowrap rounded-full bg-warn-soft px-2 py-[2px] text-[10.5px] font-semibold text-warn-ink"
                style={{ left: b.x, top: b.y + NH / 2 + 8 }}
                title={look.why}
              >
                looks like {look.a}, is not
              </span>
            );
          })()}

          {/* nodes */}
          {v.nodes.map((n, i) => {
            const p = pos.get(n.id)!;
            const t = tone(n);
            const on = sel === n.id;
            return (
              <button
                key={n.id}
                onClick={() => setSel(n.id)}
                aria-pressed={on}
                aria-label={`${n.id}, owned by ${n.owner}${n.health ? `, ${pctSmart(n.health.errorRate)} failing` : n.callerSide ? `, on the failing path, ${pctSmart(n.callerSide.errorRate)} of calls failing as seen at the caller ${n.callerSide.caller}` : ", no traffic recorded"}${n.role ? `, ${n.role}` : ""}`}
                className={`rise absolute z-[3] flex items-center gap-2 rounded-xl bg-surface px-2.5 text-left transition-shadow focus-visible:!rounded-xl ${
                  on ? "shadow-[0_0_0_2px_var(--accent),var(--shadow-pop)]" : "shadow-card hover:shadow-pop"
                } ${n.excludedReason ? "opacity-70" : ""}`}
                style={{ left: p.x - p.nw / 2, top: p.y - NH / 2, width: p.nw, height: NH, animationDelay: `${i * 40}ms` }}
              >
                <Ring n={n} size={28} />
                <span className="min-w-0 flex-1">
                  <span className="mono block truncate text-[11.5px] font-semibold text-ink" title={n.id}>
                    {n.id}
                  </span>
                  <span className="mt-0.5 flex items-center gap-1.5 text-[11px]">
                    <span className="min-w-0 truncate text-ink-3" title={n.owner}>
                      {n.owner.replace(/^TEAM-/, "")}
                    </span>
                    <span className="text-ink-4">·</span>
                    {n.health ? (
                      <span className={`num flex-none font-semibold ${t === "crit" ? "text-crit-ink" : t === "warn" ? "text-warn-ink" : "text-accent-ink"}`}>
                        {pctSmart(n.health.errorRate)}
                      </span>
                    ) : n.callerSide ? (
                      <span className="flex-none" title={`No requests recorded at ${n.id}; ${int(n.callerSide.failed)} of ${int(n.callerSide.attempts)} calls failed at ${n.callerSide.caller}'s sidecar`}>
                        <span className="num font-semibold text-crit-ink">{pctSmart(n.callerSide.errorRate)}</span>
                        <span className="text-ink-4"> at caller</span>
                      </span>
                    ) : (
                      <span className="flex-none text-ink-4">no traffic</span>
                    )}
                  </span>
                </span>
                {n.role && (
                  <span className={`absolute -top-2 right-2 rounded-full px-1.5 text-[10px] font-semibold leading-[16px] ${ROLE[n.role].cls}`}>{ROLE[n.role].label}</span>
                )}
                {n.callerSide && (
                  <span className="absolute left-1/2 top-full mt-2 -translate-x-1/2 whitespace-nowrap rounded-full bg-crit-soft px-2 py-[2px] text-[10.5px] font-semibold text-crit-ink">
                    failing path · traffic seen at caller
                  </span>
                )}
                {n.excludedReason && (
                  <span className="absolute -top-2 right-2 rounded-full bg-surface-3 px-1.5 text-[10px] font-semibold leading-[16px] text-ink-2 shadow-[0_0_0_1px_var(--line-strong)]">excluded</span>
                )}
              </button>
            );
          })}
        </div>

        {/* legend */}
        <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-[11.5px] text-ink-3">
          <Legend swatch={<RingSwatch c="var(--accent)" />}>healthy</Legend>
          <Legend swatch={<RingSwatch c="var(--warn)" />}>≥ 0.1% failing</Legend>
          <Legend swatch={<RingSwatch c="var(--crit)" />}>≥ 1% failing</Legend>
          <Legend swatch={<RingSwatch c="var(--ink-4)" dashed />}>no requests recorded</Legend>
          <Legend
            swatch={
              <svg width="26" height="8" aria-hidden="true">
                <line x1="1" x2="25" y1="4" y2="4" stroke="var(--crit)" strokeWidth="2" className="flow" />
              </svg>
            }
          >
            failing calls
          </Legend>
          <Legend
            swatch={
              <svg width="26" height="8" aria-hidden="true">
                <line x1="1" x2="25" y1="4" y2="4" stroke="var(--line-strong)" strokeWidth="1.5" strokeDasharray="4 4" />
              </svg>
            }
          >
            off-path dependency
          </Legend>
        </div>
      </div>

      <Inspector n={selected} byId={byId} scenarioId={v.scenarioId} onPick={setSel} look={v.lookAlikes.find((l) => l.a === selected.id || l.b === selected.id) ?? null} />
    </div>
  );
}

function Legend({ swatch, children }: { swatch: React.ReactNode; children: React.ReactNode }) {
  return (
    <span className="flex items-center gap-1.5">
      {swatch}
      {children}
    </span>
  );
}

function RingSwatch({ c, dashed }: { c: string; dashed?: boolean }) {
  return (
    <svg width="12" height="12" aria-hidden="true">
      <circle cx="6" cy="6" r="4.5" fill="none" stroke={c} strokeWidth="2" strokeDasharray={dashed ? "2 2" : undefined} />
    </svg>
  );
}

function Ring({ n, size = 34 }: { n: TopoNode; size?: number }) {
  const r = size / 2 - 2.5;
  const c = 2 * Math.PI * r;
  const t = tone(n);
  const rate = n.health?.errorRate ?? n.callerSide?.errorRate;
  if (rate === undefined) {
    return (
      <svg width={size} height={size} className="flex-none" aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--ink-4)" strokeWidth="2.5" strokeDasharray="3 3" />
        <circle cx={size / 2} cy={size / 2} r="2.5" fill="var(--ink-4)" />
      </svg>
    );
  }
  const err = rate;
  const errLen = err > 0 ? Math.max(c * 0.04, c * err) : 0;
  return (
    <svg width={size} height={size} className="flex-none -rotate-90" aria-hidden="true">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--accent)" strokeOpacity={t === "ok" ? 1 : 0.35} strokeWidth="3" />
      {errLen > 0 && (
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={TONE_VAR[t]}
          strokeWidth="3"
          strokeLinecap="round"
          strokeDasharray={`${errLen} ${c}`}
        />
      )}
      <circle cx={size / 2} cy={size / 2} r="3" fill={TONE_VAR[t]} className={t === "crit" ? "animate-pulse" : ""} />
    </svg>
  );
}

function Inspector({
  n,
  byId,
  scenarioId,
  onPick,
  look,
}: {
  n: TopoNode;
  byId: Map<string, TopoNode>;
  scenarioId: string;
  onPick: (id: string) => void;
  look: { a: string; b: string; why: string } | null;
}) {
  const t = tone(n);
  return (
    <aside className="border-l border-line bg-surface-2/60" aria-live="polite" aria-label={`Details for ${n.id}`}>
      <div key={n.id} className="rise p-5">
        <div className="flex items-center gap-3">
          <Ring n={n} size={44} />
          <div className="min-w-0">
            <div className="mono truncate text-[13.5px] font-semibold text-ink">{n.id}</div>
            <div className="truncate text-[12.5px] text-ink-3">{n.name}</div>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap gap-1.5">
          <span className="pill pill-mute mono !text-[11px]">{n.owner}</span>
          {n.edgePath ? (
            <span className="pill pill-ok">
              <Route size={11} /> edge path
            </span>
          ) : (
            <span className="pill pill-mute">off the user path</span>
          )}
        </div>

        <div className="mt-5 grid grid-cols-3 divide-x divide-line overflow-hidden rounded-xl bg-surface shadow-[inset_0_0_0_1px_var(--line)]">
          {n.health ? (
            <>
              <Num label="Requests" value={int(n.health.total)} />
              <Num label="Failed" value={int(n.health.bad)} />
              <Num label="Error rate" value={pctSmart(n.health.errorRate)} tone={t} />
            </>
          ) : n.callerSide ? (
            <>
              <Num label={`Calls from ${n.callerSide.caller.replace(/-service$/, "")}`} value={int(n.callerSide.attempts)} />
              <Num label="Failed" value={int(n.callerSide.failed)} />
              <Num label="Error rate" value={pctSmart(n.callerSide.errorRate)} tone={t} />
            </>
          ) : (
            <div className="col-span-3 px-3 py-3 text-[12px] leading-snug text-ink-3">
              No requests were recorded at this hop in replay {scenarioId}. Its state is read from metrics and pod status instead.
            </div>
          )}
        </div>
        {!n.health && n.callerSide && (
          <div className="mt-1.5 text-[11px] leading-snug text-ink-4">
            Failing path, traffic seen at the caller: no requests are recorded at {n.id}&apos;s own sidecar because {n.callerSide.caller}&apos;s sidecar failed the calls
            {n.callerSide.flags.length ? ` (${n.callerSide.flags.join(" ")})` : ""} before they arrived. Counts are caller-side attempts.
          </div>
        )}
        {n.health && <div className="mt-1.5 text-[11px] text-ink-4">{n.health.scope === "user-visible" ? "User-visible requests, exclusions applied." : "Internal attempts, not charged to the budget."}</div>}

        {(n.role || n.excludedReason) && (
          <div className="mt-5">
            <div className="label">In this incident</div>
            {n.role && (
              <div className="mt-1.5 rounded-lg bg-surface px-3 py-2.5 shadow-[inset_0_0_0_1px_var(--line)]">
                <span className={`rounded-full px-1.5 text-[10.5px] font-semibold leading-[17px] ${ROLE[n.role].cls}`}>{ROLE[n.role].label}</span>
                <p className="mt-1.5 text-[12.5px] leading-snug text-ink-2">{n.roleReason ?? ROLE[n.role].text}</p>
              </div>
            )}
            {n.excludedReason && (
              <div className="mt-1.5 rounded-lg bg-surface px-3 py-2.5 shadow-[inset_0_0_0_1px_var(--line)]">
                <span className="pill pill-mute !h-[18px] !text-[10.5px]">kept out of the blast radius</span>
                <p className="mt-1.5 text-[12.5px] leading-snug text-ink-2">{n.excludedReason}</p>
              </div>
            )}
          </div>
        )}

        <div className="mt-5 flex flex-col gap-4">
          <DepList label="Calls" icon={<ArrowRight size={11} />} ids={n.calls} byId={byId} onPick={onPick} />
          <DepList label="Called by" icon={<ArrowLeft size={11} />} ids={n.calledBy} byId={byId} onPick={onPick} />
        </div>

        {(n.notes || look) && (
          <div className="mt-5 flex gap-2 rounded-lg bg-warn-soft/60 px-3 py-2.5 text-[12px] leading-snug text-ink-2">
            <Info size={13} className="mt-[2px] flex-none text-warn-ink" />
            <span>{look ? look.why : n.notes}</span>
          </div>
        )}

        {n.role && (
          <Link href={`/incidents/${scenarioId}`} className="btn btn-outline mt-5 w-full">
            Open INC-{scenarioId} <ArrowRight size={14} />
          </Link>
        )}
      </div>
    </aside>
  );
}

function Num({ label, value, tone: t }: { label: string; value: string; tone?: string }) {
  const c = t === "crit" ? "text-crit-ink" : t === "warn" ? "text-warn-ink" : t === "ok" ? "text-accent-ink" : "text-ink";
  return (
    <div className="px-3 py-2.5">
      <div className="label !text-[11px]">{label}</div>
      <div className={`num mt-0.5 text-[14px] font-semibold ${c}`}>{value}</div>
    </div>
  );
}

function DepList({
  label,
  icon,
  ids,
  byId,
  onPick,
}: {
  label: string;
  icon: React.ReactNode;
  ids: string[];
  byId: Map<string, TopoNode>;
  onPick: (id: string) => void;
}) {
  return (
    <div className="min-w-0">
      <div className="label">{label}</div>
      {ids.length === 0 ? (
        <div className="mt-1 text-[12px] text-ink-4">nothing</div>
      ) : (
        <ul className="mt-1 flex flex-col gap-0.5">
          {ids.map((id) => (
            <li key={id}>
              <button onClick={() => onPick(id)} className="mono flex w-full min-w-0 items-center gap-1 rounded px-1 py-0.5 text-left text-[11.5px] text-ink-2 hover:bg-surface-3 hover:text-ink">
                <span className="flex-none text-ink-4">{icon}</span>
                <span className="truncate">{id}</span>
                {!byId.get(id)?.edgePath && <span className="ml-auto h-1.5 w-1.5 flex-none rounded-full border border-dashed border-ink-4" />}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
