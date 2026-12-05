// R14: the blameless post-incident review generated from a resolved incident's own records, and the
// platform's calibration scored against ground truth derived from every replay's records.

import Link from "next/link";
import { ArrowRight, BookOpenCheck, CircleHelp, ClipboardList, FileSearch, Info, ListChecks, Scale, ShieldX } from "lucide-react";
import { dateLong, hhmmss } from "@/lib/format";
import type { PostIncidentReview } from "@ops/core";
import type { CalibrationView } from "@/server/pages/reliability-compute";
import type { ReviewSource } from "@/server/pages/reliability";
import { CodeTabs } from "./reliability-export";
import { CardHead, Kpi, KpiStrip, Pill, SectionHead, type Tone } from "./reliability";

const ratioPct = (r: { value: number | null }) => (r.value === null ? "—" : `${+(r.value * 100).toFixed(1)}%`);

export function ReviewSection({
  review,
  source,
  calibration,
  policy,
}: {
  review: PostIncidentReview | null;
  source: ReviewSource;
  calibration: CalibrationView | null;
  policy: string;
}) {
  return (
    <div className="flex flex-col gap-10">
      <div className="flex flex-col gap-6">
        <SectionHead
          title="The review writes itself."
          muted="From the incident's own records."
          proves={
            <>
              when an incident closes, the platform drafts a blameless review from the events, attribution, blast radius and verification it already stored. It
              names changes and mechanisms, never people&apos;s mistakes, and keeps what it does not know as unknowns.
            </>
          }
          aside={
            source.kind === "incident" ? (
              <Link href={`/incidents/${source.scenarioId}`} className="btn btn-outline">
                Open the incident <ArrowRight size={14} />
              </Link>
            ) : undefined
          }
        />
        {source.note && (
          <div className="flex items-center gap-2 rounded-lg bg-info-soft px-3.5 py-2.5 text-[12.5px] text-info-ink">
            <Info size={14} /> {source.note}
          </div>
        )}
        {review ? <ReviewDoc r={review} source={source} /> : <div className="card p-6 text-[13px] text-ink-3">No review could be generated: the scenario A replay is not on disk.</div>}
      </div>

      {calibration && <Calibration c={calibration} policy={policy} />}
    </div>
  );
}

