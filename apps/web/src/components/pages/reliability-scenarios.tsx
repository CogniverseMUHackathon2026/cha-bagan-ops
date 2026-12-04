// Scenarios M (metastable retry storm after the fix), N (gray failure) and O (alert storm → one incident),
// each computed live from its fixture by the core. Server-rendered; the storm chart is a client island.

import { ArrowRight, Check, CircleAlert, GitBranch, Hand, HeartPulse, Network, Repeat, ShieldCheck, Timer, Users, X } from "lucide-react";
import { burn, hhmmss, int, pctSmart } from "@/lib/format";
import type { AlertStormView, GrayView, StormView } from "@/server/pages/reliability-compute";
import { StormChart } from "./reliability-charts";
import { BoxSwatch, CardHead, EngineSays, Kpi, KpiStrip, LegendItem, LineSwatch, Pill, SectionHead } from "./reliability";

const ScenarioTag = ({ id, title, policy }: { id: string; title: string; policy: string }) => (
  <span className="inline-flex h-8 items-center gap-2 rounded-lg bg-surface pl-1.5 pr-3 text-[12.5px] shadow-card" title={policy}>
    <span className="grid h-5 w-5 place-items-center rounded-md bg-accent-soft text-[11px] font-bold text-accent-ink">{id}</span>
    <span className="font-medium text-ink">Scenario</span>
    <span className="max-w-[200px] truncate text-ink-3">{title}</span>
  </span>
);

function Verdict({
  ok,
  label,
  answer,
  children,
  icon,
}: {
  ok: boolean | "warn";
  label: string;
  answer: string;
  children: React.ReactNode;
  icon?: React.ReactNode;
}) {
  const tone = ok === "warn" ? "bg-warn-soft text-warn-ink" : ok ? "bg-accent-soft text-accent-ink" : "bg-crit-soft text-crit-ink";
  return (
    <div className="card rise flex flex-col p-5">
      <div className="flex items-center gap-3">
        <span className={`grid h-9 w-9 flex-none place-items-center rounded-xl ${tone}`}>{icon ?? (ok ? <Check size={18} strokeWidth={2.6} /> : <X size={18} strokeWidth={2.6} />)}</span>
        <div className="min-w-0">
          <div className="label">{label}</div>
          <div className={`text-[19px] font-semibold leading-tight tracking-[-0.02em] ${ok === "warn" ? "text-warn-ink" : ok ? "text-accent-ink" : "text-crit-ink"}`}>{answer}</div>
        </div>
      </div>
      <div className="mt-3 flex flex-col gap-1.5 border-t border-line pt-3 text-[12.5px] leading-relaxed text-ink-2">{children}</div>
    </div>
  );
}

/* ================================================================== */
/* M                                                                   */
/* ================================================================== */

