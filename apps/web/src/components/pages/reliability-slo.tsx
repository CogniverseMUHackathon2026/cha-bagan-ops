// R8: the 72-hour SLO view — both SLIs over the full burn ladder, budget under both budgeting methods,
// data-quality rules (reset, gap, no-data, low-traffic guard), per-merchant SLIs, and the export.

import { AlertTriangle, CircleSlash, Database, RotateCcw, ShieldAlert, Store } from "lucide-react";
import { burn, dateLong, hhmm, int, minutes as fmtMin, pctSmart } from "@/lib/format";
import type { R8View, SliCard, TierRow } from "@/server/pages/reliability-compute";
import { CodeTabs } from "./reliability-export";
import { EarlyWarningChart, R8Timeline } from "./reliability-charts";
import { CardHead, EngineSays, Kpi, KpiStrip, LegendItem, LineSwatch, Meter, Pill, SectionHead, type Tone } from "./reliability";

const at = (ms: number) => `${dateLong(ms)}, ${hhmm(ms)}`;
const win = (m: number) => (m >= 60 ? `${m / 60}h` : `${m}m`);

const STATE: Record<TierRow["state"], { label: string; tone: Tone }> = {
  firing: { label: "firing", tone: "crit" },
  ok: { label: "quiet", tone: "ok" },
  no_data: { label: "no data", tone: "mute" },
  insufficient_traffic: { label: "guard holds", tone: "warn" },
};

function decisionBadge(s: SliCard): { text: string; tone: Tone } {
  const t = s.tiers.find((x) => x.state === "firing");
  if (s.decision === "page") return { text: `page · tier ${t?.tier ?? "?"}`, tone: "crit" };
  if (s.decision === "ticket") return { text: `ticket · tier ${t?.tier ?? "?"}`, tone: "warn" };
  if (s.decision === "no_data") return { text: "no data", tone: "mute" };
  return { text: "no tier firing", tone: "ok" };
}

