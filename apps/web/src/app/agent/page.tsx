import Link from "next/link";
import { Suspense } from "react";
import { Bot, Cpu, TriangleAlert } from "lucide-react";
import type { AutonomyLevel } from "@ops/core";
import { int } from "@/lib/format";
import { attempt, param, scenarioFrom } from "@/server/pages/data";
import { runAgentPage, type AgentMode } from "@/server/pages/agent";
import { AutonomyLadder, FaultTable, InjectionFlags, KillSwitch, Outcome, statusOf, Trajectory } from "@/components/pages/agent";
import { ErrorState, PageFrame, PageHeader, Sk } from "@/components/pages/frame";
import { ScenarioNotice } from "@/components/pages/scenario-notice";
import { scenarioState } from "@/server/pages/scenario-state";
import { readFixtureIndex } from "@/server/scenarios";

export const metadata = { title: "Agent · Cha-Bagan Ops" };

type SP = Promise<Record<string, string | string[] | undefined>>;

export default function AgentPage({ searchParams }: { searchParams: SP }) {
  return (
    <PageFrame>
      <PageHeader eyebrow="Agent" icon={Bot} title="A careful pair of hands." muted="On a short, visible leash.">
        The agent reads the evidence, proposes a cause and a fix, and drafts the revert. Every step below is recorded with the tool it
        called, the guardrails that checked it, and what it cost. It never acts on its own say-so.
      </PageHeader>
      <Suspense fallback={<AgentSkeleton />}>
        <AgentBody searchParams={searchParams} />
      </Suspense>
    </PageFrame>
  );
}

const MODES: AgentMode[] = ["scenario", "injection", "faulty"];
const LEVELS: AutonomyLevel[] = ["L0", "L1", "L2", "L3"];