export function StormSection({ v, policy }: { v: StormView; policy: string }) {
  const vd = v.verdict;
  const allowed = 1 - v.objective;
  const held = v.held;
  return (
    <div className="flex flex-col gap-6">
      <SectionHead
        title="The fix worked."
        muted="The outage didn't."
        proves={
          <>
            verification records &ldquo;cause removed&rdquo; and &ldquo;symptom resolved&rdquo; separately. The revert landed and the overflow counter went
            quiet, yet {pctSmart(v.post.errorRate)} of payments still fail because retries keep the upstream saturated. The platform calls that metastable and
            holds a load-shedding step for a human instead of re-running the same fix.
          </>
        }
        aside={<ScenarioTag id={v.id} title={v.title} policy={policy} />}
      />

      <div className="grid grid-cols-3 gap-6">
        <Verdict ok={vd.causeRemoved} label="Cause removed" answer={vd.causeRemoved ? "Yes" : "No"}>
          <p>
            <span className="mono text-[11.5px] text-ink">{v.revert.id}</span> restored {v.revert.target}{" "}
            <span className="mono text-[11.5px]">
              {v.revert.field.split(".").pop()} {v.revert.from} → {v.revert.to}
            </span>
            , in effect at {hhmmss(v.appliedAtMs)}.
          </p>
          {v.removal.evidence.slice(1).map((e, i) => (
            <p key={i} className="text-ink-3">
              {e}.
            </p>
          ))}
        </Verdict>
        <Verdict ok={vd.symptomResolved} label="Symptom resolved" answer={vd.symptomResolved ? "Yes" : "No"}>
          <p>
            <span className="num font-semibold text-crit-ink">{pctSmart(v.post.errorRate)}</span> of users still fail after the fix ({int(v.post.bad)} of{" "}
            {int(v.post.total)}); the objective allows {pctSmart(allowed)}.
          </p>
          <p className="text-ink-3">Closure needs the indicator back at target for {Math.round(v.holdMs / 1000)} s. It never got there.</p>
        </Verdict>
        <Verdict ok={vd.metastable ? false : true} icon={<Repeat size={17} strokeWidth={2.4} />} label="Failure mode" answer={vd.metastable ? "Metastable" : "Not metastable"}>
          <p>
            <span className="num font-semibold text-ink">{int(v.post.retryAttempts)}</span> retries ·{" "}
            <span className="num font-semibold text-ink">{v.post.attemptsPerFailed?.toFixed(1) ?? "—"}</span> attempts per failed payment · load{" "}
            <span className="num font-semibold text-ink">×{v.post.load.toFixed(2)}</span>
          </p>
          {v.saturation.map((s, i) => (
            <p key={i} className="text-ink-3">
              {s}
            </p>
          ))}
        </Verdict>
      </div>

      <section className="card rise overflow-hidden" aria-labelledby="m-chart">
        <CardHead
          id="m-chart"
          title="Before and after the revert"
          sub="10-second buckets. Top: share of users whose payment failed. Bottom: every attempt the caller made, split into first tries and retries."
          aside={
            <span className="flex items-center gap-3 text-[12px]">
              <span className="text-ink-3">
                before <span className="num font-semibold text-ink">{pctSmart(v.pre.errorRate)}</span>
              </span>
              <ArrowRight size={13} className="text-ink-4" />
              <span className="text-ink-3">
                after <span className="num font-semibold text-crit-ink">{pctSmart(v.post.errorRate)}</span>
              </span>
            </span>
          }
        />
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-5 pt-3">
          <LegendItem swatch={<LineSwatch c="var(--crit)" />}>users failed</LegendItem>
          <LegendItem swatch={<BoxSwatch c="var(--chart-raw)" />}>first attempts</LegendItem>
          <LegendItem swatch={<BoxSwatch c="var(--warn)" />}>retries</LegendItem>
          <LegendItem swatch={<LineSwatch c="var(--accent)" />}>revert in effect</LegendItem>
        </div>
        <div className="px-5 pb-5 pt-2">
          <StormChart chart={v.chart} appliedAtMs={v.appliedAtMs} objective={v.objective} />
        </div>
      </section>

      <div className="grid grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] items-start gap-6">
        {held ? (
          <section className="card rise overflow-hidden shadow-[0_0_0_1.5px_var(--warn),var(--shadow-card)]" aria-labelledby="m-held">
            <div className="flex items-center gap-2 bg-warn-soft px-5 py-2.5 text-[12.5px] font-semibold text-warn-ink">
              <Hand size={14} /> Held for approval · not allowlisted, a human decides
            </div>
            <div className="p-5">
              <h3 id="m-held" className="text-[16px] font-semibold tracking-[-0.01em] text-ink">
                {held.title}
              </h3>
              <p className="mt-1.5 text-[13px] leading-relaxed text-ink-2">{held.description}</p>
              <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 text-[12.5px]">
                <Field k="Ladder step" v={<span className="mono">{held.level.replace(/_/g, " ")}</span>} sub={`rung ${held.ladderIndex + 1} of the remediation ladder`} />
                <Field k="Target" v={<span className="mono break-all text-[11.5px]">{held.target ?? "—"}</span>} />
                <Field k="Reversible" v={held.reversible ? "Yes" : "No"} sub={held.reversibility} />
                <Field k="Channel" v={<span className="mono">{held.channel.replace(/_/g, " ")}</span>} sub={held.blast} />
              </dl>
              <div className="mt-4">
                <EngineSays label="Why held">{held.rationale}</EngineSays>
              </div>
              <div className="mono mt-3 text-[11px] text-ink-4">digest {held.digest}</div>
            </div>
          </section>
        ) : (
          <section className="card rise p-5">
            <CardHead title="No held step" sub="The overload did not sustain itself, so nothing beyond the fix is proposed." />
          </section>
        )}

        <div className="flex flex-col gap-6">
          <section className="card rise p-5" aria-labelledby="m-loop">
            <div className="flex items-center gap-2.5">
              <span className="grid h-7 w-7 place-items-center rounded-lg bg-crit-soft text-crit-ink">
                <Repeat size={14} />
              </span>
              <h3 id="m-loop" className="text-[13.5px] font-semibold text-ink">
                Run the revert again?
              </h3>
              <span className={`pill ml-auto ${vd.rerun.decision === "escalate" ? "pill-crit" : "pill-ok"}`}>{vd.rerun.decision}</span>
            </div>
            <p className="mt-2.5 text-[12.5px] leading-relaxed text-ink-2">{vd.rerun.reason}. The loop guard compares plan digests, so the same fix can never be retried in a circle.</p>
          </section>
          <section className="card rise p-5" aria-labelledby="m-before">
            <div className="flex items-center gap-2.5">
              <span className="grid h-7 w-7 place-items-center rounded-lg bg-surface-3 text-ink-2">
                <GitBranch size={14} />
              </span>
              <h3 id="m-before" className="text-[13.5px] font-semibold text-ink">
                The change it undid
              </h3>
            </div>
            <p className="mt-2.5 text-[12.5px] leading-relaxed text-ink-2">
              <span className="mono text-[11.5px] text-ink">{v.original.id}</span> set {v.original.target}{" "}
              <span className="mono text-[11.5px]">
                {v.original.field.split(".").pop()} {v.original.from} → {v.original.to}
              </span>{" "}
              (commit <span className="mono text-[11.5px]">{v.original.commit}</span>). Before the revert, {pctSmart(v.pre.errorRate)} of {int(v.pre.total)} payments failed.
            </p>
            <p className="mt-2 text-[12px] leading-relaxed text-ink-3">On pre-revert traffic alone the engine says: {v.before.summary}</p>
          </section>
        </div>
      </div>

      <ExplanationList lines={vd.explanation} />
    </div>
  );
}

