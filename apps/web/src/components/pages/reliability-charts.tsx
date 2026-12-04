"use client";

// Reliability charts: the 72 h R8 timeline (log scale, both SLIs, alert lanes, gap and reset annotated),
// the per-minute early-warning view, and the post-fix retry storm. One y-scale per panel, never two.

import { useId, useState } from "react";
import { useWidth } from "@/components/charts";
import { hhmm, int, pctSmart } from "@/lib/format";

const H6 = 6 * 3600_000;
const dayLabel = (ms: number) => new Date(ms + H6).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const pctTick = (v: number) => (v >= 0.01 ? `${+(v * 100).toFixed(0)}%` : `${+(v * 100).toFixed(3)}%`);
const fmtBad = (v: number | null) => (v === null ? "no data" : pctSmart(v));

type Tone = "crit" | "warn" | "info" | "mute" | "violet";
const TONE: Record<Tone, string> = { crit: "var(--crit)", warn: "var(--warn)", info: "var(--info)", mute: "var(--ink-4)", violet: "var(--violet)" };

function pathOf(xs: number[], ys: (number | null)[]) {
  let d = "";
  let pen = false;
  ys.forEach((v, i) => {
    if (v === null) {
      pen = false;
      return;
    }
    d += `${pen ? "L" : "M"}${xs[i].toFixed(1)},${v.toFixed(1)}`;
    pen = true;
  });
  return d;
}

function Tip({ left, top, children, w = 236 }: { left: number; top: number; children: React.ReactNode; w?: number }) {
  return (
    <div className="pointer-events-none absolute z-10 rounded-xl bg-surface p-3 shadow-pop" style={{ left, top, width: w }}>
      {children}
    </div>
  );
}

function TipRow({ swatch, label, value }: { swatch: React.ReactNode; label: string; value: string }) {
  return (
    <div className="mt-1.5 flex items-center gap-2 text-[12.5px]">
      {swatch}
      <span className="text-ink-2">{label}</span>
      <span className="num ml-auto font-semibold text-ink">{value}</span>
    </div>
  );
}

const Dot = ({ c }: { c: string }) => <span className="h-2 w-2 flex-none rounded-full" style={{ background: c }} />;

/* ------------------------------------------------------------------ */
/* R8: 72 hours                                                        */
/* ------------------------------------------------------------------ */

export interface R8TimelineProps {
  points: { t: number; av: number | null; lat: number | null }[];
  lanes: { id: string; label: string; sub: string; tone: Tone; intervals: { fromMs: number; toMs: number; open: boolean; peakBurn: number | null }[] }[];
  gaps: { fromMs: number; toMs: number; minutes: number }[];
  resets: { atMs: number; minute: number }[];
  startMs: number;
  endMs: number;
  stepMin: number;
  avAllowed: number;
  latAllowed: number;
  latThresholdMs: number;
}