export function R8Section({ v, policy }: { v: R8View; policy: string }) {
  const av = v.availability;
  const lat = v.latency;
  const avTop = av.tiers.find((t) => t.state === "firing") ?? av.tiers[0];
  const latTop = lat.tiers.find((t) => t.state === "firing") ?? lat.tiers[0];
  const b = v.budgets.configured;
  const ew = v.early;
  const days = Math.round(v.window.minutes / 1440);
  const surfaced = v.merchants.filter((m) => m.status === "surfaced");
  const guarded = v.merchants.filter((m) => m.status === "guarded");

  return (
    <div className="flex flex-col gap-6">
      <SectionHead
        title={`${days * 24} hours, minute by minute.`}
        muted="Every gap kept as a gap."
        proves={
          <>
            the {v.service} SLO is judged on real 1-hour to 3-day windows of cumulative counters. A counter reset never turns negative, a scrape gap is
            never read as zero errors, one merchant&apos;s outage surfaces even while the aggregate looks fine, and latency warns before the first 503.
          </>
        }
        aside={
          <span className="pill pill-mute mono !text-[11px]" title={`${v.file} · ${policy}`}>
            {int(v.window.minutes)} min · {v.routes} routes · {policy}
          </span>
        }
      />

      <KpiStrip>
        <Kpi
          label="Availability"
          value={avTop.longBurn === null ? "—" : burn(avTop.longBurn)}
          unit={`${win(avTop.longMin)} burn`}
          tone={av.decision === "page" ? "crit" : av.decision === "none" && (avTop.longBurn ?? 0) < 1 ? "ok" : "warn"}
          badge={decisionBadge(av)}
          sub={
            <>
              {win(avTop.shortMin)} window {avTop.shortBurn === null ? "—" : burn(avTop.shortBurn)} · pages at ≥ {avTop.threshold}× in both
            </>
          }
        />
        <Kpi
          label={`Latency ≤ ${v.latencyThresholdMs} ms`}
          value={latTop.longBurn === null ? "—" : burn(latTop.longBurn)}
          unit={`${win(latTop.longMin)} burn`}
          tone={lat.decision === "page" ? "crit" : lat.decision === "none" && (latTop.longBurn ?? 0) < 1 ? "ok" : "warn"}
          badge={decisionBadge(lat)}
          sub={
            <>
              objective {pctSmart(lat.objective)} of requests under {v.latencyThresholdMs} ms · {win(latTop.shortMin)} {latTop.shortBurn === null ? "—" : burn(latTop.shortBurn)}
            </>
          }
        />
        <Kpi label={`Error budget · ${b.method}`} value={pctSmart(b.consumedFraction)} unit="consumed" tone={b.consumedFraction > 0.5 ? "warn" : "mute"} sub={`${int(Math.round(b.consumed))} of ${int(Math.round(b.allowed))} ${b.unit} the ${v.windowDays}-day budget allows`}>
          <Meter value={b.consumedFraction} tone={b.consumedFraction > 0.5 ? "warn" : "ok"} className="mt-2.5" />
        </Kpi>
        <Kpi
          label="Early warning"
          value={ew.leadMinutes !== null && ew.leadMinutes > 0 ? `${ew.leadMinutes}` : "—"}
          unit={ew.leadMinutes !== null && ew.leadMinutes > 0 ? "min before the first 503" : undefined}
          tone="info"
          sub={
            ew.latencyOnsetMs !== null && ew.availabilityOnsetMs !== null ? (
              <>
                latency degraded {hhmm(ew.latencyOnsetMs)}, first failing minute {hhmm(ew.availabilityOnsetMs)}
              </>
            ) : (
              ew.explanation
            )
          }
        />
      </KpiStrip>

      {/* the 72 h timeline */}
      <section className="card rise overflow-hidden" aria-labelledby="r8-tl">
        <CardHead
          id="r8-tl"
          title={`${days * 24} hours of ${v.service} at the edge`}
          sub={`${v.stepMin}-minute share of bad requests for both SLIs, on a log scale so the healthy baseline and the outage are both readable. Lanes below show when each rule fired.`}
        />
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-5 pt-3">
          <LegendItem swatch={<LineSwatch c="var(--accent)" />}>failed requests (availability)</LegendItem>
          <LegendItem swatch={<LineSwatch c="var(--info)" />}>slower than {v.latencyThresholdMs} ms (latency)</LegendItem>
          <LegendItem
            swatch={
              <svg width="12" height="12" aria-hidden="true">
                <rect width="12" height="12" rx="2" fill="none" stroke="var(--ink-4)" />
                <path d="M0 12 L12 0 M-3 3 L3 -3 M9 15 L15 9" stroke="var(--ink-4)" />
              </svg>
            }
          >
            no data (never zero)
          </LegendItem>
          <LegendItem swatch={<LineSwatch c="var(--warn)" dashed />}>counter reset</LegendItem>
          <span className="ml-auto text-[11.5px] text-ink-4">
            {at(v.window.startMs)} → {at(v.window.endMs)} · +06:00
          </span>
        </div>
        <div className="px-5 pb-4 pt-2">
          <R8Timeline
            points={v.points}
            lanes={v.lanes}
            gaps={v.gaps}
            resets={v.resets}
            startMs={v.window.startMs}
            endMs={v.window.endMs}
            stepMin={v.stepMin}
            avAllowed={1 - v.objective}
            latAllowed={1 - v.latencyObjective}
            latThresholdMs={v.latencyThresholdMs}
          />
        </div>
      </section>

      <div className="grid grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] items-start gap-6">
        <section className="card rise overflow-hidden" aria-labelledby="r8-ew">
          <CardHead id="r8-ew" title="Latency moved first" sub="Per minute, straight from the counters: requests queue and slow down before any of them fail." />
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-5 pt-3">
            <LegendItem swatch={<LineSwatch c="var(--info)" />}>over {v.latencyThresholdMs} ms</LegendItem>
            <LegendItem swatch={<LineSwatch c="var(--crit)" />}>failed</LegendItem>
          </div>
          <div className="px-4 pb-2 pt-1">
            <EarlyWarningChart minutes={ew.minutes} latOnsetMs={ew.latencyOnsetMs} avOnsetMs={ew.availabilityOnsetMs} latThresholdMs={v.latencyThresholdMs} />
          </div>
          <div className="px-5 pb-5">
            <EngineSays>{ew.explanation}</EngineSays>
          </div>
        </section>

        <section className="card rise overflow-hidden" aria-labelledby="r8-ladder">
          <CardHead id="r8-ladder" title="The burn ladder at the end of the data" sub="Each tier needs its long AND short window over the threshold. All four run on real windows." />
          <LadderTable sli={av} title="Availability" />
          <LadderTable sli={lat} title={`Latency ≤ ${v.latencyThresholdMs} ms`} />
        </section>
      </div>

      {/* data quality rules */}
      <div className="grid grid-cols-3 gap-6">
        <RuleCard icon={RotateCcw} tone="warn" title="Counter reset" headline={v.resets.length ? `minute ${v.resets.map((r) => r.minute).join(", ")}` : "none in the data"} sub="a process restart drops every cumulative counter">
          {v.resets.length ? v.resets.map((r) => <p key={r.minute}>{r.text}</p>) : <p>No cumulative counter dropped in these 72 hours.</p>}
        </RuleCard>
        <RuleCard
          icon={CircleSlash}
          tone="mute"
          title="Scrape gap"
          headline={v.gaps.length ? `${v.gaps.reduce((a, g) => a + g.minutes, 0)} min without samples` : "no gaps"}
          sub={
            v.noDataAlerts.length
              ? `no-data alert fired at minute ${v.noDataAlerts[0].fromIdx}, cleared at ${v.noDataAlerts[0].toIdx ?? "—"}`
              : `a no-data alert fires after ${v.noDataAfterMin} min without a sample`
          }
        >
          {v.gaps.map((g) => (
            <p key={g.fromMs}>{g.text}</p>
          ))}
          {v.bridges.map((t, i) => (
            <p key={i}>{t}</p>
          ))}
        </RuleCard>
        <RuleCard
          icon={ShieldAlert}
          tone="warn"
          title="Low-traffic guard"
          headline={guarded.length ? `${guarded.map((m) => m.id).join(", ")} held` : "nothing held"}
          sub={`a tier fires only with ≥ ${v.guard.minEventsLong} events long and ≥ ${v.guard.minEventsShort} short`}
        >
          {guarded.length ? guarded.map((m) => <p key={m.id}>{m.explanation}</p>) : <p>Every merchant had enough traffic for every tier.</p>}
        </RuleCard>
      </div>

      {/* budget, two methods */}
      <section className="card rise overflow-hidden" aria-labelledby="r8-budget">
        <CardHead
          id="r8-budget"
          title="Same data, two ways to spend a budget"
          sub="The budgeting method is configuration, not code. Occurrences counts bad requests; Timeslices counts bad minutes."
        />
        <div className="grid grid-cols-2 divide-x divide-line px-0 pb-1 pt-3">
          {[v.budgets.configured, v.budgets.alternate]
            .sort((x, y) => x.method.localeCompare(y.method))
            .map((bb) => {
              const configured = bb.method === v.budgets.configured.method;
              return (
                <div key={bb.method} className="px-5 pb-4">
                  <div className="flex items-center gap-2">
                    <span className="text-[13.5px] font-semibold text-ink">{bb.method}</span>
                    {configured ? <Pill tone="ok">configured</Pill> : <Pill tone="mute">what-if</Pill>}
                    <span className="num ml-auto text-[20px] font-semibold tracking-[-0.02em] text-ink">{pctSmart(bb.consumedFraction)}</span>
                  </div>
                  <Meter value={bb.consumedFraction} tone={bb.consumedFraction > 0.5 ? "warn" : "ok"} className="mt-2.5" />
                  <p className="mt-2.5 text-[12.5px] leading-relaxed text-ink-2">{bb.explanation}</p>
                </div>
              );
            })}
        </div>
      </section>

      {/* merchants */}
      <MerchantTable v={v} surfacedCount={surfaced.length} />

      {/* export */}
      <section className="card rise overflow-hidden" aria-labelledby="r8-export">
        <CardHead
          id="r8-export"
          title="Export"
          sub="The same policy, written out for other tools: OpenSLO documents and Prometheus alerting rules, generated from the configuration this page evaluated."
          aside={<Database size={15} className="text-ink-4" />}
        />
        <div className="mt-3 border-t border-line">
          <CodeTabs
            docs={[
              {
                id: "openslo",
                label: "OpenSLO",
                filename: "payments-api.openslo.yaml",
                text: v.exports.openSlo,
                note: `${(v.exports.openSlo.match(/^kind: SLO$/gm) ?? []).length} SLOs · ${(v.exports.openSlo.match(/^kind: AlertPolicy$/gm) ?? []).length} alert policies`,
              },
              {
                id: "prom",
                label: "Prometheus rules",
                filename: "payments-api.rules.yaml",
                text: v.exports.prometheusRules,
                note: `${(v.exports.prometheusRules.match(/- alert: /g) ?? []).length} alerts · ${(v.exports.prometheusRules.match(/- record: /g) ?? []).length} recording rules`,
              },
            ]}
          />
        </div>
      </section>

      <details className="card rise group overflow-hidden">
        <summary className="flex cursor-pointer list-none items-center justify-between px-5 py-4">
          <span>
            <span className="card-title">Every rule, in its own words</span>
            <span className="card-sub ml-2">{v.rules.length} rules decided the numbers above</span>
          </span>
          <span className="text-[12px] font-semibold text-accent-ink group-open:hidden">Show</span>
          <span className="hidden text-[12px] font-semibold text-accent-ink group-open:inline">Hide</span>
        </summary>
        <ul className="border-t border-line">
          {v.rules.map((r) => (
            <li key={r.id} className="grid grid-cols-[210px_minmax(0,1fr)] gap-4 border-b border-line-2 px-5 py-2.5 last:border-0">
              <span className="mono truncate text-[11.5px] text-ink-3" title={r.id}>
                {r.id}
              </span>
              <span className="text-[12.5px] leading-relaxed text-ink-2">{r.text}</span>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function LadderTable({ sli, title }: { sli: SliCard; title: string }) {
  return (
    <div className="mt-3">
      <div className="flex items-center justify-between border-y border-line bg-surface-2 px-5 py-1.5">
        <span className="text-[12px] font-semibold text-ink-2">{title}</span>
        <span className="num text-[11px] text-ink-4">objective {pctSmart(sli.objective)}</span>
      </div>
      <table className="w-full text-[12.5px]">
        <thead>
          <tr className="text-left text-[11px] text-ink-4">
            <th className="py-1.5 pl-5 font-medium">Tier</th>
            <th className="py-1.5 font-medium">Windows</th>
            <th className="py-1.5 text-right font-medium">Long</th>
            <th className="py-1.5 text-right font-medium">Short</th>
            <th className="py-1.5 text-right font-medium">Needs</th>
            <th className="py-1.5 pr-5 text-right font-medium">State</th>
          </tr>
        </thead>
        <tbody>
          {sli.tiers.map((t) => {
            const s = STATE[t.state];
            const over = (b: number | null) => b !== null && b >= t.threshold;
            return (
              <tr key={t.tier} className="border-t border-line-2" title={t.explanation}>
                <td className="py-2 pl-5 font-semibold text-ink">
                  {t.tier} <span className="font-normal text-ink-4">{t.action}</span>
                </td>
                <td className="num py-2 text-ink-3">
                  {win(t.longMin)} & {win(t.shortMin)}
                </td>
                <td className={`num py-2 text-right ${over(t.longBurn) ? "font-semibold text-crit-ink" : "text-ink-2"}`}>{t.longBurn === null ? "—" : burn(t.longBurn)}</td>
                <td className={`num py-2 text-right ${over(t.shortBurn) ? "font-semibold text-crit-ink" : "text-ink-2"}`}>{t.shortBurn === null ? "—" : burn(t.shortBurn)}</td>
                <td className="num py-2 text-right text-ink-3">≥ {t.threshold}×</td>
                <td className="py-2 pr-5 text-right">
                  <span className={`pill pill-${s.tone === "mute" ? "mute" : s.tone} !h-[20px] !text-[10.5px]`}>{s.label}</span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function RuleCard({
  icon: Icon,
  tone,
  title,
  headline,
  sub,
  children,
}: {
  icon: React.ComponentType<{ size?: number; className?: string }>;
  tone: Tone;
  title: string;
  headline: string;
  sub: string;
  children: React.ReactNode;
}) {
  const chip = tone === "warn" ? "bg-warn-soft text-warn-ink" : tone === "crit" ? "bg-crit-soft text-crit-ink" : "bg-surface-3 text-ink-2";
  return (
    <section className="card rise flex flex-col p-5">
      <div className="flex items-center gap-2.5">
        <span className={`grid h-7 w-7 flex-none place-items-center rounded-lg ${chip}`}>
          <Icon size={14} />
        </span>
        <span className="text-[13.5px] font-semibold text-ink">{title}</span>
      </div>
      <div className="num mt-3 text-[17px] font-semibold tracking-[-0.02em] text-ink">{headline}</div>
      <div className="mt-0.5 text-[12px] text-ink-3">{sub}</div>
      <div className="mt-3 flex flex-col gap-2 border-t border-line pt-3 text-[12px] leading-relaxed text-ink-2">{children}</div>
    </section>
  );
}

const MSTATUS: Record<R8View["merchants"][number]["status"], { label: string; tone: Tone }> = {
  surfaced: { label: "surfaced alone", tone: "crit" },
  guarded: { label: "guard holds", tone: "warn" },
  paging: { label: "pages with aggregate", tone: "mute" },
  ticket: { label: "ticket", tone: "warn" },
  ok: { label: "healthy", tone: "ok" },
};

function MerchantTable({ v, surfacedCount }: { v: R8View; surfacedCount: number }) {
  const notable = v.merchants.filter((m) => m.status === "surfaced" || m.status === "guarded");
  const rest = v.merchants.filter((m) => m.status !== "surfaced" && m.status !== "guarded");
  const cols = (
    <colgroup>
      <col style={{ width: 118 }} />
      <col style={{ width: 104 }} />
      <col style={{ width: 70 }} />
      <col style={{ width: 80 }} />
      <col style={{ width: 230 }} />
      <col />
    </colgroup>
  );
  const head = (
    <thead>
      <tr className="border-b border-line text-left text-[11px] text-ink-4">
        <th className="py-2 pl-5 font-medium">Merchant</th>
        <th className="py-2 text-right font-medium">Requests</th>
        <th className="py-2 text-right font-medium">Share</th>
        <th className="py-2 text-right font-medium">Failed</th>
        <th className="py-2 pl-6 font-medium">Its own SLI</th>
        <th className="py-2 pr-5 font-medium">Why</th>
      </tr>
    </thead>
  );
  const row = (m: R8View["merchants"][number]) => {
    const s = MSTATUS[m.status];
    return (
      <tr key={m.id} className={`border-b border-line-2 align-top last:border-0 ${m.status === "surfaced" ? "bg-crit-soft/40" : ""}`}>
        <td className="mono py-2.5 pl-5 text-[12px] font-semibold text-ink">{m.id}</td>
        <td className="num py-2.5 text-right text-ink-2">{int(m.events)}</td>
        <td className="num py-2.5 text-right text-ink-3">{pctSmart(m.share)}</td>
        <td className={`num py-2.5 text-right ${m.errorRate > 0.01 ? "font-semibold text-crit-ink" : "text-ink-2"}`}>{pctSmart(m.errorRate)}</td>
        <td className="py-2.5 pl-6">
          <span className={`pill pill-${s.tone} !h-[20px] !text-[10.5px]`}>{s.label}</span>
          {m.minutesAlone > 0 && <div className="num mt-1 text-[11px] text-ink-3">{fmtMin(m.minutesAlone)} while the aggregate was quiet</div>}
        </td>
        <td className="py-2.5 pr-5 text-[12px] leading-relaxed text-ink-2">
          {m.status === "paging" ? "Moves with the aggregate: it pages during the platform-wide outage, like every other merchant." : m.explanation}
        </td>
      </tr>
    );
  };
  return (
    <section className="card rise overflow-hidden" aria-labelledby="r8-merchants">
      <CardHead
        id="r8-merchants"
        title="One SLI per merchant"
        sub="A small merchant can be completely down while the aggregate stays inside its objective. Each merchant is judged on the same ladder."
        aside={
          <span className="flex items-center gap-2">
            <Pill tone={surfacedCount ? "crit" : "ok"} dot>
              {surfacedCount} surfaced
            </Pill>
            <Pill tone="mute">
              <Store size={11} /> {v.merchants.length} merchants
            </Pill>
          </span>
        }
      />
      <table className="mt-3 w-full table-fixed text-[12.5px]">
        {cols}
        {head}
        <tbody>{notable.map(row)}</tbody>
      </table>
      {rest.length > 0 && (
        <details className="group border-t border-line">
          <summary className="flex cursor-pointer list-none items-center gap-2 px-5 py-3 text-[12.5px] text-ink-3 hover:text-ink">
            <AlertTriangle size={13} className="text-ink-4" />
            <span>
              {rest.length} more merchants, each {pctSmart(rest.reduce((a, m) => a + m.share, 0) / rest.length)} of traffic, failing{" "}
              {pctSmart(rest.reduce((a, m) => a + m.errors, 0) / Math.max(1, rest.reduce((a, m) => a + m.events, 0)))} on average — they move with the aggregate
            </span>
            <span className="ml-auto font-semibold text-accent-ink group-open:hidden">Show</span>
            <span className="ml-auto hidden font-semibold text-accent-ink group-open:inline">Hide</span>
          </summary>
          <table className="w-full table-fixed border-t border-line text-[12.5px]">
            {cols}
            <tbody>{rest.map(row)}</tbody>
          </table>
        </details>
      )}
    </section>
  );
}
