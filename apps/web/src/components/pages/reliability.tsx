// Shared furniture for the Reliability workspace: tab bar, two-tone section heads with a one-line
// "what this proves", KPI strips, callouts and skeletons. Server-rendered.

import Link from "next/link";
import { Sk } from "./frame";

export const RELIABILITY_TABS = [
  { id: "slo", label: "72-hour SLO", tag: "R8" },
  { id: "storm", label: "Retry storm", tag: "M" },
  { id: "gray", label: "Gray failure", tag: "N" },
  { id: "alerts", label: "Alert storm", tag: "O" },
  { id: "review", label: "Review & calibration", tag: "R14" },
] as const;
export type ReliabilityTab = (typeof RELIABILITY_TABS)[number]["id"];

export function ReliabilityTabs({ tab, hrefFor }: { tab: ReliabilityTab; hrefFor: (t: ReliabilityTab) => string }) {
  return (
    <nav className="seg" aria-label="Reliability views">
      {RELIABILITY_TABS.map((t) => (
        <Link key={t.id} href={hrefFor(t.id)} scroll={false} data-on={tab === t.id} aria-current={tab === t.id ? "page" : undefined}>
          {t.label}
          <span className="mono text-[10.5px] text-ink-4">{t.tag}</span>
        </Link>
      ))}
    </nav>
  );
}

export function SectionHead({
  id,
  title,
  muted,
  proves,
  aside,
  size = "lg",
}: {
  id?: string;
  title: string;
  muted: string;
  proves: React.ReactNode;
  aside?: React.ReactNode;
  size?: "lg" | "md";
}) {
  return (
    <div className="flex items-end justify-between gap-6">
      <div className="min-w-0 max-w-[780px]">
        <h2 id={id} className={`display text-ink ${size === "lg" ? "text-[26px]" : "text-[20px]"}`}>
          {title} <span className="muted">{muted}</span>
        </h2>
        <p className="mt-2 text-[13.5px] leading-relaxed text-ink-2">
          <span className="font-semibold text-ink">What this proves: </span>
          {proves}
        </p>
      </div>
      {aside && <div className="flex flex-none items-center gap-2 pb-0.5">{aside}</div>}
    </div>
  );
}

export type Tone = "ok" | "warn" | "crit" | "info" | "mute";
const TONE_TEXT: Record<Tone, string> = {
  ok: "text-accent-ink",
  warn: "text-warn-ink",
  crit: "text-crit-ink",
  info: "text-info-ink",
  mute: "text-ink",
};
const TONE_PILL: Record<Tone, string> = { ok: "pill-ok", warn: "pill-warn", crit: "pill-crit", info: "pill-info", mute: "pill-mute" };

export function KpiStrip({ children, cols = 4 }: { children: React.ReactNode; cols?: number }) {
  return (
    <div className="card rise grid divide-x divide-line" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
      {children}
    </div>
  );
}

export function Kpi({
  label,
  value,
  unit,
  tone = "mute",
  badge,
  sub,
  children,
}: {
  label: string;
  value: string;
  unit?: string;
  tone?: Tone;
  badge?: { text: string; tone: Tone } | null;
  sub?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className="min-w-0 px-5 py-4">
      <div className="flex items-center justify-between gap-2">
        <span className="label truncate">{label}</span>
        {badge && (
          <span className={`pill ${TONE_PILL[badge.tone]} !h-[20px] !text-[10.5px]`}>
            <span className="dot" /> {badge.text}
          </span>
        )}
      </div>
      <div className={`num mt-2 text-[26px] font-semibold leading-none tracking-[-0.03em] ${TONE_TEXT[tone]}`}>
        {value}
        {unit && <span className="ml-1 text-[13px] font-medium tracking-normal text-ink-3">{unit}</span>}
      </div>
      {sub && <div className="mt-2 text-[12px] leading-snug text-ink-3">{sub}</div>}
      {children}
    </div>
  );
}