function Field({ k, v, sub }: { k: string; v: React.ReactNode; sub?: string }) {
  return (
    <div className="min-w-0">
      <dt className="label">{k}</dt>
      <dd className="mt-0.5 font-semibold text-ink">{v}</dd>
      {sub && <dd className="mt-0.5 text-[11.5px] leading-snug text-ink-3">{sub}</dd>}
    </div>
  );
}

function ExplanationList({ lines, title = "The verifier's reasoning, line by line" }: { lines: string[]; title?: string }) {
  return (
    <section className="card rise overflow-hidden">
      <CardHead title={title} sub="Exactly what the engine recorded, in order." />
      <ol className="mt-3 border-t border-line">
        {lines.map((l, i) => (
          <li key={i} className="grid grid-cols-[28px_minmax(0,1fr)] gap-2 border-b border-line-2 px-5 py-2.5 text-[12.5px] leading-relaxed text-ink-2 last:border-0">
            <span className="num pt-px text-[11.5px] font-semibold text-ink-4">{i + 1}</span>
            <span>{l}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/* ================================================================== */
/* N                                                                   */
/* ================================================================== */

function Spark({ values, allowed }: { values: (number | null)[]; allowed: number }) {
  const w = 150;
  const h = 28;
  const max = Math.max(allowed * 2, ...values.map((x) => x ?? 0));
  const n = values.length;
  const bw = w / Math.max(1, n);
  return (
    <svg width={w} height={h} aria-hidden="true" className="block">
      <line x1="0" x2={w} y1={h - (allowed / max) * h} y2={h - (allowed / max) * h} stroke="var(--line-strong)" strokeDasharray="2 2" />
      {values.map((x, i) => {
        if (x === null) return null;
        const bh = Math.max(1.5, (x / max) * h);
        return <rect key={i} x={i * bw + 1} y={h - bh} width={Math.max(2, bw - 2)} height={bh} rx={1.5} fill={x > allowed ? "var(--info)" : "var(--chart-raw)"} />;
      })}
    </svg>
  );
}

export function GraySection({ v, policy }: { v: GrayView; policy: string }) {
  const allowedSlow = 1 - v.objective;
  const affected = v.routes.filter((r) => r.affected);
  const oneIn = v.latency.slowShare > 0 ? Math.round(1 / v.latency.slowShare) : null;
  return (
    <div className="flex flex-col gap-6">
      <SectionHead
        title="Healthy by every probe."
        muted={oneIn ? `Slow for one payment in ${oneIn}.` : "Slow anyway."}
        proves={
          <>
            a latency SLI catches what availability cannot. {pctSmart(v.latency.slowShare)} of requests take longer than {v.thresholdMs} ms and the latency
            SLI pages, while only {pctSmart(v.availability.errorRate)} fail and every readiness probe stays green. The blast radius is limited to the routes that
            are actually slow.
          </>
        }
        aside={<ScenarioTag id={v.id} title={v.title} policy={policy} />}
      />

      <div className="grid grid-cols-2 gap-6">
        <SliVerdict
          fires={v.latency.fires}
          icon={<Timer size={16} />}
          title={`Latency SLI · ≤ ${v.thresholdMs} ms`}
          share={v.latency.slowShare}
          shareLabel="slower than the threshold"
          counts={`${int(v.latency.slow)} of ${int(v.latency.total)} user requests`}
          objective={v.objective}
          burnLong={v.latency.burnLong}
          threshold={v.latency.threshold}
          decision={v.latency.fires ? `PAGE · tier ${v.latency.tier}` : "no tier fires"}
        />
        <SliVerdict
          fires={v.availability.fires}
          icon={<ShieldCheck size={16} />}
          title="Availability SLI"
          share={v.availability.errorRate}
          shareLabel="failed"
          counts={`${int(v.availability.bad)} of ${int(v.availability.total)} user requests`}
          objective={v.availabilityObjective}
          burnLong={v.availability.burnLong}
          threshold={v.availability.threshold}
          decision={v.availability.fires ? `PAGE · tier ${v.availability.tier}` : "no tier fires"}
        />
      </div>

      <section className="card rise overflow-hidden" aria-labelledby="n-routes">
        <CardHead
          id="n-routes"
          title="Which routes are slow"
          sub={`First attempts per route. The bars show each 10 seconds' share over ${v.thresholdMs} ms against the ${pctSmart(allowedSlow)} the objective allows.`}
          aside={
            <Pill tone={affected.length ? "info" : "ok"} dot>
              {affected.length} of {v.routes.length} routes affected
            </Pill>
          }
        />
        <table className="mt-3 w-full text-[12.5px]">
          <thead>
            <tr className="border-y border-line bg-surface-2 text-left text-[11px] text-ink-4">
              <th className="py-2 pl-5 font-medium">Route</th>
              <th className="py-2 text-right font-medium">Requests</th>
              <th className="py-2 text-right font-medium">Over {v.thresholdMs} ms</th>
              <th className="py-2 text-right font-medium">p50</th>
              <th className="py-2 text-right font-medium">p99</th>
              <th className="py-2 text-right font-medium">Burn</th>
              <th className="py-2 pl-6 font-medium">Every 10 s</th>
              <th className="py-2 pr-5 text-right font-medium">Blast radius</th>
            </tr>
          </thead>
          <tbody>
            {v.routes.map((r) => (
              <tr key={r.route} className="border-b border-line-2 last:border-0">
                <td className="mono py-3 pl-5 text-[12px] font-semibold text-ink">{r.route}</td>
                <td className="num py-3 text-right text-ink-2">{int(r.requests)}</td>
                <td className={`num py-3 text-right ${r.affected ? "font-semibold text-info-ink" : "text-ink-2"}`}>{pctSmart(r.slowRate)}</td>
                <td className="num py-3 text-right text-ink-3">{int(r.p50Ms)} ms</td>
                <td className={`num py-3 text-right ${r.p99Ms > v.thresholdMs ? "font-semibold text-ink" : "text-ink-3"}`}>{int(r.p99Ms)} ms</td>
                <td className="num py-3 text-right text-ink-2">{burn(r.burn)}</td>
                <td className="py-3 pl-6">
                  <Spark values={r.spark} allowed={allowedSlow} />
                </td>
                <td className="py-3 pr-5 text-right">{r.affected ? <Pill tone="info">affected</Pill> : <Pill tone="ok">unaffected</Pill>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card rise overflow-hidden" aria-labelledby="n-pods">
        <CardHead id="n-pods" title="Slow pods that pass their health checks" sub="The gray part: readiness says healthy, the requests say otherwise. Every signal links to a stored record." />
        <div className="mt-3 grid grid-cols-2 gap-0 divide-x divide-line border-t border-line">
          {v.slowPods.map((p) => (
            <div key={p.pod} className="p-5">
              <div className="flex items-center gap-2">
                <span className="mono truncate text-[12.5px] font-semibold text-ink" title={p.pod}>
                  {p.pod}
                </span>
                {p.probesGreen ? (
                  <Pill tone="ok">
                    <HeartPulse size={11} /> readiness passing
                  </Pill>
                ) : (
                  <Pill tone="crit">readiness failing</Pill>
                )}
              </div>
              <div className="mt-0.5 text-[12px] text-ink-3">{p.service ?? "unknown service"}</div>
              <ul className="mt-3 flex flex-col gap-1.5">
                {p.signals.map((s, i) => (
                  <li key={i} className="flex gap-2 text-[12.5px] leading-snug text-ink-2">
                    <Timer size={13} className="mt-[3px] flex-none text-info-ink" />
                    <span className="min-w-0 break-words">{s}</span>
                  </li>
                ))}
              </ul>
              <div className="mt-3 flex flex-wrap gap-1">
                {p.evidenceIds.map((id) => (
                  <span key={id} className="mono rounded bg-surface-3 px-1.5 py-0.5 text-[10.5px] text-ink-3">
                    {id}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      </section>

      <ExplanationList lines={v.explanation} title="The assessment, line by line" />
    </div>
  );
}

function SliVerdict({
  fires,
  icon,
  title,
  share,
  shareLabel,
  counts,
  objective,
  burnLong,
  threshold,
  decision,
}: {
  fires: boolean;
  icon: React.ReactNode;
  title: string;
  share: number;
  shareLabel: string;
  counts: string;
  objective: number;
  burnLong: number | null;
  threshold: number | null;
  decision: string;
}) {
  return (
    <section className={`card rise p-5 ${fires ? "shadow-[0_0_0_1.5px_var(--info),var(--shadow-card)]" : ""}`}>
      <div className="flex items-center gap-2.5">
        <span className={`grid h-8 w-8 place-items-center rounded-lg ${fires ? "bg-info-soft text-info-ink" : "bg-accent-soft text-accent-ink"}`}>{icon}</span>
        <span className="text-[13.5px] font-semibold text-ink">{title}</span>
        <span className={`pill ml-auto ${fires ? "pill-info" : "pill-ok"}`}>
          <span className="dot" /> {fires ? "fires" : "quiet"}
        </span>
      </div>
      <div className="mt-4 flex items-baseline gap-2">
        <span className={`num text-[34px] font-semibold leading-none tracking-[-0.03em] ${fires ? "text-info-ink" : "text-ink"}`}>{pctSmart(share)}</span>
        <span className="text-[13px] text-ink-3">{shareLabel}</span>
      </div>
      <div className="mt-1.5 text-[12px] text-ink-3">{counts}</div>
      <div className="mt-4 grid grid-cols-3 divide-x divide-line rounded-xl bg-surface-2 shadow-[inset_0_0_0_1px_var(--line)]">
        <Mini k="Objective" v={pctSmart(objective)} />
        <Mini k="1h burn" v={burnLong === null ? "—" : burn(burnLong)} sub={threshold ? `pages ≥ ${threshold}×` : undefined} />
        <Mini k="Decision" v={decision} />
      </div>
    </section>
  );
}

function Mini({ k, v, sub }: { k: string; v: string; sub?: string }) {
  return (
    <div className="px-3 py-2.5">
      <div className="label !text-[11px]">{k}</div>
      <div className="num mt-0.5 text-[13.5px] font-semibold text-ink">{v}</div>
      {sub && <div className="text-[10.5px] text-ink-4">{sub}</div>}
    </div>
  );
}

/* ================================================================== */
/* O                                                                   */
/* ================================================================== */

interface TreeNode {
  id: string;
  children: TreeNode[];
}

function buildTree(root: string, paths: string[][]): TreeNode {
  const node = (id: string): TreeNode => ({ id, children: [] });
  const top = node(root);
  for (const p of paths) {
    const rev = [...p].reverse();
    if (rev[0] !== root) continue;
    let cur = top;
    for (const id of rev.slice(1)) {
      let next = cur.children.find((c) => c.id === id);
      if (!next) {
        next = node(id);
        cur.children.push(next);
      }
      cur = next;
    }
  }
  const sort = (n: TreeNode) => {
    n.children.sort((a, b) => b.children.length - a.children.length || a.id.localeCompare(b.id));
    n.children.forEach(sort);
  };
  sort(top);
  return top;
}

export function AlertStormSection({ v, policy }: { v: AlertStormView; policy: string }) {
  const inc = v.incidents[0];
  const alerts = inc ? [...inc.alerts].sort((a, b) => a.firedAtMs - b.firedAtMs) : [];
  const graph = alerts.filter((a) => a.link !== "time_only");
  const timeOnly = alerts.filter((a) => a.link === "time_only");
  const span = inc ? Math.max(1000, inc.lastMs - inc.firstMs) : 1000;
  const alerting = new Map(alerts.map((a) => [a.service, a]));
  const tree = inc ? buildTree(inc.rootService, graph.map((a) => a.path)) : null;

  return (
    <div className="flex flex-col gap-6">
      <SectionHead
        title={`${v.alerts} alerts.`}
        muted={`${v.incidents.length === 1 ? "One incident" : `${v.incidents.length} incidents`}.`}
        proves={
          <>
            correlation follows the dependency graph, not team ownership. {graph.length} of {v.alerts} alerts reach {inc?.rootService ?? "the root"} through real
            call paths, {timeOnly.length} fired in the same storm with no path and stay in the incident flagged for review, and {v.notAffected.length} quiet
            services that merely share a team stay out of the blast radius.
          </>
        }
        aside={<ScenarioTag id={v.id} title={v.title} policy={policy} />}
      />

      <KpiStrip>
        <Kpi label="Alerts fired" value={int(v.alerts)} sub={`from ${v.alertingServices} of ${v.totalServices} services in ${Math.round(span / 1000)} s`} tone="crit" />
        <Kpi label="Incidents opened" value={int(v.incidents.length)} sub={inc ? `${inc.id}, rooted at ${inc.rootService}` : "none"} tone="ok" />
        <Kpi label="Linked through the graph" value={int(graph.length)} sub="each alert has a dependency path to the root" />
        <Kpi label="Linked by time only" value={int(timeOnly.length)} sub="kept in the incident, flagged for review" tone={timeOnly.length ? "warn" : "mute"} />
      </KpiStrip>

      <div className="grid grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] items-start gap-6">
        <section className="card rise overflow-hidden" aria-labelledby="o-storm">
          <CardHead id="o-storm" title="The storm, second by second" sub={`Every alert in firing order over ${Math.round(span / 1000)} seconds, and how it joined the incident.`} />
          <div className="mt-3 border-t border-line">
            <div className="grid grid-cols-[170px_minmax(0,1fr)_92px] items-center gap-3 bg-surface-2 px-5 py-1.5 text-[11px] text-ink-4">
              <span>Service · alert</span>
              <span className="flex justify-between">
                <span>+0 s</span>
                <span>+{Math.round(span / 2000)} s</span>
                <span>+{Math.round(span / 1000)} s</span>
              </span>
              <span className="text-right">Linked by</span>
            </div>
            <ol>
              {alerts.map((a) => {
                const left = ((a.firedAtMs - (inc?.firstMs ?? 0)) / span) * 100;
                const tOnly = a.link === "time_only";
                return (
                  <li key={a.service} className="grid grid-cols-[170px_minmax(0,1fr)_92px] items-center gap-3 border-b border-line-2 px-5 py-[7px] last:border-0" title={a.explanation}>
                    <span className="min-w-0">
                      <span className="mono block truncate text-[11.5px] font-semibold text-ink">{a.service}</span>
                      <span className="block truncate text-[10.5px] text-ink-4">{a.alertname}</span>
                    </span>
                    <span className="relative h-5">
                      <span className="absolute inset-x-0 top-1/2 h-px bg-line" />
                      <span
                        className={`absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-surface ${tOnly ? "bg-warn" : "bg-crit"}`}
                        style={{ left: `${left}%` }}
                      />
                      <span className="num absolute top-1/2 -translate-y-1/2 text-[10.5px] text-ink-3" style={left > 80 ? { right: `calc(${100 - left}% + 10px)` } : { left: `calc(${left}% + 10px)` }}>
                        +{Math.round((a.firedAtMs - (inc?.firstMs ?? 0)) / 1000)} s
                      </span>
                    </span>
                    <span className="text-right">
                      {tOnly ? (
                        <span className="pill pill-warn !h-[20px] !text-[10.5px]">time only</span>
                      ) : (
                        <span className="pill pill-mute !h-[20px] !text-[10.5px]">{a.path.length - 1 === 1 ? "direct" : `${a.path.length - 1} hops`}</span>
                      )}
                    </span>
                  </li>
                );
              })}
            </ol>
          </div>
        </section>

        <div className="flex flex-col gap-6">
          {inc && (
            <section className="card rise overflow-hidden shadow-[0_0_0_1.5px_var(--accent),var(--shadow-card)]" aria-labelledby="o-inc">
              <div className="flex items-center gap-2 bg-accent-soft px-5 py-2.5 text-[12.5px] font-semibold text-accent-ink">
                <Network size={14} /> {inc.id} · one incident for the whole storm
              </div>
              <div className="p-5">
                <div className="label">Root</div>
                <div className="mono mt-0.5 text-[16px] font-semibold text-ink">{inc.rootService}</div>
                {inc.rootCause && (
                  <>
                    <div className="label mt-3">Attributed cause</div>
                    <div className="mono mt-0.5 break-words text-[12px] leading-relaxed text-ink">{inc.rootCause}</div>
                  </>
                )}
                <p className="mt-3 text-[12.5px] leading-relaxed text-ink-2">{v.attribution.summary}</p>
                <div className="mt-4">
                  <div className="label">How each alert reaches the root</div>
                  {tree && (
                    <ul className="mt-2">
                      <TreeRow n={tree} depth={0} alerting={alerting} root />
                    </ul>
                  )}
                </div>
              </div>
            </section>
          )}
          <section className="card rise overflow-hidden" aria-labelledby="o-time">
            <CardHead
              id="o-time"
              title="Flagged for review"
              sub="Alerted inside the storm window but no dependency path to the root. Kept in the one incident, not opened as new ones."
              aside={<Pill tone="warn">{timeOnly.length}</Pill>}
            />
            <ul className="mt-3 border-t border-line">
              {timeOnly.length === 0 && <li className="px-5 py-4 text-[12.5px] text-ink-3">Every alert had a dependency path to the root.</li>}
              {timeOnly.map((a) => (
                <li key={a.service} className="border-b border-line-2 px-5 py-3 last:border-0">
                  <div className="flex items-center gap-2">
                    <CircleAlert size={13} className="text-warn-ink" />
                    <span className="mono text-[12px] font-semibold text-ink">{a.service}</span>
                    <span className="mono text-[11px] text-ink-4">{a.owner}</span>
                  </div>
                  <p className="mt-1 text-[12px] leading-relaxed text-ink-2">{a.explanation}</p>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </div>

        <section className="card rise overflow-hidden" aria-labelledby="o-out">
          <CardHead id="o-out" title="Same team, not the same incident" sub="Quiet services with no path to the root stay out, even when their team owns an alerting service." aside={<Pill tone="mute">{v.notAffected.length}</Pill>} />
          <ul className="mt-3 grid grid-cols-2 border-t border-line">
            {v.notAffected.map((n, i) => (
              <li key={n.service} className={`grid grid-cols-[170px_minmax(0,1fr)] gap-3 border-b border-line-2 px-5 py-2.5 ${i % 2 === 0 ? "border-r" : ""}`}>
                <span className="min-w-0">
                  <span className="mono block truncate text-[12px] font-semibold text-ink">{n.service}</span>
                  <span className="mono block text-[10.5px] text-ink-4">{n.owner}</span>
                </span>
                <span className="text-[12px] leading-relaxed text-ink-3">{n.reason.replace(/^no alert and no dependency path to the root; /, "")}</span>
              </li>
            ))}
          </ul>
          <div className="flex items-center gap-2 border-t border-line bg-surface-2 px-5 py-2.5 text-[12px] text-ink-3">
            <Users size={13} /> Blast radius from the requests: {v.blastServices.map((b) => `${b.service} (${b.role})`).join(", ")}
          </div>
        </section>
    </div>
  );
}

function TreeRow({ n, depth, alerting, root = false }: { n: TreeNode; depth: number; alerting: Map<string, AlertStormView["incidents"][number]["alerts"][number]>; root?: boolean }) {
  const a = alerting.get(n.id);
  return (
    <li>
      <div className="flex items-center gap-2 py-[3px]" style={{ paddingLeft: depth * 18 }}>
        {depth > 0 && <span className="h-px w-2.5 flex-none bg-line-strong" aria-hidden="true" />}
        <span className={`h-2 w-2 flex-none rounded-full ${root ? "bg-accent" : a ? "bg-crit" : "border border-ink-4"}`} aria-hidden="true" />
        <span className={`mono truncate text-[11.5px] ${root ? "font-semibold text-ink" : "text-ink-2"}`}>{n.id}</span>
        {root && <span className="pill pill-ok !h-[18px] !text-[10px]">root</span>}
        {a && !root && <span className="truncate text-[10.5px] text-ink-4">{a.alertname}</span>}
        {n.children.length > 0 && !root && <span className="text-[10.5px] text-ink-4">← {n.children.length} caller{n.children.length === 1 ? "" : "s"}</span>}
      </div>
      {n.children.length > 0 && (
        <ul>
          {n.children.map((c) => (
            <TreeRow key={c.id} n={c} depth={depth + 1} alerting={alerting} />
          ))}
        </ul>
      )}
    </li>
  );
}
