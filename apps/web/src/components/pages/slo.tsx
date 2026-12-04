"use client";

import { useMemo, useRef, useState, useTransition } from "react";
import { Check, CornerDownLeft, Loader2, RotateCcw } from "lucide-react";
import type { SloEvaluation, TierResult } from "@ops/core";
import { burn, int, minutes, pctSmart } from "@/lib/format";
import { previewSlo, saveSlo } from "@/server/pages/slo-actions";
import type { DraftPolicy, RuleEffect, SloPreview } from "@/server/pages/slo";

const clockMs = () => performance.now();

const OBJECTIVES = [0.99, 0.995, 0.999, 0.9995, 0.9999];
const WINDOWS = [7, 28, 30];

const objLabel = (o: number) => `${+(o * 100).toFixed(2)}%`;
const oneIn = (o: number) => {
  const n = Math.round(1 / (1 - o));
  return `1 in ${int(n)}`;
};
const win = (m: number) => (m >= 1440 ? `${m / 1440}d` : m >= 60 ? `${m / 60}h` : `${m}m`);

function same(a: DraftPolicy, b: DraftPolicy) {
  return (
    a.objective === b.objective &&
    a.windowDays === b.windowDays &&
    a.historyAssumption === b.historyAssumption &&
    [...a.exclusions].sort().join() === [...b.exclusions].sort().join()
  );
}