export function Pill({ tone, children, dot = false }: { tone: Tone; children: React.ReactNode; dot?: boolean }) {
  return (
    <span className={`pill ${TONE_PILL[tone]}`}>
      {dot && <span className="dot" />}
      {children}
    </span>
  );
}

/** Thin progress meter for budgets and shares (value 0..1). */
export function Meter({ value, tone = "ok", className = "" }: { value: number; tone?: Tone; className?: string }) {
  const bg = tone === "crit" ? "bg-crit" : tone === "warn" ? "bg-warn" : tone === "info" ? "bg-info" : "bg-accent";
  return (
    <div className={`h-1.5 w-full overflow-hidden rounded-full bg-surface-3 ${className}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value * 100)}>
      <div className={`h-full rounded-full ${bg}`} style={{ width: `${Math.max(value > 0 ? 1.5 : 0, Math.min(100, value * 100))}%` }} />
    </div>
  );
}

export function CardHead({ title, sub, aside, id }: { title: string; sub?: React.ReactNode; aside?: React.ReactNode; id?: string }) {
  return (
    <div className="card-hd">
      <div className="min-w-0">
        <h3 id={id} className="card-title">
          {title}
        </h3>
        {sub && <div className="card-sub mt-0.5">{sub}</div>}
      </div>
      {aside && <div className="flex flex-none items-center gap-2">{aside}</div>}
    </div>
  );
}

/** Swatch + text legend item; identity is never carried by color alone. */
export function LegendItem({ swatch, children }: { swatch: React.ReactNode; children: React.ReactNode }) {
  return (
    <span className="flex items-center gap-1.5 text-[11.5px] text-ink-3">
      {swatch}
      {children}
    </span>
  );
}

export const LineSwatch = ({ c, dashed = false }: { c: string; dashed?: boolean }) => (
  <svg width="18" height="8" aria-hidden="true">
    <line x1="1" x2="17" y1="4" y2="4" stroke={c} strokeWidth="2" strokeDasharray={dashed ? "3 3" : undefined} />
  </svg>
);
export const BoxSwatch = ({ c }: { c: string }) => <span className="h-2.5 w-2.5 flex-none rounded-[3px]" style={{ background: c }} aria-hidden="true" />;

/** Plain-words explanation from the engine, in a quiet box. */
export function EngineSays({ children, label = "In the engine's words" }: { children: React.ReactNode; label?: string }) {
  return (
    <div className="rounded-lg bg-surface-2 px-3.5 py-2.5 shadow-[inset_0_0_0_1px_var(--line)]">
      <div className="label">{label}</div>
      <div className="mt-1 text-[12.5px] leading-relaxed text-ink-2">{children}</div>
    </div>
  );
}

/* ---------------- skeleton ---------------- */

export function ReliabilitySkeleton() {
  return (
    <div className="mt-8 flex flex-col gap-6" aria-busy="true" aria-label="Loading">
      <div>
        <Sk w={420} h={26} />
        <Sk w={640} h={13} className="mt-3" />
      </div>
      <div className="card grid grid-cols-4 divide-x divide-line">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="px-5 py-4">
            <Sk w={110} h={11} />
            <Sk w={120} h={26} className="mt-3" />
            <Sk w="85%" h={11} className="mt-3" />
          </div>
        ))}
      </div>
      <div className="card p-5">
        <Sk w={260} h={14} />
        <Sk w={420} h={11} className="mt-2" />
        <Sk w="100%" h={300} className="mt-5" />
      </div>
      <div className="grid grid-cols-2 gap-6">
        <div className="card h-[280px] p-5">
          <Sk w={200} h={14} />
          <Sk w="100%" h={200} className="mt-5" />
        </div>
        <div className="card h-[280px] p-5">
          <Sk w={200} h={14} />
          {[0, 1, 2, 3, 4].map((i) => (
            <Sk key={i} w="100%" h={20} className="mt-4" />
          ))}
        </div>
      </div>
    </div>
  );
}