function ReviewDoc({ r, source }: { r: PostIncidentReview; source: ReviewSource }) {
  const sevTone: Tone = r.severity === "SEV-1" ? "crit" : r.severity === "SEV-2" ? "warn" : "mute";
  return (
    <article className="card rise overflow-hidden" aria-labelledby="pir-h">
      <header className="flex items-start gap-4 border-b border-line px-6 py-5">
        <span className="grid h-10 w-10 flex-none place-items-center rounded-xl bg-accent-soft text-accent-ink">
          <BookOpenCheck size={18} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="label">
            Post-incident review · <span className="mono">{r.incidentId}</span>
            {source.kind === "incident" && source.resolvedCount > 1 && (
              // Every RESOLVED record in the store (older replays included), not the Incidents page's Resolved filter,
              // which counts only each scenario's latest run.
              <span className="text-ink-4" title="Every resolved incident record in the store, older replays of a scenario included. The Incidents page lists only each scenario's latest run.">
                {" "}
                · newest of {source.resolvedCount}
                {source.resolvedCapped ? "+" : ""} resolved incident records (all replays)
              </span>
            )}
          </div>
          <h3 id="pir-h" className="mt-1 text-[19px] font-semibold tracking-[-0.02em] text-ink">
            {r.title}
          </h3>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Pill tone={r.status === "RESOLVED" ? "ok" : "mute"} dot>
              {r.status.toLowerCase()}
            </Pill>
            {r.severity !== "n/a" && <Pill tone={sevTone}>{r.severity}</Pill>}
            <Pill tone="mute">blameless</Pill>
          </div>
        </div>
      </header>

      <div className="grid grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)] divide-x divide-line">
        <div className="min-w-0 px-6 py-5">
          <Block title="Summary">
            <p className="text-[13.5px] leading-relaxed text-ink">{r.summary}</p>
          </Block>
          <Block title="Cause">
            <p className="text-[13px] leading-relaxed text-ink-2">{r.cause.statement}</p>
            {r.cause.mechanism && <p className="mt-1.5 text-[12.5px] leading-relaxed text-ink-3">Mechanism: {r.cause.mechanism}</p>}
            {r.cause.evidence.length > 0 && (
              <ul className="mt-3 flex flex-col gap-1">
                {r.cause.evidence.map((e, i) => {
                  const [id, ...rest] = e.split(" — ");
                  return (
                    <li key={i} className="grid grid-cols-[96px_minmax(0,1fr)] gap-2 text-[12px] leading-snug">
                      <span className="mono truncate text-ink-3" title={id}>
                        {id}
                      </span>
                      <span className="text-ink-2">{rest.join(" — ")}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </Block>
          {r.discriminators.length > 0 && <Bullets title="What told the alternatives apart" items={r.discriminators} />}
          <Block title="Timeline" last>
            <Timeline items={r.timeline} />
          </Block>
        </div>

        <aside className="min-w-0 bg-surface-2/50 px-6 py-5">
          <Bullets title="Impact" items={r.impact} icon={<Scale size={13} />} />
          {r.verification.length > 0 && <Bullets title="Verification" items={r.verification} icon={<ListChecks size={13} />} />}
          {r.ruledOut.length > 0 && <Bullets title="Ruled out" items={r.ruledOut} icon={<ShieldX size={13} />} />}
          {r.correctionsReused.length > 0 && <Bullets title="Operator corrections reused" items={r.correctionsReused} />}
          {r.unknowns.length > 0 && <Bullets title="Still unknown" items={r.unknowns} icon={<CircleHelp size={13} />} />}
          <Block title="Action items" last>
            <ul className="flex flex-col gap-2.5">
              {r.actionItems.map((a, i) => (
                <li key={i} className="rounded-lg bg-surface px-3 py-2.5 shadow-[inset_0_0_0_1px_var(--line)]">
                  <div className="flex items-start gap-2">
                    <ClipboardList size={13} className="mt-[3px] flex-none text-accent-ink" />
                    <span className="text-[12.5px] font-medium leading-snug text-ink">{a.action}</span>
                  </div>
                  <div className="mt-1 pl-[21px] text-[11.5px] leading-snug text-ink-3">
                    <span className="mono text-ink-2">{a.owner}</span> · {a.why}
                  </div>
                </li>
              ))}
            </ul>
          </Block>
        </aside>
      </div>

      <details className="group border-t border-line">
        <summary className="flex cursor-pointer list-none items-center gap-2 px-6 py-3.5 text-[13px] font-semibold text-ink hover:bg-surface-2">
          <FileSearch size={14} className="text-ink-3" /> The same review as Markdown
          <span className="font-normal text-ink-4">· {r.markdown.split("\n").length} lines, ready to paste into a postmortem doc</span>
          <span className="ml-auto text-[12px] text-accent-ink group-open:hidden">Show</span>
          <span className="ml-auto hidden text-[12px] text-accent-ink group-open:inline">Hide</span>
        </summary>
        <div className="border-t border-line">
          <CodeTabs docs={[{ id: "md", label: "Markdown", filename: `${r.incidentId}-review.md`, text: r.markdown, note: "generated, not hand-written" }]} maxHeight={520} />
        </div>
      </details>
    </article>
  );
}

/** Consecutive identical entries (e.g. nine "agent step" lines) fold into one row with a count. */
function fold(items: PostIncidentReview["timeline"]) {
  const out: (PostIncidentReview["timeline"][number] & { n: number; until: string })[] = [];
  for (const t of items) {
    const last = out[out.length - 1];
    if (last && last.what === t.what && last.who === t.who) {
      last.n++;
      last.until = t.at;
    } else out.push({ ...t, n: 1, until: t.at });
  }
  return out;
}

const SHOWN = 12;

function Timeline({ items }: { items: PostIncidentReview["timeline"] }) {
  const rows = fold(items);
  const row = (t: ReturnType<typeof fold>[number], i: number) => {
    const ms = Date.parse(t.at);
    return (
      <li key={i} className="relative grid grid-cols-[64px_14px_minmax(0,1fr)] gap-x-2 py-1.5">
        <time className="num pt-px text-right text-[11.5px] text-ink-3" dateTime={t.at} title={`${dateLong(ms)} ${hhmmss(ms)} +06:00`}>
          {hhmmss(ms)}
        </time>
        <span className="relative z-[1] mt-[5px] h-2 w-2 justify-self-center rounded-full bg-surface shadow-[0_0_0_1.5px_var(--accent)]" />
        <span className="min-w-0 text-[12.5px] leading-snug">
          <span className="text-ink">{t.what}</span>
          {t.n > 1 && <span className="num ml-1.5 rounded bg-surface-3 px-1 text-[11px] font-semibold text-ink-2">×{t.n}</span>}
          <span className="mono ml-1.5 text-[11px] text-ink-4">{t.who}</span>
        </span>
      </li>
    );
  };
  return (
    <div className="relative">
      <span className="absolute bottom-2 left-[71px] top-2 w-px bg-line" aria-hidden="true" />
      <ol>{rows.slice(0, SHOWN).map(row)}</ol>
      {rows.length > SHOWN && (
        <details className="group">
          <summary className="relative z-[1] ml-[86px] mt-1 cursor-pointer list-none text-[12px] font-semibold text-accent-ink">
            <span className="group-open:hidden">Show the other {rows.length - SHOWN} events</span>
            <span className="hidden group-open:inline">Hide {rows.length - SHOWN} events</span>
          </summary>
          <ol className="mt-1">{rows.slice(SHOWN).map((t, i) => row(t, i + SHOWN))}</ol>
        </details>
      )}
      <div className="mt-2 pl-[86px] text-[11px] text-ink-4">{items.length} recorded events, times +06:00</div>
    </div>
  );
}

function Block({ title, children, last = false }: { title: string; children: React.ReactNode; last?: boolean }) {
  return (
    <section className={last ? "" : "mb-5"}>
      <h4 className="label mb-1.5 !text-[11px] uppercase !tracking-[0.06em]">{title}</h4>
      {children}
    </section>
  );
}

function Bullets({ title, items, icon }: { title: string; items: string[]; icon?: React.ReactNode }) {
  return (
    <Block title={title}>
      <ul className="flex flex-col gap-1.5">
        {items.map((x, i) => (
          <li key={i} className="flex gap-2 text-[12.5px] leading-relaxed text-ink-2">
            <span className="mt-[3px] flex-none text-ink-4">{icon ?? <span className="mt-[5px] block h-1 w-1 rounded-full bg-ink-4" />}</span>
            <span className="min-w-0 break-words">{x}</span>
          </li>
        ))}
      </ul>
    </Block>
  );
}

const VERDICT: Record<string, { label: string; tone: Tone }> = {
  correct: { label: "correct", tone: "ok" },
  correct_abstention: { label: "correctly abstained", tone: "ok" },
  wrong_cause: { label: "wrong cause", tone: "crit" },
  false_claim: { label: "false claim", tone: "crit" },
  missed_attribution: { label: "over-abstained", tone: "warn" },
  no_truth: { label: "no ground truth", tone: "mute" },
};

function Calibration({ c, policy }: { c: CalibrationView; policy: string }) {
  const r = c.report;
  const allGood = (x: { value: number | null }) => (x.value === 1 ? "ok" : x.value === null ? "mute" : "warn");
  return (
    <div className="flex flex-col gap-6">
      <SectionHead
        title="Is it right?"
        muted={`Scored on ${c.scenarios} replays.`}
        proves={
          <>
            the platform measures itself against ground truth taken from each fixture&apos;s own records, never from its own output. It counts how often a named
            cause is right, whether it abstains when the evidence is missing, and whether every evidence id it cites resolves to a stored record.
          </>
        }
        aside={<span className="pill pill-mute mono !text-[11px]">{policy}</span>}
      />
      <KpiStrip cols={5}>
        <Kpi label="Attribution precision" value={ratioPct(r.attributionPrecision)} tone={allGood(r.attributionPrecision)} sub={r.attributionPrecision.explanation} />
        <Kpi label="Correct abstention" value={ratioPct(r.correctAbstentionRate)} tone={allGood(r.correctAbstentionRate)} sub={r.correctAbstentionRate.explanation} />
        <Kpi label="Evidence-path validity" value={ratioPct(r.evidencePathValidity)} tone={allGood(r.evidencePathValidity)} sub={r.evidencePathValidity.explanation} />
        <Kpi label="Complete evidence paths" value={ratioPct(r.completeEvidencePaths)} sub={r.completeEvidencePaths.explanation} />
        <Kpi
          label="Over-abstention"
          value={ratioPct(r.overAbstentionRate)}
          tone={r.overAbstentionRate.value === 0 ? "ok" : r.overAbstentionRate.value === null ? "mute" : "warn"}
          sub={r.overAbstentionRate.explanation}
        />
      </KpiStrip>

      <section className="card rise overflow-hidden" aria-labelledby="cal-cases">
        <CardHead id="cal-cases" title="Case by case" sub="What each replay should have produced, what the platform decided, and whether every cited id exists." />
        <table className="mt-3 w-full text-[12.5px]">
          <thead>
            <tr className="border-y border-line bg-surface-2 text-left text-[11px] text-ink-4">
              <th className="py-2 pl-5 font-medium">Replay</th>
              <th className="py-2 font-medium">Ground truth</th>
              <th className="py-2 font-medium">Platform decided</th>
              <th className="py-2 font-medium">Verdict</th>
              <th className="py-2 text-right font-medium">Cited ids valid</th>
              <th className="py-2 pr-5 text-right font-medium">Metric + log + span</th>
            </tr>
          </thead>
          <tbody>
            {r.cases.map((x) => {
              const vd = VERDICT[x.verdict] ?? { label: x.verdict, tone: "mute" as Tone };
              return (
                <tr key={x.scenarioId} className="border-b border-line-2 last:border-0" title={x.explanation}>
                  <td className="py-2 pl-5">
                    <span className="inline-flex items-center gap-2">
                      <span className="grid h-5 w-5 place-items-center rounded-md bg-accent-soft text-[11px] font-bold text-accent-ink">{x.scenarioId}</span>
                      <span className="text-ink">{c.titles[x.scenarioId] ?? ""}</span>
                    </span>
                  </td>
                  <td className="py-2 text-ink-2">{x.expected === "attribute" ? "name the change" : x.expected === "external" ? "name the upstream" : x.expected === "abstain" ? "abstain" : x.expected}</td>
                  <td className="py-2 text-ink-2">{x.decision}</td>
                  <td className="py-2">
                    <span className={`pill pill-${vd.tone} !h-[20px] !text-[10.5px]`}>{vd.label}</span>
                  </td>
                  <td className={`num py-2 text-right ${x.validIds === x.citedIds ? "text-ink-2" : "font-semibold text-crit-ink"}`}>
                    {x.validIds}/{x.citedIds}
                  </td>
                  <td className="py-2 pr-5 text-right text-ink-3">{x.decision === "declined" ? "n/a, abstained" : x.completePath ? "yes" : "no"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </div>
  );
}