export function R8Timeline(p: R8TimelineProps) {
  const [ref, width] = useWidth<HTMLDivElement>(944);
  const [hover, setHover] = useState<number | null>(null);
  const gid = useId().replace(/:/g, "");

  const pad = { l: 136, r: 18, t: 34 };
  const plotH = 230;
  const axisH = 26;
  const laneH = 30;
  const lanesTop = pad.t + plotH + axisH + 10;
  const height = lanesTop + p.lanes.length * laneH + 6;
  const iw = Math.max(200, width - pad.l - pad.r);
  const x = (t: number) => pad.l + ((t - p.startMs) / (p.endMs - p.startMs)) * iw;
  const lo = 3e-5;
  const hi = 0.6;
  const L = (v: number) => Math.log10(Math.max(lo, Math.min(hi, v)));
  const y = (v: number) => pad.t + plotH * (1 - (L(v) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo)));

  const stepMs = p.stepMin * 60_000;
  const xs = p.points.map((pt) => x(pt.t - stepMs / 2));
  const avY = p.points.map((pt) => (pt.av === null ? null : y(pt.av)));
  const latY = p.points.map((pt) => (pt.lat === null ? null : y(pt.lat)));

  const yticks = [1e-4, 1e-3, 1e-2, 1e-1];
  const xticks: number[] = [];
  for (let t = Math.ceil((p.startMs + H6) / (12 * 3600_000)) * 12 * 3600_000 - H6; t <= p.endMs; t += 12 * 3600_000) xticks.push(t);

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const t = p.startMs + ((e.clientX - r.left - pad.l) / iw) * (p.endMs - p.startMs);
    if (t < p.startMs || t > p.endMs) return setHover(null);
    setHover(Math.min(p.points.length - 1, Math.max(0, Math.floor((t - p.startMs) / stepMs))));
  };
  const hp = hover !== null ? p.points[hover] : null;
  const activeLanes = hp ? p.lanes.filter((l) => l.intervals.some((i) => hp.t > i.fromMs && hp.t - stepMs < i.toMs)) : [];
  const lastLane = p.lanes.length - 1;

  return (
    <div ref={ref} className="relative w-full select-none">
      <svg width={width} height={height} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label="72 hours of availability and latency SLIs with alert lanes">
        <defs>
          <pattern id={`${gid}-hatch`} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="5" stroke="var(--ink-4)" strokeWidth="1.2" />
          </pattern>
        </defs>

        {/* grid */}
        {yticks.map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={pad.l + iw} y1={y(v)} y2={y(v)} stroke="var(--chart-grid)" />
            <text x={pad.l - 10} y={y(v) + 3.5} textAnchor="end" className="num fill-ink-4 text-[10.5px]">
              {pctTick(v)}
            </text>
          </g>
        ))}
        <text x={pad.l - 10} y={pad.t - 14} textAnchor="end" className="fill-ink-4 text-[10.5px]">
          bad share (log)
        </text>
        {xticks.map((t) => {
          const midnight = Math.round(((t + H6) % 86_400_000) / 3600_000) === 0;
          return (
            <g key={t}>
              <line x1={x(t)} x2={x(t)} y1={pad.t} y2={height - 4} stroke="var(--chart-grid)" strokeDasharray={midnight ? undefined : "2 4"} />
              <text x={x(t)} y={pad.t + plotH + 17} textAnchor="middle" className={`num text-[10.5px] ${midnight ? "fill-ink-3 font-semibold" : "fill-ink-4"}`}>
                {midnight ? dayLabel(t) : hhmm(t)}
              </text>
            </g>
          );
        })}

        {/* scrape gaps: hatched, full height, never drawn as zero */}
        {p.gaps.map((g) => {
          const gx = x(g.fromMs);
          const gw = Math.max(7, x(g.toMs + 60_000) - gx);
          return (
            <g key={g.fromMs}>
              <rect x={gx - (gw - (x(g.toMs + 60_000) - gx)) / 2} y={pad.t} width={gw} height={plotH} fill={`url(#${gid}-hatch)`} opacity="0.7" />
              <text x={gx + gw / 2} y={pad.t - 8} textAnchor="middle" className="fill-ink-3 text-[10.5px] font-semibold">
                scrape gap · {g.minutes} min no data
              </text>
            </g>
          );
        })}
        {/* counter resets */}
        {p.resets.map((r) => (
          <g key={r.minute}>
            <line x1={x(r.atMs)} x2={x(r.atMs)} y1={pad.t - 2} y2={pad.t + plotH} stroke="var(--warn)" strokeWidth="1.4" strokeDasharray="3 3" />
            <text x={x(r.atMs)} y={pad.t - 8} textAnchor="middle" className="fill-ink-3 text-[10.5px] font-semibold">
              counter reset · min {r.minute}
            </text>
          </g>
        ))}

        {/* objective lines */}
        <line x1={pad.l} x2={pad.l + iw} y1={y(p.avAllowed)} y2={y(p.avAllowed)} stroke="var(--accent)" strokeDasharray="4 4" strokeWidth="1.2" opacity="0.9" />
        <text x={pad.l + 6} y={y(p.avAllowed) - 5} className="fill-ink-3 text-[10.5px]">
          availability allows {pctSmart(p.avAllowed)}
        </text>
        <line x1={pad.l} x2={pad.l + iw} y1={y(p.latAllowed)} y2={y(p.latAllowed)} stroke="var(--info)" strokeDasharray="4 4" strokeWidth="1.2" opacity="0.9" />
        <text x={pad.l + 6} y={y(p.latAllowed) - 5} className="fill-ink-3 text-[10.5px]">
          latency allows {pctSmart(p.latAllowed)} over {p.latThresholdMs} ms
        </text>

        <path d={pathOf(xs, latY)} fill="none" stroke="var(--info)" strokeWidth="1.6" strokeLinejoin="round" opacity="0.9" />
        <path d={pathOf(xs, avY)} fill="none" stroke="var(--accent)" strokeWidth="1.4" strokeLinejoin="round" opacity="0.9" />

        {/* lanes */}
        <text x={0} y={lanesTop - 2} className="fill-ink-4 text-[10.5px] font-semibold uppercase tracking-[0.06em]">
          Alerts
        </text>
        {p.lanes.map((l, k) => {
          const cy = lanesTop + k * laneH + laneH / 2 + 4;
          return (
            <g key={l.id}>
              {k < lastLane && <line x1={0} x2={pad.l + iw} y1={cy + laneH / 2} y2={cy + laneH / 2} stroke="var(--line-2)" />}
              <text x={0} y={cy - 2} className="fill-ink-2 text-[11.5px] font-semibold">
                {l.label}
              </text>
              <text x={0} y={cy + 11} className="fill-ink-4 text-[10px]">
                {l.sub}
              </text>
              <line x1={pad.l} x2={pad.l + iw} y1={cy} y2={cy} stroke="var(--line)" strokeWidth="1" />
              {l.intervals.length === 0 ? (
                <text x={pad.l + 6} y={cy - 5} className="fill-ink-4 text-[10.5px]">
                  never fired
                </text>
              ) : (
                l.intervals.map((iv) => {
                  const x0 = x(iv.fromMs);
                  const w = Math.max(5, x(iv.toMs) - x0);
                  return <rect key={iv.fromMs} x={Math.min(x0, pad.l + iw - w)} y={cy - 5} width={w} height={10} rx={3} fill={TONE[l.tone]} />;
                })
              )}
            </g>
          );
        })}

        {hp && hover !== null && (
          <g>
            <line x1={xs[hover]} x2={xs[hover]} y1={pad.t} y2={height - 4} stroke="var(--ink-3)" strokeWidth="1" />
            {avY[hover] !== null && <circle cx={xs[hover]} cy={avY[hover]!} r="4.5" fill="var(--accent)" stroke="var(--surface)" strokeWidth="2" />}
            {latY[hover] !== null && <circle cx={xs[hover]} cy={latY[hover]!} r="4.5" fill="var(--info)" stroke="var(--surface)" strokeWidth="2" />}
          </g>
        )}
      </svg>
      {hp && hover !== null && (
        <Tip left={xs[hover] > width - 270 ? xs[hover] - 250 : xs[hover] + 14} top={pad.t + 8}>
          <div className="num text-[11.5px] font-semibold text-ink-3">
            {dayLabel(hp.t - stepMs)} {hhmm(hp.t - stepMs)}–{hhmm(hp.t)} <span className="font-normal">+06:00</span>
          </div>
          <TipRow swatch={<Dot c="var(--accent)" />} label="Failed requests" value={fmtBad(hp.av)} />
          <TipRow swatch={<Dot c="var(--info)" />} label={`Slower than ${p.latThresholdMs} ms`} value={fmtBad(hp.lat)} />
          {activeLanes.length > 0 && (
            <div className="mt-2 border-t border-line pt-2 text-[11.5px] text-ink-2">
              {activeLanes.map((l) => (
                <div key={l.id} className="flex items-center gap-1.5">
                  <span className="h-1.5 w-3 rounded-sm" style={{ background: TONE[l.tone] }} />
                  {l.label}
                </div>
              ))}
            </div>
          )}
        </Tip>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* R8: per-minute early warning                                        */
/* ------------------------------------------------------------------ */

export function EarlyWarningChart({
  minutes,
  latOnsetMs,
  avOnsetMs,
  latThresholdMs,
}: {
  minutes: { t: number; err: number | null; slow: number | null }[];
  latOnsetMs: number | null;
  avOnsetMs: number | null;
  latThresholdMs: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>(470);
  const [hover, setHover] = useState<number | null>(null);
  const height = 250;
  const pad = { l: 44, r: 14, t: 40, b: 26 };
  const iw = Math.max(160, width - pad.l - pad.r);
  const ih = height - pad.t - pad.b;
  if (minutes.length === 0) return null;
  const t0 = minutes[0].t;
  const t1 = minutes[minutes.length - 1].t + 60_000;
  const x = (t: number) => pad.l + ((t - t0) / (t1 - t0)) * iw;
  const peak = Math.max(0.01, ...minutes.map((m) => Math.max(m.err ?? 0, m.slow ?? 0)));
  const steps = [0.02, 0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.75, 1];
  const max = steps.find((s) => s >= peak * 1.1) ?? 1;
  const y = (v: number) => pad.t + ih - (v / max) * ih;
  const xs = minutes.map((m) => x(m.t + 30_000));
  const errY = minutes.map((m) => (m.err === null ? null : y(m.err)));
  const slowY = minutes.map((m) => (m.slow === null ? null : y(m.slow)));
  const xticks = minutes.filter((m) => Math.round(m.t / 60_000) % 10 === 0).map((m) => m.t);

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const t = t0 + ((e.clientX - r.left - pad.l) / iw) * (t1 - t0);
    if (t < t0 || t > t1) return setHover(null);
    setHover(Math.min(minutes.length - 1, Math.max(0, Math.floor((t - t0) / 60_000))));
  };
  const hm = hover !== null ? minutes[hover] : null;

  return (
    <div ref={ref} className="relative w-full select-none">
      <svg width={width} height={height} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label="Per-minute latency and error share before the first failing minute">
        {[0, max / 2, max].map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={pad.l + iw} y1={y(v)} y2={y(v)} stroke="var(--chart-grid)" />
            <text x={pad.l - 8} y={y(v) + 3.5} textAnchor="end" className="num fill-ink-4 text-[10.5px]">
              {+(v * 100).toFixed(0)}%
            </text>
          </g>
        ))}
        {xticks.map((t) => (
          <text key={t} x={x(t)} y={height - 8} textAnchor="middle" className="num fill-ink-4 text-[10.5px]">
            {hhmm(t)}
          </text>
        ))}
        {latOnsetMs !== null && avOnsetMs !== null && avOnsetMs > latOnsetMs && (
          <g>
            <rect x={x(latOnsetMs)} y={pad.t} width={x(avOnsetMs) - x(latOnsetMs)} height={ih} fill="var(--info)" opacity="0.08" />
            <text x={(x(latOnsetMs) + x(avOnsetMs)) / 2} y={pad.t + 14} textAnchor="middle" className="fill-ink-2 text-[10.5px] font-semibold">
              {Math.round((avOnsetMs - latOnsetMs) / 60_000)} min warning
            </text>
          </g>
        )}
        {latOnsetMs !== null && (
          <g>
            <line x1={x(latOnsetMs)} x2={x(latOnsetMs)} y1={pad.t - 22} y2={pad.t + ih} stroke="var(--info)" strokeWidth="1.2" strokeDasharray="3 3" />
            <text x={x(latOnsetMs) - 5} y={pad.t - 26} textAnchor="end" className="fill-ink-2 text-[10.5px] font-semibold">
              latency degrades · {hhmm(latOnsetMs)}
            </text>
          </g>
        )}
        {avOnsetMs !== null && (
          <g>
            <line x1={x(avOnsetMs)} x2={x(avOnsetMs)} y1={pad.t - 8} y2={pad.t + ih} stroke="var(--crit)" strokeWidth="1.2" strokeDasharray="3 3" />
            <text x={x(avOnsetMs) + 5} y={pad.t - 10} className="fill-ink-2 text-[10.5px] font-semibold">
              first failing minute · {hhmm(avOnsetMs)}
            </text>
          </g>
        )}
        <path d={pathOf(xs, slowY)} fill="none" stroke="var(--info)" strokeWidth="2" strokeLinejoin="round" />
        <path d={pathOf(xs, errY)} fill="none" stroke="var(--crit)" strokeWidth="2" strokeLinejoin="round" />
        {hm && hover !== null && (
          <g>
            <line x1={xs[hover]} x2={xs[hover]} y1={pad.t} y2={pad.t + ih} stroke="var(--ink-3)" />
            {slowY[hover] !== null && <circle cx={xs[hover]} cy={slowY[hover]!} r="4.5" fill="var(--info)" stroke="var(--surface)" strokeWidth="2" />}
            {errY[hover] !== null && <circle cx={xs[hover]} cy={errY[hover]!} r="4.5" fill="var(--crit)" stroke="var(--surface)" strokeWidth="2" />}
          </g>
        )}
      </svg>
      {hm && hover !== null && (
        <Tip left={xs[hover] > width - 250 ? xs[hover] - 232 : xs[hover] + 12} top={pad.t} w={218}>
          <div className="num text-[11.5px] font-semibold text-ink-3">
            {hhmm(hm.t)} <span className="font-normal">+06:00 · one minute</span>
          </div>
          <TipRow swatch={<Dot c="var(--info)" />} label={`Over ${latThresholdMs} ms`} value={fmtBad(hm.slow)} />
          <TipRow swatch={<Dot c="var(--crit)" />} label="Failed" value={fmtBad(hm.err)} />
        </Tip>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* M: the retry storm after the fix                                    */
/* ------------------------------------------------------------------ */

export function StormChart({
  chart,
  appliedAtMs,
  objective,
}: {
  chart: { from: number; t: number; errorRate: number; users: number; attempts: number; retries: number }[];
  appliedAtMs: number;
  objective: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>(944);
  const [hover, setHover] = useState<number | null>(null);
  const pad = { l: 52, r: 14, t: 34 };
  const topH = 150;
  const gap = 44;
  const botH = 96;
  const height = pad.t + topH + gap + botH + 26;
  const iw = Math.max(160, width - pad.l - pad.r);
  if (chart.length === 0) return null;
  const t0 = chart[0].from;
  const t1 = chart[chart.length - 1].t;
  const x = (t: number) => pad.l + ((t - t0) / (t1 - t0)) * iw;
  const maxErr = Math.max(0.02, ...chart.map((c) => c.errorRate));
  const errMax = [0.05, 0.1, 0.2, 0.25, 0.3, 0.4, 0.5, 1].find((s) => s >= maxErr * 1.1) ?? 1;
  const yE = (v: number) => pad.t + topH - (v / errMax) * topH;
  const botTop = pad.t + topH + gap;
  const maxAtt = Math.max(1, ...chart.map((c) => c.attempts));
  const attMax = Math.ceil((maxAtt * 1.1) / 500) * 500;
  const yA = (v: number) => botTop + botH - (v / attMax) * botH;
  const xs = chart.map((c) => x((c.from + c.t) / 2));
  const bw = Math.max(4, iw / chart.length - 3);
  const allowed = 1 - objective;
  const xticks = chart.filter((c) => Math.round((c.from - t0) / 1000) % 60 === 0).map((c) => c.from);

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const t = t0 + ((e.clientX - r.left - pad.l) / iw) * (t1 - t0);
    if (t < t0 || t > t1) return setHover(null);
    setHover(Math.min(chart.length - 1, Math.max(0, chart.findIndex((c) => t >= c.from && t < c.t))));
  };
  const hc = hover !== null && hover >= 0 ? chart[hover] : null;
  const fx = x(appliedAtMs);

  return (
    <div ref={ref} className="relative w-full select-none">
      <svg width={width} height={height} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label="User-visible error rate and attempts per 10 seconds, before and after the revert">
        {/* after the fix */}
        <rect x={fx} y={pad.t} width={pad.l + iw - fx} height={topH + gap + botH} fill="var(--crit)" opacity="0.05" />
        <line x1={fx} x2={fx} y1={pad.t - 20} y2={botTop + botH} stroke="var(--accent)" strokeWidth="1.6" />
        <text x={fx + 6} y={pad.t - 22} className="fill-ink-2 text-[10.5px] font-semibold">
          revert synced · {hhmm(appliedAtMs)} · cause removed
        </text>
        <text x={pad.l + iw - 4} y={pad.t + 14} textAnchor="end" className="fill-ink-3 text-[10.5px] font-semibold">
          symptom persists
        </text>

        {/* top: user-visible error rate */}
        <text x={pad.l - 8} y={pad.t - 22} textAnchor="end" className="fill-ink-4 text-[10.5px]">
          users
        </text>
        {[0, errMax / 2, errMax].map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={pad.l + iw} y1={yE(v)} y2={yE(v)} stroke="var(--chart-grid)" />
            <text x={pad.l - 8} y={yE(v) + 3.5} textAnchor="end" className="num fill-ink-4 text-[10.5px]">
              {+(v * 100).toFixed(0)}%
            </text>
          </g>
        ))}
        <line x1={pad.l} x2={pad.l + iw} y1={yE(allowed)} y2={yE(allowed)} stroke="var(--accent)" strokeDasharray="4 4" />
        <text x={pad.l + 6} y={yE(allowed) - 5} className="fill-ink-3 text-[10.5px]">
          objective allows {pctSmart(allowed)}
        </text>
        <path d={pathOf(xs, chart.map((c) => yE(c.errorRate)))} fill="none" stroke="var(--crit)" strokeWidth="2" strokeLinejoin="round" />
        {chart.map((c, i) => (
          <circle key={c.t} cx={xs[i]} cy={yE(c.errorRate)} r={hover === i ? 4.5 : 2.5} fill="var(--crit)" stroke="var(--surface)" strokeWidth={hover === i ? 2 : 1} />
        ))}

        {/* bottom: attempts per 10 s (first attempts + retries), its own scale */}
        <text x={pad.l - 8} y={botTop - 10} textAnchor="end" className="fill-ink-4 text-[10.5px]">
          attempts
        </text>
        {[0, attMax].map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={pad.l + iw} y1={yA(v)} y2={yA(v)} stroke="var(--chart-grid)" />
            <text x={pad.l - 8} y={yA(v) + 3.5} textAnchor="end" className="num fill-ink-4 text-[10.5px]">
              {int(v)}
            </text>
          </g>
        ))}
        {chart.map((c, i) => {
          const first = c.attempts - c.retries;
          const bx = xs[i] - bw / 2;
          return (
            <g key={c.t} opacity={hover === null || hover === i ? 1 : 0.55}>
              <rect x={bx} y={yA(first)} width={bw} height={Math.max(0, botTop + botH - yA(first))} rx={2} fill="var(--chart-raw)" />
              {c.retries > 0 && <rect x={bx} y={yA(c.attempts)} width={bw} height={Math.max(0, yA(first) - yA(c.attempts) - 2)} rx={2} fill="var(--warn)" />}
            </g>
          );
        })}
        {xticks.map((t) => (
          <text key={t} x={x(t)} y={height - 8} textAnchor="middle" className="num fill-ink-4 text-[10.5px]">
            {new Date(t + H6).toISOString().slice(11, 19)}
          </text>
        ))}
        {hc && hover !== null && <line x1={xs[hover]} x2={xs[hover]} y1={pad.t} y2={botTop + botH} stroke="var(--ink-3)" />}
      </svg>
      {hc && hover !== null && (
        <Tip left={xs[hover] > width - 260 ? xs[hover] - 244 : xs[hover] + 12} top={pad.t + 16} w={230}>
          <div className="num text-[11.5px] font-semibold text-ink-3">
            {new Date(hc.from + H6).toISOString().slice(11, 19)}–{new Date(hc.t + H6).toISOString().slice(14, 19)}{" "}
            <span className="font-normal">{hc.from >= appliedAtMs ? "after the fix" : "before the fix"}</span>
          </div>
          <TipRow swatch={<Dot c="var(--crit)" />} label="Users failed" value={pctSmart(hc.errorRate)} />
          <TipRow swatch={<Dot c="var(--chart-raw)" />} label="First attempts" value={int(hc.attempts - hc.retries)} />
          <TipRow swatch={<Dot c="var(--warn)" />} label="Retries" value={int(hc.retries)} />
        </Tip>
      )}
    </div>
  );
}
