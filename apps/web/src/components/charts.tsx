"use client";

import { useEffect, useId, useRef, useState } from "react";
import { hhmmss, int, pctSmart } from "@/lib/format";

export function useWidth<T extends HTMLElement>(initial = 800) {
  const ref = useRef<T>(null);
  const [w, setW] = useState(initial);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.round(e.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/* ---------------------------------------------------------------- */
/* Error-rate over time: what the dashboard counted vs what users felt */
/* ---------------------------------------------------------------- */

export interface Point {
  t: number;
  rawTotal: number;
  rawBad: number;
  userTotal: number;
  userBad: number;
}
export interface Marker {
  t: number;
  label: string;
  sub?: string;
  tone: "ink" | "accent" | "crit" | "warn";
}

const niceMax = (v: number) => {
  if (v <= 0) return 0.01;
  const steps = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.75, 1];
  return steps.find((s) => s >= v * 1.12) ?? 1;
};

export function ErrorRateChart({
  points,
  bucketMs,
  allowed,
  markers,
  windowStartMs,
  windowEndMs,
  height = 300,
}: {
  points: Point[];
  bucketMs: number;
  allowed: number;
  markers: Marker[];
  windowStartMs: number;
  windowEndMs: number;
  height?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const gid = useId().replace(/:/g, "");

  const pad = { l: 44, r: 16, t: 66, b: 28 };
  const iw = Math.max(100, width - pad.l - pad.r);
  const ih = height - pad.t - pad.b;
  const lead = 4 * 60_000;
  const t0 = Math.max(windowStartMs - lead, Math.min(windowStartMs, ...markers.map((m) => m.t))) - 20_000;
  const placed = markers.map((m) => {
    const clamped = m.t < t0 + 6_000;
    const mins = Math.round((windowStartMs - m.t) / 60_000);
    return { ...m, at: clamped ? t0 + 6_000 : m.t, sub: clamped ? `${m.sub ? m.sub + " · " : ""}${mins} min before` : m.sub };
  });
  const t1 = windowEndMs;
  const x = (t: number) => pad.l + ((t - t0) / (t1 - t0)) * iw;

  const raw = points.map((p) => (p.rawTotal ? p.rawBad / p.rawTotal : 0));
  const usr = points.map((p) => (p.userTotal ? p.userBad / p.userTotal : 0));
  const max = niceMax(Math.max(...raw, ...usr, allowed));
  const y = (v: number) => pad.t + ih - (v / max) * ih;

  const mid = (i: number) => points[i].t + bucketMs / 2;
  const line = (vals: number[]) => vals.map((v, i) => `${i ? "L" : "M"}${x(mid(i)).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const area = (vals: number[]) =>
    `${line(vals)}L${x(mid(vals.length - 1)).toFixed(1)},${y(0)}L${x(mid(0)).toFixed(1)},${y(0)}Z`;

  const ticks = [0, max / 4, max / 2, (3 * max) / 4, max];
  const xticks: number[] = [];
  const minute = 60_000;
  for (let t = Math.ceil(t0 / minute) * minute; t <= t1; t += minute) xticks.push(t);

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left;
    const t = t0 + ((px - pad.l) / iw) * (t1 - t0);
    if (t < windowStartMs) return setHover(null);
    const i = Math.min(points.length - 1, Math.max(0, Math.floor((t - windowStartMs) / bucketMs)));
    setHover(i);
  };

  const toneColor = { ink: "var(--ink-2)", accent: "var(--accent)", crit: "var(--crit)", warn: "var(--warn)" } as const;
  const hp = hover !== null ? points[hover] : null;

  return (
    <div ref={ref} className="relative w-full select-none">
      <svg width={width} height={height} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label="Error rate over time">
        <defs>
          <linearGradient id={`${gid}-fill`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="var(--accent)" stopOpacity="0.28" />
            <stop offset="1" stopColor="var(--accent)" stopOpacity="0.02" />
          </linearGradient>
          <pattern id={`${gid}-hatch`} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="6" stroke="var(--line-strong)" strokeWidth="1" />
          </pattern>
        </defs>

        {/* before telemetry starts */}
        <rect x={x(t0)} y={pad.t} width={Math.max(0, x(windowStartMs) - x(t0))} height={ih} fill={`url(#${gid}-hatch)`} opacity="0.55" />
        <text x={(x(t0) + x(windowStartMs)) / 2} y={pad.t + ih - 10} textAnchor="middle" className="fill-ink-4 text-[10.5px]">
          before the recorded window
        </text>

        {ticks.map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={pad.l + iw} y1={y(v)} y2={y(v)} stroke="var(--chart-grid)" />
            <text x={pad.l - 8} y={y(v) + 3.5} textAnchor="end" className="num fill-ink-4 text-[10.5px]">
              {(v * 100).toFixed(max < 0.02 ? 2 : 0)}%
            </text>
          </g>
        ))}
        {xticks.map((t) => (
          <text key={t} x={x(t)} y={height - 8} textAnchor="middle" className="num fill-ink-4 text-[10.5px]">
            {hhmmss(t).slice(0, 5)}
          </text>
        ))}

        {/* objective line */}
        <line x1={x(windowStartMs)} x2={pad.l + iw} y1={y(allowed)} y2={y(allowed)} stroke="var(--crit)" strokeDasharray="3 4" strokeWidth="1.2" />
        <text x={pad.l + iw - 4} y={y(allowed) - 6} textAnchor="end" className="fill-crit text-[10.5px] font-semibold">
          budget line · {pctSmart(allowed)}
        </text>

        <path d={area(usr)} fill={`url(#${gid}-fill)`} />
        <path d={line(raw)} fill="none" stroke="var(--chart-raw)" strokeWidth="1.6" strokeDasharray="5 4" />
        <path d={line(usr)} fill="none" stroke="var(--accent)" strokeWidth="2.2" strokeLinejoin="round" />

        {/* change markers */}
        {placed.map((m, i) => (
          <g key={i}>
            <line x1={x(m.at)} x2={x(m.at)} y1={pad.t - 14 - (i % 3) * 17} y2={pad.t + ih} stroke={toneColor[m.tone]} strokeWidth="1" strokeDasharray={m.tone === "crit" ? "0" : "2 3"} opacity="0.8" />
            <circle cx={x(m.at)} cy={pad.t - 14 - (i % 3) * 17} r="3.5" fill="var(--surface)" stroke={toneColor[m.tone]} strokeWidth="1.6" />
            <text x={x(m.at) + 7} y={pad.t - 10.5 - (i % 3) * 17} className="text-[11px] font-semibold" fill={toneColor[m.tone]}>
              {m.label}
              {m.sub && (
                <tspan className="fill-ink-3 font-normal" dx="5">
                  {m.sub}
                </tspan>
              )}
            </text>
          </g>
        ))}

        {hp && hover !== null && (
          <g>
            <line x1={x(mid(hover))} x2={x(mid(hover))} y1={pad.t} y2={pad.t + ih} stroke="var(--ink-3)" strokeWidth="1" />
            <circle cx={x(mid(hover))} cy={y(raw[hover])} r="4" fill="var(--surface)" stroke="var(--chart-raw)" strokeWidth="2" />
            <circle cx={x(mid(hover))} cy={y(usr[hover])} r="4.5" fill="var(--accent)" stroke="var(--surface)" strokeWidth="2" />
          </g>
        )}
      </svg>
      {hp && hover !== null && (
        <div
          className="pointer-events-none absolute z-10 w-[230px] rounded-xl bg-surface p-3 shadow-pop"
          style={{ left: Math.min(width - 240, x(mid(hover)) + 14), top: pad.t + 6 }}
        >
          <div className="num text-[11.5px] font-semibold text-ink-3">
            {hhmmss(hp.t)}–{hhmmss(hp.t + bucketMs)} <span className="font-normal">+06:00</span>
          </div>
          <div className="mt-2 flex items-center gap-2 text-[12.5px]">
            <span className="h-2 w-2 rounded-full bg-accent" />
            <span className="text-ink-2">Users felt</span>
            <span className="num ml-auto font-semibold text-ink">{pctSmart(usr[hover])}</span>
          </div>
          <div className="num pl-4 text-[11.5px] text-ink-3">
            {int(hp.userBad)} of {int(hp.userTotal)} payments
          </div>
          <div className="mt-1.5 flex items-center gap-2 text-[12.5px]">
            <span className="h-0.5 w-2 bg-[var(--chart-raw)]" />
            <span className="text-ink-2">Dashboard counted</span>
            <span className="num ml-auto font-semibold text-ink">{pctSmart(raw[hover])}</span>
          </div>
          <div className="num pl-4 text-[11.5px] text-ink-3">
            {int(hp.rawBad)} of {int(hp.rawTotal)} attempts
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------------- sparkline ---------------- */
export function Sparkline({ values, tone = "accent", w = 96, h = 28 }: { values: number[]; tone?: "accent" | "crit" | "ink"; w?: number; h?: number }) {
  const gid = useId().replace(/:/g, "");
  if (!values.length) return null;
  const max = Math.max(...values) || 1;
  const min = Math.min(...values);
  const span = max - min || max || 1;
  const pts = values.map((v, i) => [(i / Math.max(1, values.length - 1)) * w, h - 3 - ((v - min) / span) * (h - 6)] as const);
  const d = pts.map(([px, py], i) => `${i ? "L" : "M"}${px.toFixed(1)},${py.toFixed(1)}`).join("");
  const c = tone === "crit" ? "var(--crit)" : tone === "ink" ? "var(--ink-3)" : "var(--accent)";
  return (
    <svg width={w} height={h} aria-hidden="true">
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={c} stopOpacity="0.22" />
          <stop offset="1" stopColor={c} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${d}L${w},${h}L0,${h}Z`} fill={`url(#${gid})`} />
      <path d={d} fill="none" stroke={c} strokeWidth="1.6" strokeLinejoin="round" />
      <circle cx={pts[pts.length - 1][0]} cy={pts[pts.length - 1][1]} r="2.5" fill={c} />
    </svg>
  );
}

/* ---------------- live budget ---------------- */
/** Ticks the remaining budget down at the current consumption rate (projection, labelled as such). */
export function LiveBudget({ remaining, burnRate, windowDays }: { remaining: number; burnRate: number; windowDays: number }) {
  const [now, setNow] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setNow((n) => n + 1), 100);
    return () => clearInterval(id);
  }, []);
  // Budget fraction consumed per second at this burn = burn / (windowDays * 86400).
  const perSec = burnRate / (windowDays * 86400);
  const v = Math.max(0, remaining - perSec * (now / 10));
  const s = (v * 100).toFixed(4);
  const [a, b] = s.split(".");
  return (
    <span className="num">
      {a}
      <span className="text-ink-3">.{b}</span>
      <span className="text-[0.55em] text-ink-3">%</span>
    </span>
  );
}