export function SloEditor({
  scenarioId,
  scenarioTitle,
  version,
  saved,
  initial,
}: {
  scenarioId: string;
  scenarioTitle: string | null;
  version: number;
  saved: DraftPolicy;
  initial: SloPreview | null;
}) {
  const [draft, setDraft] = useState<DraftPolicy>(saved);
  const [preview, setPreview] = useState<SloPreview | null>(initial);
  const [baseline] = useState<SloPreview | null>(initial);
  const [err, setErr] = useState<string | null>(null);
  const [took, setTook] = useState<number | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [saving, startSave] = useTransition();
  const seq = useRef(0);

  const dirty = !same(draft, saved);

  const update = (next: DraftPolicy) => {
    setDraft(next);
    setSavedMsg(null);
    const my = ++seq.current;
    const t0 = clockMs();
    start(async () => {
      const r = await previewSlo(scenarioId, next);
      if (my !== seq.current) return;
      if (r.ok) {
        setPreview(r.preview);
        setErr(null);
        setTook(Math.round(clockMs() - t0));
      } else setErr(r.error);
    });
  };

  const toggle = (id: string) =>
    update({ ...draft, exclusions: draft.exclusions.includes(id) ? draft.exclusions.filter((x) => x !== id) : [...draft.exclusions, id] });

  const onSave = () =>
    startSave(async () => {
      const r = await saveSlo(draft);
      if (r.ok) setSavedMsg(`Saved as version ${r.version}. Every view now recomputes with it.`);
      else setErr(r.error);
    });

  const changes = useMemo(() => {
    const out: string[] = [];
    if (draft.objective !== saved.objective) out.push(`objective ${objLabel(saved.objective)} → ${objLabel(draft.objective)}`);
    if (draft.windowDays !== saved.windowDays) out.push(`window ${saved.windowDays}d → ${draft.windowDays}d`);
    if (draft.historyAssumption !== saved.historyAssumption) out.push(`history ${saved.historyAssumption} → ${draft.historyAssumption}`);
    for (const id of saved.exclusions) if (!draft.exclusions.includes(id)) out.push(`${id} off`);
    for (const id of draft.exclusions) if (!saved.exclusions.includes(id)) out.push(`${id} on`);
    return out;
  }, [draft, saved]);

  const e = preview?.evaluation ?? null;

  return (
    <div className="grid grid-cols-[minmax(0,1fr)_340px] items-start gap-6">
      {/* ------------------------------------------------ policy editor */}
      <section className="card rise overflow-hidden" aria-labelledby="policy-h">
        <div className="card-hd !pb-4">
          <div>
            <h2 id="policy-h" className="card-title">
              Policy
            </h2>
            <div className="card-sub">Edge request path. Edits preview instantly; nothing is stored until you save.</div>
          </div>
          <span className="pill pill-mute mono flex-none">v{version}</span>
        </div>

        <Field title="Objective" sub="Share of user requests that must succeed.">
          <div className="flex items-center gap-4">
            <div className="seg" role="radiogroup" aria-label="Objective">
              {OBJECTIVES.map((o) => (
                <button key={o} role="radio" aria-checked={draft.objective === o} data-on={draft.objective === o} onClick={() => update({ ...draft, objective: o })} className="num">
                  {objLabel(o)}
                </button>
              ))}
            </div>
            <span className="text-[12.5px] text-ink-3">
              allows <b className="num font-semibold text-ink">{oneIn(draft.objective)}</b> to fail
            </span>
          </div>
        </Field>

        <Field title="Budget window" sub="How long the allowance of failures has to last.">
          <div className="seg" role="radiogroup" aria-label="Budget window">
            {WINDOWS.map((d) => (
              <button key={d} role="radio" aria-checked={draft.windowDays === d} data-on={draft.windowDays === d} onClick={() => update({ ...draft, windowDays: d })} className="num">
                {d} days
              </button>
            ))}
          </div>
        </Field>

        <Field title="Before the data starts" sub="A replay covers minutes, alert windows cover hours. What filled the gap?">
          <div className="grid grid-cols-2 gap-2.5" role="radiogroup" aria-label="History assumption">
            {(
              [
                ["sustained", "It was the same", "The failure rate we see held for the whole long window. Pages sooner; the reading of Part I."],
                ["clean_prior", "It was healthy", "Time before the data was fine at the same traffic. Dilutes long windows; Part II errata #5."],
              ] as const
            ).map(([id, t, d]) => {
              const on = draft.historyAssumption === id;
              return (
                <button
                  key={id}
                  role="radio"
                  aria-checked={on}
                  onClick={() => update({ ...draft, historyAssumption: id })}
                  className={`rounded-xl px-3.5 py-3 text-left transition-shadow ${
                    on ? "bg-accent-soft-2 shadow-[inset_0_0_0_1.5px_var(--accent)]" : "bg-surface shadow-[inset_0_0_0_1px_var(--line-strong)] hover:shadow-[inset_0_0_0_1px_var(--ink-4)]"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span className={`grid h-4 w-4 place-items-center rounded-full ${on ? "bg-accent" : "shadow-[inset_0_0_0_1.5px_var(--line-strong)]"}`}>
                      {on && <span className="h-1.5 w-1.5 rounded-full bg-white dark:bg-[#03140d]" />}
                    </span>
                    <span className="text-[13px] font-semibold text-ink">{t}</span>
                    <span className="mono ml-auto text-[10.5px] text-ink-4">{id}</span>
                  </div>
                  <div className="mt-1.5 pl-6 text-[12px] leading-snug text-ink-3">{d}</div>
                </button>
              );
            })}
          </div>
        </Field>

        <div className="border-t border-line px-5 pb-2 pt-4">
          <div className="flex items-baseline justify-between">
            <div>
              <div className="text-[13px] font-semibold text-ink">What we leave out</div>
              <div className="mt-0.5 text-[12.5px] text-ink-3">Each rule removes traffic no customer felt. Flip one to see the number without it.</div>
            </div>
            <span className="label flex-none">in replay {scenarioId}</span>
          </div>
          <ul className="mt-3">
            {(preview?.rules ?? []).map((r) => (
              <RuleRow key={r.ruleId} r={r} onToggle={() => toggle(r.ruleId)} allowed={e?.allowedErrorRate ?? 0.001} current={e?.measured.errorRate ?? 0} pending={pending} />
            ))}
            {!preview && <li className="py-6 text-center text-[13px] text-ink-3">Replay a scenario to see what each rule removes.</li>}
          </ul>
        </div>

        {/* save bar */}
        <div
          className={`flex min-h-[60px] items-center gap-3 border-t px-5 py-3 transition-colors ${
            dirty ? "border-accent/30 bg-accent-soft-2" : "border-line bg-surface-2"
          }`}
        >
          {err ? (
            <span className="text-[12.5px] font-medium text-crit-ink" role="alert">
              {err}
            </span>
          ) : savedMsg ? (
            <span className="flex items-center gap-2 text-[12.5px] font-medium text-accent-ink" role="status">
              <Check size={15} /> {savedMsg}
            </span>
          ) : dirty ? (
            <span className="min-w-0 truncate text-[12.5px] text-ink-2">
              <b className="font-semibold text-ink">Draft</b> · {changes.join(" · ")}
            </span>
          ) : (
            <span className="text-[12.5px] text-ink-3">Matches stored version {version}.</span>
          )}
          <div className="ml-auto flex flex-none items-center gap-2">
            <button className="btn btn-ghost" disabled={!dirty || saving} onClick={() => update(saved)}>
              <RotateCcw size={14} /> Discard
            </button>
            <button className="btn btn-primary" disabled={!dirty || saving} onClick={onSave}>
              {saving ? <Loader2 size={14} className="animate-spin" /> : <CornerDownLeft size={14} />}
              Save as v{version + 1}
            </button>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------ live recompute */}
      <aside className="sticky top-[76px] flex flex-col gap-4">
        <LiveResult e={e} base={baseline?.evaluation ?? null} dirty={dirty} pending={pending} took={took} scenarioId={scenarioId} scenarioTitle={scenarioTitle} />
      </aside>

      {/* ------------------------------------------------ burn ladder */}
      <section className="card rise col-span-2 overflow-hidden" aria-labelledby="ladder-h">
        <div className="card-hd">
          <div>
            <h2 id="ladder-h" className="card-title">
              Burn-rate ladder
            </h2>
            <div className="card-sub">A tier pages only when its long and its short window both burn faster than the threshold.</div>
          </div>
          {e && (
            <span className={`pill ${e.decision === "page" ? "pill-crit" : e.decision === "ticket" ? "pill-warn" : "pill-ok"}`}>
              <span className="dot" />
              {e.decision === "none" ? "nobody is paged" : e.firing ? `tier ${e.firing.tier} ${e.decision}s` : e.decision}
            </span>
          )}
        </div>
        {e ? <LadderTable e={e} pending={pending} /> : <div className="px-5 py-10 text-center text-[13px] text-ink-3">No replay to evaluate yet.</div>}
        {e && (
          <div className="border-t border-line bg-surface-2 px-5 py-3 text-[12px] leading-relaxed text-ink-3">
            <b className="font-semibold text-ink-2">Coverage</b> is the share of each window the replay actually observed. {e.assumptionNote} Burn{" "}
            = error rate ÷ allowed error rate ({pctSmart(e.allowedErrorRate)}).
          </div>
        )}
      </section>
    </div>
  );
}

function Field({ title, sub, children }: { title: string; sub: string; children: React.ReactNode }) {
  return (
    <div className="border-t border-line px-5 py-4">
      <div className="flex items-baseline gap-2">
        <div className="text-[13px] font-semibold text-ink">{title}</div>
        <div className="truncate text-[12.5px] text-ink-3">{sub}</div>
      </div>
      <div className="mt-3 min-w-0">{children}</div>
    </div>
  );
}

function Switch({ on, onClick, label }: { on: boolean; onClick: () => void; label: string }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={onClick}
      className={`relative h-[20px] w-[34px] flex-none rounded-full transition-colors ${on ? "bg-accent" : "bg-line-strong"}`}
    >
      <span
        className={`absolute top-[2px] h-4 w-4 rounded-full bg-white shadow-[0_1px_2px_rgb(0_0_0/0.25)] transition-[left] duration-200 ${on ? "left-[16px]" : "left-[2px]"}`}
      />
    </button>
  );
}

function RuleRow({ r, onToggle, allowed, current, pending }: { r: RuleEffect; onToggle: () => void; allowed: number; current: number; pending: boolean }) {
  const n = r.enabled ? r.removed : r.wouldRemove;
  const same = Math.abs(r.flippedErrorRate - current) < 1e-12;
  const bad = !same && r.flippedErrorRate > allowed;
  return (
    <li className="grid grid-cols-[34px_minmax(0,1fr)_96px_128px] items-center gap-x-4 border-t border-line-2 py-3 first:border-t-0">
      <Switch on={r.enabled} onClick={onToggle} label={`${r.label}: ${r.enabled ? "on" : "off"}`} />
      <div className="min-w-0">
        <div className={`text-[13px] font-medium ${r.enabled ? "text-ink" : "text-ink-3"}`}>{r.label}</div>
        <div className="mono mt-0.5 truncate text-[11.5px] text-ink-3" title={r.reason}>
          {r.reason}
        </div>
      </div>
      <div className="text-right">
        <div className={`num text-[13px] font-semibold ${n ? "text-ink" : "text-ink-4"}`}>{n ? `−${int(n)}` : "0"}</div>
        <div className="text-[11px] text-ink-4">{r.enabled ? "removed" : "would remove"}</div>
      </div>
      <div className={`text-right transition-opacity ${pending ? "opacity-50" : ""}`}>
        <div className={`num text-[13px] font-semibold ${bad ? "text-crit-ink" : same ? "text-ink-4" : "text-ink-2"}`}>{pctSmart(r.flippedErrorRate)}</div>
        <div className="text-[11px] text-ink-4">{same ? "no difference here" : r.enabled ? "without it" : "with it"}</div>
      </div>
    </li>
  );
}

function Delta({ now, was }: { now: number; was: number }) {
  if (Math.abs(now - was) < 1e-12) return null;
  const up = now > was;
  return (
    <span className={`num text-[11.5px] font-semibold ${up ? "text-crit-ink" : "text-accent-ink"}`}>
      {up ? "▲" : "▼"} was {pctSmart(was)}
    </span>
  );
}

function LiveResult({
  e,
  base,
  dirty,
  pending,
  took,
  scenarioId,
  scenarioTitle,
}: {
  e: SloEvaluation | null;
  base: SloEvaluation | null;
  dirty: boolean;
  pending: boolean;
  took: number | null;
  scenarioId: string;
  scenarioTitle: string | null;
}) {
  if (!e) {
    return (
      <div className="card p-5 text-[13px] text-ink-3">
        No replay is stored for scenario {scenarioId} yet. Open the Overview to replay it; this panel then recomputes as you edit.
      </div>
    );
  }
  const allowed = e.allowedErrorRate;
  const scaleMax = Math.max(e.raw.errorRate, e.measured.errorRate, allowed) * 1.08 || 0.01;
  const bar = (v: number) => `${Math.min(100, (v / scaleMax) * 100)}%`;
  const fastest = e.tiers.reduce<TierResult | null>((m, t) => (!m || t.long.burn > m.long.burn ? t : m), null);
  const consumed = e.budget.consumedFraction;

  return (
    <div className="card overflow-hidden">
      <div className="flex items-center justify-between px-5 pt-4">
        <div className="eyebrow">
          Replay {scenarioId} · {dirty ? "draft" : "stored policy"}
        </div>
        <span className="flex items-center gap-1.5 text-[11px] text-ink-4" aria-live="polite">
          {pending ? (
            <>
              <Loader2 size={12} className="animate-spin" /> recomputing
            </>
          ) : took !== null ? (
            <span className="num">recomputed in {took} ms</span>
          ) : (
            <span>{int(e.raw.total)} attempts</span>
          )}
        </span>
      </div>
      <div className={`px-5 pb-5 pt-2 transition-opacity ${pending ? "opacity-60" : ""}`}>
        {scenarioTitle && <div className="truncate text-[12.5px] text-ink-3">{scenarioTitle}</div>}
        <div className="mt-3 label">Users felt</div>
        <div className="mt-1 flex items-baseline gap-2.5">
          <span className={`num text-[34px] font-semibold leading-none tracking-[-0.035em] ${e.measured.errorRate > allowed ? "text-crit-ink" : "text-ink"}`}>
            {pctSmart(e.measured.errorRate)}
          </span>
          {base && <Delta now={e.measured.errorRate} was={base.measured.errorRate} />}
        </div>
        <div className="num mt-1 text-[12px] text-ink-3">
          {int(e.measured.bad)} of {int(e.measured.total)} user requests failed
        </div>

        {/* raw vs user-visible vs allowed */}
        <div className="mt-4 flex flex-col gap-2.5">
          <Bar label="Dashboard counted" value={pctSmart(e.raw.errorRate)} width={bar(e.raw.errorRate)} tick={bar(allowed)} cls="bg-[var(--chart-raw)]" />
          <Bar label="Users felt" value={pctSmart(e.measured.errorRate)} width={bar(e.measured.errorRate)} tick={bar(allowed)} cls={e.measured.errorRate > allowed ? "bg-crit" : "bg-accent"} />
          <div className="flex items-center gap-2 text-[11.5px] text-ink-3">
            <span className="h-[9px] w-[2px] rounded bg-crit" /> allowed {pctSmart(allowed)} ({oneIn(e.policy.objective)})
          </div>
        </div>

        <div className="mt-5 grid grid-cols-2 divide-x divide-line overflow-hidden rounded-xl bg-surface-2 shadow-[inset_0_0_0_1px_var(--line)]">
          <Mini label="Fastest burn" value={fastest ? burn(fastest.long.burn) : "—"} sub={fastest ? `tier ${fastest.tier} · ${win(fastest.long.minutes)} window` : ""} tone={fastest && fastest.long.burn >= fastest.threshold ? "crit" : undefined} />
          <Mini
            label="Decision"
            value={e.decision === "none" ? "Quiet" : e.decision === "page" ? "Page" : "Ticket"}
            sub={e.firing ? `tier ${e.firing.tier} ≥ ${e.firing.threshold}×` : "no tier over threshold"}
            tone={e.decision === "page" ? "crit" : e.decision === "ticket" ? "warn" : "ok"}
          />
        </div>

        <div className="mt-5">
          <div className="flex items-baseline justify-between">
            <span className="label">Error budget · {e.policy.windowDays} days</span>
            <span className="num text-[12px] font-semibold text-ink">{pctSmart(e.budget.remainingFraction)} left</span>
          </div>
          <div className="relative mt-2 h-2 overflow-hidden rounded-full bg-surface-3">
            <div className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: `${Math.max(0, Math.min(100, e.budget.remainingFraction * 100))}%` }} />
            <div className="absolute inset-y-0 rounded-r-full bg-crit" style={{ left: `${Math.max(0, 100 - consumed * 100)}%`, width: `${Math.min(100, consumed * 100)}%` }} />
          </div>
          <div className="num mt-1.5 text-[11.5px] leading-snug text-ink-3">
            This replay spent {int(e.budget.consumedFailures)} of {int(Math.round(e.budget.allowedFailures))} allowed failures ({pctSmart(consumed)}) at{" "}
            {int(Math.round(e.budget.requestRatePerSec))} req/s.
          </div>
        </div>
      </div>
    </div>
  );
}

function Bar({ label, value, width, tick, cls }: { label: string; value: string; width: string; tick: string; cls: string }) {
  return (
    <div>
      <div className="flex items-baseline justify-between text-[12px]">
        <span className="text-ink-2">{label}</span>
        <span className="num font-semibold text-ink">{value}</span>
      </div>
      <div className="relative mt-1 h-1.5 rounded-full bg-surface-3">
        <div className={`h-full rounded-full transition-[width] duration-500 ${cls}`} style={{ width, minWidth: 2 }} />
        <span className="absolute -inset-y-[3px] w-[2px] rounded bg-crit" style={{ left: tick }} />
      </div>
    </div>
  );
}

function Mini({ label, value, sub, tone }: { label: string; value: string; sub: string; tone?: "crit" | "warn" | "ok" }) {
  const c = tone === "crit" ? "text-crit-ink" : tone === "warn" ? "text-warn-ink" : tone === "ok" ? "text-accent-ink" : "text-ink";
  return (
    <div className="px-3.5 py-3">
      <div className="label">{label}</div>
      <div className={`num mt-1 text-[18px] font-semibold leading-none tracking-[-0.02em] ${c}`}>{value}</div>
      <div className="mt-1 truncate text-[11px] text-ink-4">{sub}</div>
    </div>
  );
}

function LadderTable({ e, pending }: { e: SloEvaluation; pending: boolean }) {
  const cols = "grid-cols-[120px_minmax(0,1fr)_minmax(0,1fr)_84px_92px]";
  return (
    <div className={`mt-3 transition-opacity ${pending ? "opacity-60" : ""}`}>
      <div className={`grid ${cols} gap-x-5 border-y border-line bg-surface-2 px-5 py-2 text-[11.5px] font-medium text-ink-3`}>
        <span>Tier</span>
        <span>Long window</span>
        <span>Short window</span>
        <span className="text-right">Threshold</span>
        <span className="text-right">Decision</span>
      </div>
      {e.tiers.map((t) => (
        <div key={t.tier} className={`grid ${cols} items-center gap-x-5 border-b border-line-2 px-5 py-3 last:border-b-0 ${t.fires ? "bg-crit-soft/40" : ""}`}>
          <div>
            <div className="text-[13px] font-semibold text-ink">Tier {t.tier}</div>
            <div className="text-[11.5px] text-ink-3">{t.action === "page" ? "pages on-call" : "opens a ticket"}</div>
          </div>
          <WindowCell w={t.long} threshold={t.threshold} />
          <WindowCell w={t.short} threshold={t.threshold} />
          <div className="num text-right text-[13px] font-semibold text-ink-2">{t.threshold}×</div>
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
    </div>
  );
}

function WindowCell({ w, threshold }: { w: TierResult["long"]; threshold: number }) {
  const over = w.burn >= threshold;
  // log scale 0.1× … 1000×
  const pos = (v: number) => ((Math.log10(Math.max(0.1, Math.min(1000, v))) + 1) / 4) * 100;
  return (
    <div className="min-w-0">
      <div className="flex items-baseline gap-2">
        <span className="mono text-[12px] font-semibold text-ink">{win(w.minutes)}</span>
        <span className={`num text-[13px] font-semibold ${over ? "text-crit-ink" : "text-ink"}`}>{burn(w.burn)}</span>
        <span className="num truncate text-[11.5px] text-ink-3">
          {pctSmart(w.errorRate)} · {w.coverage < 1 ? `${Math.max(0.1, +(w.coverage * 100).toFixed(1))}% seen` : "fully seen"}
        </span>
      </div>
      <div className="relative mt-1.5 h-1.5 rounded-full bg-surface-3" title={`${minutes(w.minutes)} window, ${int(w.counts.total)} requests, ${int(w.counts.bad)} failed`}>
        <div className={`absolute inset-y-0 left-0 rounded-full ${over ? "bg-crit" : "bg-accent"}`} style={{ width: `${pos(w.burn)}%` }} />
        <span className="absolute -inset-y-1 w-px bg-ink-3" style={{ left: `${pos(threshold)}%` }} />
      </div>
    </div>
  );
}
