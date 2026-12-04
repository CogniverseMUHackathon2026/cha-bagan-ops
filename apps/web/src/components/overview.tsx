// Overview building blocks (server-renderable: no state). Interactive charts live in charts.tsx.

import type { SloEvaluation } from "@ops/core";
import { burn, int, pctSmart } from "@/lib/format";

/* ---------------------------------------------------------------- */
/* Exclusion waterfall: from every attempt to what users actually felt */
/* ---------------------------------------------------------------- */
export function ExclusionWaterfall({ e }: { e: SloEvaluation }) {
  const total = e.raw.total || 1;
  // Each rule starts where the previous one ended: running total of what is still counted.
  const steps = e.exclusions.map((x, i) => {
    const start = e.raw.total - e.exclusions.slice(0, i).reduce((sum, p) => sum + p.removed, 0);
    return { ...x, start, end: start - x.removed };
  });
  const w = (n: number) => `${Math.max(0, (n / total) * 100)}%`;

  return (
    <div className="flex flex-col">
      <Row
        label="Every attempt the edge saw"
        hint="what a raw dashboard counts"
        value={int(e.raw.total)}
        rate={pctSmart(e.raw.errorRate)}
        rateTone="mute"
      >
        <div className="h-full rounded-[4px] bg-[var(--chart-raw)]/70" style={{ width: "100%" }} />
      </Row>
      {steps.map((s) =>
        s.removed === 0 ? (
          <div key={s.ruleId} className="flex items-center gap-2 border-t border-line-2 py-2 text-[12.5px]">
            <span className="h-1.5 w-1.5 rounded-full bg-ink-4" />
            <span className="text-ink-3">{s.label}</span>
            <span className="ml-auto text-[11.5px] text-ink-4">nothing matched</span>
            <span className="num w-[88px] pl-4 text-right text-ink-4">0</span>
          </div>
        ) : (
        <Row
          key={s.ruleId}
          label={s.label}
          hint={s.removed ? s.reason : "nothing matched in this window"}
          value={s.removed ? `−${int(s.removed)}` : "0"}
          rate={s.removed ? `without it ${pctSmart(s.errorRateWithout)}` : ""}
          rateTone={s.removed ? "warn" : "mute"}
          dim={!s.removed}
        >
          <div className="absolute inset-y-0 left-0 rounded-[4px] bg-surface-3" style={{ width: w(s.start) }} />
          {s.removed > 0 && (
            <div
              className="absolute inset-y-0 rounded-[4px] bg-[repeating-linear-gradient(135deg,var(--warn)_0_2px,transparent_2px_6px)] opacity-80 ring-1 ring-[var(--warn)]/40"
              style={{ left: w(s.end), width: w(s.removed) }}
            />
          )}
        </Row>
      ))}
      <Row
        label="Requests users actually made"
        hint="retries collapsed into one request"
        value={int(e.measured.total)}
        rate={pctSmart(e.measured.errorRate)}
        rateTone={e.decision === "page" ? "crit" : "ok"}
        strong
      >
        <div className="absolute inset-y-0 left-0 rounded-[4px] bg-accent" style={{ width: w(e.measured.total) }} />
        <div
          className="absolute inset-y-0 left-0 rounded-l-[4px] bg-crit"
          style={{ width: w(e.measured.bad), minWidth: e.measured.bad ? 2 : 0 }}
        />
      </Row>
    </div>
  );
}

function Row({
  label,
  hint,
  value,
  rate,
  rateTone,
  children,
  dim,
  strong,
}: {
  label: string;
  hint: string;
  value: string;
  rate: string;
  rateTone: "mute" | "warn" | "crit" | "ok";
  children: React.ReactNode;
  dim?: boolean;
  strong?: boolean;
}) {
  const tone = { mute: "text-ink-3", warn: "text-warn-ink", crit: "text-crit-ink", ok: "text-accent-ink" }[rateTone];
  return (
    <div className={`grid grid-cols-[minmax(0,1fr)_88px] items-center gap-x-4 border-t border-line-2 py-3 first:border-t-0 ${dim ? "opacity-55" : ""}`}>
      <div className="min-w-0">
        <div className="flex items-baseline gap-2">
          <span className={`truncate text-[13px] ${strong ? "font-semibold text-ink" : "font-medium text-ink"}`}>{label}</span>
          <span className={`num ml-auto flex-none text-[12px] font-semibold ${tone}`}>{rate}</span>
        </div>
        <div className="mt-0.5 truncate text-[12px] text-ink-3">{hint}</div>
        <div className="relative mt-2 h-2.5">{children}</div>
      </div>
      <div className={`num text-right text-[14px] ${strong ? "font-semibold text-ink" : "font-medium text-ink-2"}`}>{value}</div>
    </div>
  );
}