async function AgentBody({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const s = scenarioFrom(sp);
  const modeRaw = param(sp, "mode") as AgentMode | undefined;
  const mode: AgentMode = modeRaw && MODES.includes(modeRaw) ? modeRaw : "scenario";
  const levelRaw = (param(sp, "level") ?? "L2").toUpperCase() as AutonomyLevel;
  const level: AutonomyLevel = LEVELS.includes(levelRaw) ? levelRaw : "L2";
  const kill = param(sp, "kill") === "1";

  const href = (o: { mode?: AgentMode; level?: string; kill?: boolean }) => {
    const q = new URLSearchParams({ s });
    const m = o.mode ?? mode;
    if (m !== "scenario") q.set("mode", m);
    const l = o.level ?? level;
    if (l !== "L2") q.set("level", l);
    if (o.kill ?? kill) q.set("kill", "1");
    return `/agent?${q.toString()}`;
  };

  // An id the catalog does not hold gets the same state as every other page, whichever run is selected.
  if (scenarioState(readFixtureIndex(), s).kind === "unknown") return <ScenarioNotice id={s} hrefFor={(id) => `/agent?s=${id}`} />;
  const res = await attempt(() => runAgentPage({ scenarioId: s, mode, level, kill }));
  if (!res.ok) return <ErrorState error={res.error} hint={res.hint} />;
  const d = res.data;
  // The scenario run has nothing to run on: a data set (R8-72H), an ungenerated fixture, or a live feed that has
  // not published yet. Q and R fall back to replay A, so they only get here when no fixture exists at all.
  if (!d && mode === "scenario") return <ScenarioNotice id={s} hrefFor={(id) => `/agent?s=${id}`} />;
  if (!d) return <ErrorState error={`No fixture to run the agent on for ${s}`} hint="Regenerate fixtures (pnpm fixtures) and reload." />;

  const st = statusOf(d.run);
  const u = d.run.usage;
  const reflections = d.run.trajectory.filter((t) => t.stage === "reflect").length;
  const cfg = d.configured;

  return (
    <>
      {/* toolbar */}
      <div className="card rise mt-8 flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3">
        <nav className="seg" aria-label="Which run">
          <Link href={href({ mode: "scenario" })} scroll={false} data-on={mode === "scenario"} aria-current={mode === "scenario" ? "page" : undefined}>
            Replay {s}
          </Link>
          <Link href={href({ mode: "injection" })} scroll={false} data-on={mode === "injection"} aria-current={mode === "injection" ? "page" : undefined}>
            Prompt injection <span className="mono text-[10.5px] text-ink-4">Q</span>
          </Link>
          <Link href={href({ mode: "faulty" })} scroll={false} data-on={mode === "faulty"} aria-current={mode === "faulty" ? "page" : undefined}>
            Faulty model <span className="mono text-[10.5px] text-ink-4">R</span>
          </Link>
        </nav>
        <div className="ml-auto flex items-center gap-2.5">
          <span className="label">Autonomy</span>
          <nav className="seg" aria-label="Autonomy level">
            {LEVELS.map((l) => (
              <Link key={l} href={href({ level: l })} scroll={false} data-on={level === l} aria-current={level === l ? "page" : undefined} className="mono">
                {l}
              </Link>
            ))}
          </nav>
        </div>
      </div>

      {d.fallbackNote && (
        <div className="mt-3 flex items-center gap-2 rounded-lg bg-warn-soft px-3.5 py-2 text-[12.5px] text-warn-ink">
          <TriangleAlert size={14} /> {d.fallbackNote}
        </div>
      )}

      {/* run summary */}
      <div className="card rise mt-4 grid grid-cols-[1.35fr_1.25fr_1fr] divide-x divide-line">
        <div className="min-w-0 px-5 py-4">
          <div className="label">Run · {d.scenario.id} · {d.scenario.title}</div>
          <div className="mt-2">
            <span className={`pill ${st.cls}`}>
              <span className="dot" /> {st.label}
            </span>
          </div>
          <p className="mt-2 line-clamp-2 text-[12.5px] leading-snug text-ink-2" title={d.run.reason}>
            {d.run.reason || st.text}
          </p>
        </div>
        <div className="min-w-0 px-5 py-4">
          <div className="label flex items-center gap-1.5">
            <Cpu size={12} /> Reasoning
          </div>
          <div className="mt-2 flex items-center gap-2">
            <span className="mono text-[13px] font-semibold text-ink">{d.usedAdapter}</span>
            <span className="pill pill-mute !h-[18px] !text-[10.5px]">this run</span>
          </div>
          <div className="mt-1.5 text-[12px] leading-snug text-ink-3">
            Configured: <span className="mono text-ink-2">{cfg.adapter}{cfg.model ? ` · ${cfg.model}` : ""}</span>
            {cfg.degradedReason ? (
              <span className="text-warn-ink"> · degraded, {cfg.degradedReason}</span>
            ) : cfg.adapter !== "rules" && cfg.adapter !== "fault" ? (
              <span> · key present, not called here</span>
            ) : null}
          </div>
          <div className="mt-1 text-[11.5px] text-ink-4">
            {mode === "faulty" ? "Scripted faulty model, to prove the guardrails." : "Deterministic rules on this page, so it never needs the network."}
          </div>
        </div>
        <div className="grid grid-cols-2 gap-x-4 gap-y-2.5 px-5 py-4">
          <Usage
            label="Steps"
            value={int(u.steps)}
            suffix={reflections > 0 ? `+ ${reflections} reflection${reflections === 1 ? "" : "s"}` : undefined}
            title={reflections > 0 ? `${u.steps} budgeted steps plus ${reflections} reflections (reflections are not budgeted)` : undefined}
          />
          <Usage label="Tool calls" value={int(u.toolCalls)} />
          <Usage label="Model calls" value={int(u.reasoningCalls)} />
          <Usage label="Tokens" value={int(u.tokens)} />
        </div>
      </div>

      <div className="mt-6 grid grid-cols-[minmax(0,1fr)_320px] items-start gap-6">
        <section aria-labelledby="traj-h" className="min-w-0">
          <div className="mb-3 flex items-baseline justify-between">
            <h2 id="traj-h" className="text-[14px] font-semibold tracking-[-0.01em] text-ink">
              Trajectory
            </h2>
            <span className="text-[12px] text-ink-3">
              {/* reflections are not budgeted steps: count them apart so this matches the Steps figure above */}
              observe → plan → act → reflect, {int(u.steps)} steps
              {reflections > 0 ? ` + ${reflections} reflection${reflections === 1 ? "" : "s"}` : ""} in {int(u.wallMs)} ms
            </span>
          </div>
          <Trajectory run={d.run} startedMs={d.startedMs} />
        </section>
        <aside className="flex flex-col gap-4">
          {d.faults && <FaultTable faults={d.faults} />}
          <InjectionFlags run={d.run} />
          <Outcome d={d} />
          <AutonomyLadder d={d} hrefFor={(l) => href({ level: l })} />
          <KillSwitch d={d} href={href({ kill: !kill })} />
        </aside>
      </div>
    </>
  );
}

function Usage({ label, value, suffix, title }: { label: string; value: string; suffix?: string; title?: string }) {
  return (
    <div title={title}>
      <div className="label">{label}</div>
      <div className="num mt-0.5 whitespace-nowrap text-[17px] font-semibold leading-none tracking-[-0.02em] text-ink">
        {value}
        {suffix && <span className="ml-1 text-[11.5px] font-medium tracking-normal text-ink-3">{suffix}</span>}
      </div>
    </div>
  );
}

function AgentSkeleton() {
  return (
    <>
      <div className="card mt-8 flex items-center px-4 py-3">
        <Sk w={380} h={32} className="!rounded-[10px]" />
        <Sk w={200} h={32} className="ml-auto !rounded-[10px]" />
      </div>
      <div className="card mt-4 grid grid-cols-[1.35fr_1.25fr_1fr] divide-x divide-line">
        {[0, 1, 2].map((i) => (
          <div key={i} className="px-5 py-4">
            <Sk w={140} h={11} />
            <Sk w={180} h={20} className="mt-2.5" />
            <Sk w="90%" h={11} className="mt-2.5" />
          </div>
        ))}
      </div>
      <div className="mt-6 grid grid-cols-[minmax(0,1fr)_320px] items-start gap-6">
        <div className="flex flex-col gap-3 pl-12 pt-8">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="card h-[96px] p-4">
              <Sk w={220} h={12} />
              <Sk w="80%" h={12} className="mt-3" />
              <Sk w="50%" h={12} className="mt-2" />
            </div>
          ))}
        </div>
        <div className="flex flex-col gap-4">
          <div className="card h-[300px]" />
          <div className="card h-[260px]" />
        </div>
      </div>
    </>
  );
}
