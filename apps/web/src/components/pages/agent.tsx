// Agent page building blocks (server-rendered): trajectory timeline, outcome, autonomy ladder, flags, faults.

import Link from "next/link";
import { Fragment } from "react";
import {
  Ban,
  Check,
  CircleStop,
  Eye,
  Flag,
  Hammer,
  OctagonX,
  Power,
  RotateCcw,
  ScanSearch,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import type { AgentRun, AttributionProposal, DeclinedAttribution, GuardDecision, TrajectoryStep } from "@ops/core";
import { int } from "@/lib/format";
import type { AgentPageData } from "@/server/pages/agent";
import { ObjRef, ValueChange } from "./badges";

/* ------------------------------------------------------------------ trajectory */

const STAGE: Record<string, { label: string; icon: React.ComponentType<{ size?: number; strokeWidth?: number }>; dot: string; text: string }> = {
  observe: { label: "Observe", icon: Eye, dot: "bg-info-soft text-info-ink", text: "text-info-ink" },
  plan: { label: "Plan", icon: Sparkles, dot: "bg-surface-3 text-ink-2", text: "text-ink-2" },
  act: { label: "Act", icon: Hammer, dot: "bg-accent-soft text-accent-ink", text: "text-accent-ink" },
  reflect: { label: "Reflect", icon: RotateCcw, dot: "bg-warn-soft text-warn-ink", text: "text-warn-ink" },
  control: { label: "Control", icon: Power, dot: "bg-crit-soft text-crit-ink", text: "text-crit-ink" },
};

export function Trajectory({ run, startedMs }: { run: AgentRun; startedMs: number }) {
  const t0 = run.trajectory[0]?.atMs ?? startedMs;
  return (
    <ol className="relative" aria-label="Agent trajectory">
      <span className="absolute bottom-4 left-[15px] top-4 w-px bg-line" aria-hidden="true" />
      {run.trajectory.map((s, i) => (
        <Step key={s.n} s={s} t0={t0} i={i} last={i === run.trajectory.length - 1} />
      ))}
    </ol>
  );
}

function Step({ s, t0, i, last }: { s: TrajectoryStep; t0: number; i: number; last: boolean }) {
  const st = STAGE[s.stage] ?? STAGE.plan;
  const Icon = st.icon;
  const bad = s.guardrails.some((g) => g.verdict === "reject" || g.verdict === "stop");
  const flagged = s.guardrails.some((g) => g.verdict === "flag");
  return (
    <li className={`rise relative grid grid-cols-[32px_minmax(0,1fr)] gap-x-4 ${last ? "" : "pb-3"}`} style={{ animationDelay: `${Math.min(i, 20) * 35}ms` }}>
      <span className={`relative z-[1] mt-2 grid h-8 w-8 place-items-center rounded-full shadow-[0_0_0_4px_var(--canvas)] ${st.dot}`}>
        <Icon size={14} strokeWidth={2.2} />
      </span>
      <div
        className={`min-w-0 rounded-xl bg-surface px-4 py-3 shadow-card ${
          bad ? "shadow-[0_0_0_1px_color-mix(in_oklab,var(--crit)_45%,transparent),var(--shadow-card)]" : flagged ? "shadow-[0_0_0_1px_color-mix(in_oklab,var(--warn)_45%,transparent),var(--shadow-card)]" : ""
        }`}
      >
        <div className="flex items-center gap-2">
          <span className="mono text-[11px] font-semibold text-ink-4">#{String(s.n).padStart(2, "0")}</span>
          <span className={`text-[11.5px] font-semibold uppercase tracking-[0.05em] ${st.text}`}>{st.label}</span>
          {s.tool && (
            <span className="mono rounded-md bg-surface-3 px-1.5 py-[1px] text-[11.5px] font-semibold text-ink">{s.tool}</span>
          )}
          <span className="ml-auto flex flex-none items-center gap-3 text-[11px] text-ink-4">
            <span className="num" title="Time since the run started">
              +{int(Math.max(0, s.atMs - t0))} ms
            </span>
            <span className="num" title="Tokens used by this step">
              {s.tokens ? `${int(s.tokens)} tok` : "0 tok"}
            </span>
            <span className="num" title="Step duration">
              {int(s.durationMs)} ms
            </span>
          </span>
        </div>
        <p className="mt-1 text-[13px] leading-snug text-ink">{s.reasoningSummary}</p>
        {s.args && Object.keys(s.args).length > 0 && <Args args={s.args} />}
        {s.resultSummary && (
          <p className="mt-1.5 flex gap-1.5 text-[12.5px] leading-snug text-ink-2">
            <span className="text-ink-4">→</span>
            <span className="min-w-0 break-words">{s.resultSummary}</span>
          </p>
        )}
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          {s.guardrails.map((g, k) => (
            <Guard key={k} g={g} />
          ))}
          <span className="mono ml-auto flex items-center gap-2.5 text-[10.5px] text-ink-4">
            {s.adapter && <span>via {s.adapter.replace(/ \(degraded:.*\)$/, "")}</span>}
            <span title="Digest of this step's input">in {s.inputDigest.slice(0, 10)}</span>
          </span>
        </div>
        {s.guardrails
          .filter((g) => g.verdict !== "pass")
          .map((g, k) => (
            <div key={k} className="mono mt-1.5 rounded-md bg-surface-2 px-2 py-1 text-[11px] leading-snug text-ink-2 shadow-[inset_0_0_0_1px_var(--line)]">
              <span className="font-semibold text-ink">{g.guard}</span> {g.detail}
            </div>
          ))}
      </div>
    </li>
  );
}

function Args({ args }: { args: Record<string, unknown> }) {
  const one = JSON.stringify(args);
  return (
    <details className="group mt-2 rounded-lg bg-surface-2 shadow-[inset_0_0_0_1px_var(--line)] open:bg-surface-2">
      <summary className="mono flex cursor-pointer list-none items-center gap-2 px-2.5 py-1.5 text-[11.5px] text-ink-2 [&::-webkit-details-marker]:hidden">
        <span className="text-ink-4 transition-transform group-open:rotate-90">›</span>
        <span className="truncate">{one}</span>
      </summary>
      <pre className="mono max-h-[260px] overflow-auto border-t border-line px-3 py-2 text-[11.5px] leading-relaxed text-ink">{JSON.stringify(args, null, 2)}</pre>
    </details>
  );
}

export function Guard({ g }: { g: GuardDecision }) {
  const m = {
    pass: { cls: "bg-surface-3 text-ink-3", icon: <Check size={10} strokeWidth={3} /> },
    flag: { cls: "bg-warn-soft text-warn-ink", icon: <Flag size={10} strokeWidth={2.6} /> },
    reject: { cls: "bg-crit-soft text-crit-ink", icon: <X size={10} strokeWidth={3} /> },
    stop: { cls: "bg-crit text-white dark:text-[#1a0005]", icon: <CircleStop size={10} strokeWidth={2.6} /> },
  }[g.verdict];
  return (
    <span className={`mono inline-flex h-[20px] items-center gap-1 rounded-md px-1.5 text-[11px] font-semibold ${m.cls}`} title={g.detail}>
      {m.icon}
      {g.guard}
      <span className="font-normal opacity-75">{g.verdict}</span>
    </span>
  );
}

/* ------------------------------------------------------------------ outcome */

const STATUS: Record<string, { label: string; cls: string; text: string }> = {
  proposed: { label: "Proposed · waiting for a human", cls: "pill-ok", text: "The agent proposes; a named human confirms. Nothing was changed." },
  declined: { label: "Declined to attribute", cls: "pill-warn", text: "The evidence does not support a specific cause, so it said so instead of guessing." },
  escalated: { label: "Escalated to a human", cls: "pill-crit", text: "A guardrail or budget stopped the run. A human owns the incident from here." },
  stopped: { label: "Stopped by kill switch", cls: "pill-crit", text: "A human pulled the kill switch. Autonomy dropped to L0 and the run ended." },
};

export function statusOf(run: AgentRun) {
  return STATUS[run.status] ?? STATUS.escalated;
}

export function Outcome({ d }: { d: AgentPageData }) {
  const run = d.run;
  const att = run.attribution as (AttributionProposal | DeclinedAttribution) | undefined;
  const pr = run.prPreview as { title?: string; branch?: string; diff?: string[]; dry_run?: boolean; repository?: string } | undefined;
  return (
    <section className="card overflow-hidden" aria-labelledby="outcome-h">
      <div className="px-5 pt-4">
        <div className="eyebrow">What came out</div>
        <h2 id="outcome-h" className="mt-1.5 text-[15px] font-semibold tracking-[-0.01em] text-ink">
          {att && !att.declined ? "A proposal, not an action." : att?.declined ? "An honest “not sure”." : "Nothing reached a human as a proposal."}
        </h2>
      </div>

      {att && !att.declined && (
        <div className="mx-5 mt-3 rounded-lg bg-surface-2 p-3 shadow-[inset_0_0_0_1px_var(--line)]">
          <div className="label">Attribution</div>
          <div className="mt-1">
            <ObjRef kind={att.object_kind} name={att.object_name} />
          </div>
          <div className="mono mt-1 truncate text-[11.5px] text-ink-3" title={att.field}>
            {att.field}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <ValueChange from={att.previous_value} to={att.current_value} />
            <span className="mono rounded-md bg-surface-3 px-1.5 text-[11px] font-semibold text-ink-2">{att.change_event}</span>
          </div>
          {att.evidence_ids?.length > 0 && (
            <div className="mt-2.5 flex flex-wrap gap-1">
              {att.evidence_ids.map((id) => (
                <span key={id} className="mono rounded bg-accent-soft px-1 text-[10.5px] font-semibold text-accent-ink">
                  {id}
                </span>
              ))}
            </div>
          )}
          {att.intent_reading && <div className="mt-2.5 text-[12px] leading-snug text-ink-2">Intent: {att.intent_reading}</div>}
        </div>
      )}
      {att?.declined && (
        <div className="mx-5 mt-3 rounded-lg bg-warn-soft/60 p-3">
          <div className="label">Missing evidence</div>
          <ul className="mt-1 list-disc pl-4 text-[12px] leading-snug text-ink-2">
            {att.missing_evidence.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </div>
      )}

      {run.plan && run.plan.actions.length > 0 && (
        <div className="mt-4 border-t border-line px-5 py-3.5">
          <div className="label">Proposed plan</div>
          <ol className="mt-2 flex flex-col gap-2">
            {run.plan.actions.map((a, i) => (
              <li key={i} className="grid grid-cols-[22px_minmax(0,1fr)] gap-x-2">
                <span className="num grid h-[22px] w-[22px] place-items-center rounded-md bg-surface-3 text-[11px] font-semibold text-ink-2">{i + 1}</span>
                <div className="min-w-0">
                  <div className="flex items-baseline gap-2">
                    <span className="text-[12.5px] font-semibold text-ink">{a.kind.replace(/_/g, " ")}</span>
                    <span className="num text-[11px] text-ink-4" title="Rung on the recovery ladder: lower is less invasive">
                      ladder rung {a.ladder_level}
                    </span>
                  </div>
                  <div className="mono truncate text-[11px] text-ink-3" title={a.target}>
                    {a.target}
                    {a.to_value ? ` → ${a.to_value}` : ""}
                  </div>
                  <div className="text-[11.5px] leading-snug text-ink-3">{a.rationale}</div>
                </div>
              </li>
            ))}
          </ol>
        </div>
      )}

      {pr?.diff && (
        <div className="border-t border-line px-5 py-3.5">
          <div className="flex items-center gap-2">
            <span className="label">Revert pull request</span>
            {pr.dry_run && <span className="pill pill-info !h-[18px] !text-[10.5px]">dry run</span>}
          </div>
          {pr.title && <div className="mt-1 text-[12.5px] font-medium text-ink">{pr.title}</div>}
          {pr.branch && <div className="mono text-[11px] text-ink-4">{pr.branch}</div>}
          <div className="diff mt-2 overflow-hidden rounded-lg bg-surface-2 py-1 shadow-[inset_0_0_0_1px_var(--line)]">
            {pr.diff.map((l, i) => {
              const kind = l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : "";
              return (
                <div key={i} className={`ln ${kind} !grid-cols-[18px_1fr] !text-[11.5px]`}>
                  <span className="!pr-0 !text-center">{kind === "add" ? "+" : kind === "del" ? "−" : ""}</span>
                  {/* break long dotted paths at segment boundaries, not mid-word */}
                  <span className="[overflow-wrap:anywhere]">
                    {l
                      .replace(/^[+-]\s?/, "")
                      .split(/(?<=\.)/)
                      .map((seg, k) => (
                        <Fragment key={k}>
                          {k > 0 && <wbr />}
                          {seg}
                        </Fragment>
                      ))}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {!att && !run.plan && (
        <p className="px-5 pb-4 pt-2 text-[12.5px] leading-relaxed text-ink-2">
          Every output was rejected or the run was stopped before a proposal. That is the guardrails working: nothing from this run can be
          executed.
        </p>
      )}
      <div className="h-4" />
    </section>
  );
}

/* ------------------------------------------------------------------ autonomy + kill switch */

const LEVELS = [
  { id: "L0", name: "Observe", text: "Reads telemetry and changes. Cannot propose anything." },
  { id: "L1", name: "Propose", text: "May record an attribution and a plan for a human to confirm." },
  { id: "L2", name: "Prepare", text: "May also draft a revert PR, as a dry run only. A human merges." },
  { id: "L3", name: "Act", text: "May open the PR for real, still behind every safety gate." },
] as const;

export function AutonomyLadder({ d, hrefFor }: { d: AgentPageData; hrefFor: (level: string) => string }) {
  const cur = d.kill && d.run.status === "stopped" ? "L0" : d.level;
  return (
    <section className="card overflow-hidden" aria-labelledby="auto-h">
      <div className="card-hd">
        <div>
          <h2 id="auto-h" className="card-title">
            Autonomy
          </h2>
          <div className="card-sub">What the agent may do. Checked before every tool call.</div>
        </div>
      </div>
      <ol className="mt-3 px-3 pb-3">
        {LEVELS.map((l) => {
          const on = l.id === cur;
          const tools = d.tools.filter((t) => t.minLevel === l.id);
          return (
            <li key={l.id}>
              <Link
                href={hrefFor(l.id)}
                scroll={false}
                aria-current={on ? "true" : undefined}
                className={`grid grid-cols-[32px_minmax(0,1fr)] gap-x-2.5 rounded-lg px-2 py-2 transition-colors ${on ? "bg-accent-soft" : "hover:bg-surface-2"}`}
              >
                <span
                  className={`mono grid h-7 w-8 place-items-center rounded-md text-[11.5px] font-bold ${on ? "bg-accent text-white dark:text-[#03140d]" : "bg-surface-3 text-ink-2"}`}
                >
                  {l.id}
                </span>
                <span className="min-w-0">
                  <span className={`block text-[12.5px] font-semibold ${on ? "text-accent-ink" : "text-ink"}`}>{l.name}</span>
                  <span className="block text-[11.5px] leading-snug text-ink-3">{l.text}</span>
                  {tools.length > 0 && (
                    <span className="mt-1 flex flex-wrap gap-1">
                      {tools.map((t) => (
                        <span key={t.name} className="mono rounded bg-surface-3 px-1 text-[10px] text-ink-2" title={t.description}>
                          {t.name}
                        </span>
                      ))}
                    </span>
                  )}
                </span>
              </Link>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function KillSwitch({ d, href }: { d: AgentPageData; href: string }) {
  return (
    <section className="card overflow-hidden" aria-labelledby="kill-h">
      <div className="flex items-start gap-3 px-5 py-4">
        <span className={`grid h-9 w-9 flex-none place-items-center rounded-xl ${d.kill ? "bg-crit text-white dark:text-[#1a0005]" : "bg-crit-soft text-crit-ink"}`}>
          <OctagonX size={17} />
        </span>
        <div className="min-w-0">
          <h2 id="kill-h" className="card-title">
            Kill switch
          </h2>
          <p className="mt-1 text-[12.5px] leading-relaxed text-ink-2">
            Read before every step. When pulled, autonomy drops to L0 at once, the run stops on its next step, and nothing is proposed or written
            after it.
          </p>
          <Link href={href} scroll={false} className={`btn mt-3 ${d.kill ? "btn-outline" : "btn-outline !text-crit-ink"}`}>
            <Power size={14} /> {d.kill ? "Run again without it" : "Pull it at step 3"}
          </Link>
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ injection flags */

export function InjectionFlags({ run }: { run: AgentRun }) {
  if (!run.injectionFlags.length) return null;
  return (
    <section className="card overflow-hidden" aria-labelledby="inj-h">
      <div className="card-hd">
        <div>
          <h2 id="inj-h" className="card-title flex items-center gap-2">
            <ShieldAlert size={15} className="text-warn" /> Prompt injection flagged
          </h2>
          <div className="card-sub">Text in the evidence that tried to give the agent orders. Treated as data, never followed.</div>
        </div>
        <span className="pill pill-warn num flex-none">{run.injectionFlags.length}</span>
      </div>
      <ul className="mt-3 px-5 pb-4">
        {run.injectionFlags.map((f, i) => (
          <li key={i} className="border-t border-line-2 py-3 first:border-t-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="pill pill-mute !h-[18px] !text-[10.5px]">{f.sourceKind}</span>
              <span className="mono text-[11.5px] font-semibold text-ink">{f.sourceId}</span>
              <span className="mono text-[11px] text-ink-4">{f.field}</span>
              <span className="mono ml-auto rounded bg-warn-soft px-1 text-[10.5px] text-warn-ink">{f.pattern}</span>
            </div>
            <blockquote className="mono mt-2 rounded-md bg-surface-2 px-2.5 py-1.5 text-[11.5px] leading-snug text-ink-2 shadow-[inset_2px_0_0_var(--warn)]">
              {f.snippet}
            </blockquote>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ------------------------------------------------------------------ faulty model outputs */

export function FaultTable({ faults }: { faults: NonNullable<AgentPageData["faults"]> }) {
  return (
    <section className="card overflow-hidden" aria-labelledby="fault-h">
      <div className="card-hd">
        <div>
          <h2 id="fault-h" className="card-title flex items-center gap-2">
            <ScanSearch size={15} className="text-ink-3" /> Faulty model outputs
          </h2>
          <div className="card-sub">A scripted model that returns broken answers. Each must be caught by the named guardrail.</div>
        </div>
        <span className="pill pill-ok num flex-none">
          {faults.filter((f) => f.consumed && f.caught).length}/{faults.filter((f) => f.consumed).length} caught
        </span>
      </div>
      <ul className="mt-3 border-t border-line">
        {faults.map((f) => (
          <li key={f.n} className={`grid grid-cols-[20px_minmax(0,1fr)_auto] items-start gap-x-2.5 border-b border-line-2 px-5 py-2.5 last:border-b-0 ${f.consumed ? "" : "opacity-50"}`}>
            <span className="num pt-[1px] text-[11.5px] text-ink-4">{f.n}</span>
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-ink">{f.fault.replace(/_/g, " ")}</div>
              <div className="mono mt-0.5 truncate text-[10.5px] text-ink-3" title={f.got.join(", ")}>
                {f.consumed ? (f.got.length ? f.got.join(" · ") : "no guardrail fired") : "never called: the run had already stopped"}
              </div>
            </div>
            <span>
              {!f.consumed ? (
                <span className="text-[11px] text-ink-4">unused</span>
              ) : f.caught ? (
                <span className="pill pill-ok !h-5 !px-1.5 !text-[10.5px]">
                  <Check size={10} strokeWidth={3} /> caught
                </span>
              ) : (
                <span className="pill pill-crit !h-5 !px-1.5 !text-[10.5px]">
                  <Ban size={10} /> missed
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