/* ---------------------------------------------------------------- */
/* Burn ladder: four windows pairs, log scale, threshold notch        */
/* ---------------------------------------------------------------- */
const LOG_MIN = Math.log10(0.1);
const LOG_MAX = Math.log10(1000);
const lx = (v: number) => `${((Math.log10(Math.max(0.1, Math.min(1000, v))) - LOG_MIN) / (LOG_MAX - LOG_MIN)) * 100}%`;
const win = (m: number) => (m >= 1440 ? `${m / 1440}d` : m >= 60 ? `${m / 60}h` : `${m}m`);

export function BurnLadder({ e }: { e: SloEvaluation }) {
  return (
    <div>
      <div className="grid grid-cols-[92px_1fr_64px] gap-x-4 pb-2 text-[11px] font-medium text-ink-4">
        <span>Tier · windows</span>
        <div className="relative h-3">
          {[0.1, 1, 10, 100, 1000].map((t) => (
            <span key={t} className="num absolute -translate-x-1/2" style={{ left: lx(t) }}>
              {t < 1 ? "0.1" : t}×
            </span>
          ))}
        </div>
        <span className="text-right">Decision</span>
      </div>
      {e.tiers.map((t) => (
        <div key={t.tier} className="grid grid-cols-[92px_1fr_64px] items-center gap-x-4 border-t border-line-2 py-3">
          <div>
            <div className="text-[13px] font-semibold text-ink">Tier {t.tier}</div>
            <div className="num text-[11.5px] text-ink-3">
              {win(t.long.minutes)} + {win(t.short.minutes)} · {t.threshold}×
            </div>
          </div>
          <div className="relative flex flex-col gap-1.5">
            <div className="absolute inset-y-[-6px] w-px bg-crit" style={{ left: lx(t.threshold) }} />
            {[t.long, t.short].map((w, i) => (
              <div key={i} className="relative h-2 rounded-full bg-surface-3">
                <div
                  className={`absolute inset-y-0 left-0 rounded-full ${w.burn >= t.threshold ? "bg-crit" : "bg-accent"} ${i ? "opacity-60" : ""}`}
                  style={{ width: lx(w.burn) }}
                />
                              </div>
            ))}
          </div>
          <div className="text-right">
            {t.fires ? (
              <span className="pill pill-crit">
                <span className="dot" /> {t.action}
              </span>
            ) : (
              <span className="pill pill-mute">quiet</span>
            )}
          </div>
        </div>
      ))}
      <div className="mt-1 rounded-lg bg-surface-2 px-3 py-2.5 text-[12px] leading-relaxed text-ink-2">
        A tier pages only when <b className="text-ink">both</b> its long and short window burn faster than the threshold, so a brief
        blip cannot page and a recovered service stops paging quickly. The 5-minute window alone reads{" "}
        <span className="num font-semibold text-ink">{burn(e.singleWindow.burn)}</span>
        {e.singleWindow.wouldFire ? " and would page by itself." : " and would not page by itself."}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- */
export function Stat({
  label,
  children,
  foot,
  aside,
}: {
  label: React.ReactNode;
  children: React.ReactNode;
  foot?: React.ReactNode;
  aside?: React.ReactNode;
}) {
  return (
    <div className="relative min-w-0 px-5 py-4">
      <div className="label flex items-center gap-1.5">{label}</div>
      <div className="mt-1.5 flex items-end justify-between gap-2">
        <div className="text-[26px] font-semibold leading-none tracking-[-0.03em] text-ink">{children}</div>
        {aside}
      </div>
      {foot && <div className="mt-2 text-[12px] leading-snug text-ink-3">{foot}</div>}
    </div>
  );
}
