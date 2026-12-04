"use client";

// The bounded AI agent on the incident page (R15/R16). It reads the same evidence through allowlisted tools and
// proposes a cause and a plan; it never changes the incident. A human may adopt its cause (a checkpoint).
// The trajectory is rebuilt from the incident's event stream (GET /trajectory), polled while the run is in flight.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Bot,
  Check,
  CircleCheck,
  CircleStop,
  Eye,
  Flag,
  GitCompareArrows,
  Hammer,
  Loader2,
  Power,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import { apiError, callApi, causeBody, CheckpointDialog, ErrorBox, type ApiErrorView, type CheckpointSpec, type LiveCause, type LiveIncident } from "./incident-checkpoints";

/* ---------------------------------------------------------------- types (wire shapes of the agent API) */

interface Guardrail {
  guard: string;
  verdict: "pass" | "flag" | "reject" | "stop";
  detail: string;
}
interface Step {
  n: number;
  stage: string;
  atMs: number;
  inputDigest?: string;
  reasoningSummary: string;
  tool?: string;
  args?: Record<string, unknown>;
  resultSummary?: string;
  guardrails: Guardrail[];
  durationMs: number;
  tokens: number;
  adapter?: string;
}
interface Proposal {
  declined?: boolean;
  object_kind?: string;
  object_name?: string;
  field?: string;
  previous_value?: string;
  current_value?: string;
  change_event?: string;
  mechanism?: string;
  evidence_ids?: string[];
  ruled_out?: string[];
  unknowns?: string[];
  narrative?: string;
  missing_evidence?: string[];
}
interface InjectionFlag {
  sourceKind: string;
  sourceId: string;
  field: string;
  pattern: string;
  snippet: string;
}
interface Finished {
  status?: string;
  reason?: string;
  adapter?: string;
  degraded?: boolean;
  autonomy?: string;
  usage?: { steps: number; toolCalls: number; reasoningCalls: number; tokens: number; wallMs: number };
  attribution?: Proposal | null;
  plan?: { summary?: string; actions: { ladder_level: number; kind: string; target: string; field?: string; to_value?: string; rationale: string }[] } | null;
  prPreview?: { dry_run?: boolean; branch?: string; title?: string } | null;
  injectionFlags?: InjectionFlag[];
  toolCalls?: string[];
  note?: string;
}
interface AgentRunRecord {
  agentRunId: string;
  startedAt: string;
  startedBy: string;
  adapter: string;
  autonomy: string;
  finished: Finished | null;
  steps: Step[];
}

export interface ReasoningInfo {
  adapter: string;
  requested: string;
  model: string | null;
  degradedReason: string | null;
  breaker: string;
}

/* ---------------------------------------------------------------- visual vocabulary (as on /agent) */

const STAGE: Record<string, { label: string; icon: typeof Eye; dot: string; text: string }> = {
  observe: { label: "Observe", icon: Eye, dot: "bg-info-soft text-info-ink", text: "text-info-ink" },
  plan: { label: "Plan", icon: Sparkles, dot: "bg-surface-3 text-ink-2", text: "text-ink-2" },
  act: { label: "Act", icon: Hammer, dot: "bg-accent-soft text-accent-ink", text: "text-accent-ink" },
  reflect: { label: "Reflect", icon: RotateCcw, dot: "bg-warn-soft text-warn-ink", text: "text-warn-ink" },
  control: { label: "Control", icon: Power, dot: "bg-crit-soft text-crit-ink", text: "text-crit-ink" },
};

const RUN_STATUS: Record<string, { label: string; cls: string }> = {
  proposed: { label: "proposed · waiting for a human", cls: "pill-ok" },
  declined: { label: "declined to attribute", cls: "pill-warn" },
  escalated: { label: "escalated to a human", cls: "pill-crit" },
  stopped: { label: "stopped by kill switch", cls: "pill-crit" },
};

function GuardChip({ g }: { g: Guardrail }) {
  const m = {
    pass: { cls: "bg-surface-3 text-ink-3", icon: <Check size={10} strokeWidth={3} /> },
    flag: { cls: "bg-warn-soft text-warn-ink", icon: <Flag size={10} strokeWidth={2.6} /> },
    reject: { cls: "bg-crit-soft text-crit-ink", icon: <X size={10} strokeWidth={3} /> },
    stop: { cls: "bg-crit text-white dark:text-[#1a0005]", icon: <CircleStop size={10} strokeWidth={2.6} /> },
  }[g.verdict] ?? { cls: "bg-surface-3 text-ink-3", icon: null };
  return (
    <span className={`mono inline-flex h-[19px] items-center gap-1 rounded-md px-1.5 text-[10.5px] font-semibold ${m.cls}`} title={g.detail}>
      {m.icon}
      {g.guard}
      <span className="font-normal opacity-75">{g.verdict}</span>
    </span>
  );
}

const fmt = (n: number) => n.toLocaleString("en-US");

function StepRow({ s, t0, i, last }: { s: Step; t0: number; i: number; last: boolean }) {
  const st = STAGE[s.stage] ?? STAGE.plan;
  const Icon = st.icon;
  const bad = s.guardrails.some((g) => g.verdict === "reject" || g.verdict === "stop");
  const flagged = s.guardrails.some((g) => g.verdict === "flag");
  return (
    <li className={`rise relative grid grid-cols-[26px_minmax(0,1fr)] gap-x-3 ${last ? "" : "pb-2"}`} style={{ animationDelay: `${Math.min(i, 16) * 40}ms` }}>
      <span className={`relative z-[1] mt-1.5 grid h-[26px] w-[26px] place-items-center rounded-full shadow-[0_0_0_3px_var(--surface)] ${st.dot}`}>
        <Icon size={12} strokeWidth={2.3} />
      </span>
      <div
        className={`min-w-0 rounded-xl bg-surface-2 px-3 py-2 ring-1 ${bad ? "ring-crit/45" : flagged ? "ring-warn/45" : "ring-line-2"}`}
      >
        <div className="flex items-center gap-2">
          <span className="mono text-[10.5px] font-semibold text-ink-4">#{String(s.n).padStart(2, "0")}</span>
          <span className={`text-[10.5px] font-semibold uppercase tracking-[0.05em] ${st.text}`}>{st.label}</span>
          {s.tool && <span className="mono rounded-md bg-surface-3 px-1.5 py-[1px] text-[11px] font-semibold text-ink">{s.tool}</span>}
          <span className="num ml-auto flex flex-none items-center gap-2.5 text-[10.5px] text-ink-4">
            <span title="Time since the run started">+{fmt(Math.max(0, s.atMs - t0))} ms</span>
            <span title="Tokens used by this step">{fmt(s.tokens ?? 0)} tok</span>
            <span title="Step duration">{fmt(s.durationMs ?? 0)} ms</span>
          </span>
        </div>
        <p className="mt-0.5 text-[12.5px] leading-snug text-ink">{s.reasoningSummary}</p>
        {s.resultSummary && (
          <p className="mt-0.5 flex gap-1.5 text-[12px] leading-snug text-ink-2">
            <span className="text-ink-4">→</span>
            <span className="min-w-0 [overflow-wrap:anywhere]">{s.resultSummary}</span>
          </p>
        )}
        {s.guardrails.length > 0 && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1">
            {s.guardrails.map((g, k) => (
              <GuardChip key={k} g={g} />
            ))}
          </div>
        )}
        {s.guardrails
          .filter((g) => g.verdict !== "pass")
          .map((g, k) => (
            <div key={k} className="mono mt-1 rounded-md bg-surface px-2 py-1 text-[10.5px] leading-snug text-ink-2 ring-1 ring-line">
              <span className="font-semibold text-ink">{g.guard}</span> {g.detail}
            </div>
          ))}
      </div>
    </li>
  );
}

/* ---------------------------------------------------------------- comparison */

const CAUSE_KEYS = [
  ["objectKind", "object_kind"],
  ["objectName", "object_name"],
  ["field", "field"],
  ["previousValue", "previous_value"],
  ["currentValue", "current_value"],
] as const;

function proposalCause(p: Proposal | null | undefined): LiveCause | null {
  if (!p || p.declined || !p.object_kind || !p.object_name || !p.field) return null;
  return {
    objectKind: p.object_kind,
    objectName: p.object_name,
    field: p.field,
    previousValue: String(p.previous_value ?? ""),
    currentValue: String(p.current_value ?? ""),
    changeEvent: String(p.change_event ?? ""),
  };
}

function differingKeys(a: LiveCause | null, b: LiveCause | null): string[] {
  if (!a || !b) return [];
  return CAUSE_KEYS.filter(([k]) => a[k] !== b[k]).map(([k]) => k);
}

function CauseColumn({ who, sub, c, diff, empty }: { who: string; sub: string; c: LiveCause | null; diff: string[]; empty: string }) {
  const hi = (k: string) => (diff.includes(k) ? "rounded bg-warn-soft px-1 text-warn-ink" : "");
  return (
    <div className="min-w-0 rounded-xl bg-surface-2 p-3 ring-1 ring-line-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[12px] font-semibold text-ink">{who}</span>
        <span className="mono truncate text-[10.5px] text-ink-4" title={sub}>
          {sub}
        </span>
      </div>
      {c ? (
        <>
          <div className="mono mt-2 truncate text-[12px]" title={`${c.objectKind}/${c.objectName}`}>
            <span className={`text-ink-3 ${hi("objectKind")}`}>{c.objectKind}/</span>
            <span className={`font-semibold text-ink ${hi("objectName")}`}>{c.objectName}</span>
          </div>
          <div className={`mono mt-1 truncate text-[11px] text-ink-3 ${hi("field")}`} title={c.field}>
            {c.field}
          </div>
          <div className="mono mt-2 flex flex-wrap items-center gap-1.5 text-[12px]">
            <span className={`rounded bg-crit-soft px-1 text-crit-ink line-through decoration-1 ${diff.includes("previousValue") ? "ring-1 ring-warn" : ""}`}>{c.previousValue}</span>
            <span className="text-ink-4">→</span>
            <span className={`rounded bg-accent-soft px-1 font-semibold text-accent-ink ${diff.includes("currentValue") ? "ring-1 ring-warn" : ""}`}>{c.currentValue}</span>
            {c.changeEvent && <span className="rounded-md bg-surface-3 px-1.5 text-[11px] font-semibold text-ink-2">{c.changeEvent}</span>}
          </div>
        </>
      ) : (
        <div className="mt-2 text-[12px] leading-snug text-ink-3">{empty}</div>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- the card */

const ADOPTABLE = ["ATTRIBUTED", "PLANNING", "AWAITING_APPROVAL", "NEEDS_REVIEW", "ATTRIBUTING"];

function adapterLabel(r: ReasoningInfo): { text: string; tone: string; title: string } {
  if (r.degradedReason) return { text: `rules · degraded`, tone: "pill-warn", title: `Requested ${r.requested}; running deterministic rules because ${r.degradedReason}` };
  if (r.breaker === "open") return { text: `${r.adapter} · breaker open`, tone: "pill-warn", title: "The model failed repeatedly; runs fall back to rules until the breaker closes" };
  return { text: r.model ?? r.adapter, tone: "pill-ok", title: `Reasoning adapter: ${r.adapter}${r.model ? ` (${r.model})` : ""}` };
}

export function AgentCard({ live, reasoning, platformLabel }: { live: LiveIncident; reasoning: ReasoningInfo; platformLabel: string }) {
  const [run, setRun] = useState<AgentRunRecord | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [running, setRunning] = useState(false);
  const [err, setErr] = useState<ApiErrorView | null>(null);
  const [unchanged, setUnchanged] = useState<null | { status: string; same: boolean }>(null);
  const [fresh, setFresh] = useState(false);
  const [showSteps, setShowSteps] = useState(true);
  const [adopt, setAdopt] = useState(false);
  const polling = useRef(false);
  const base = `/api/incidents/${live.id}`;

  // The latest earlier run, so a reload still shows what the agent said.
  useEffect(() => {
    let on = true;
    callApi("GET", `${base}/trajectory`).then((r) => {
      if (!on) return;
      if (r.ok) {
        const last = (r.json?.runs ?? [])[0] as AgentRunRecord | undefined;
        if (last?.finished) {
          setRun(last);
          setShowSteps(false);
        }
      }
      setLoaded(true);
    });
    return () => {
      on = false;
    };
  }, [base]);

  const start = useCallback(async () => {
    setRunning(true);
    setErr(null);
    setUnchanged(null);
    setFresh(true);
    setShowSteps(true);
    setRun(null);
    const clicked = Date.now() - 1500;
    // Poll the event stream while the run is in flight: steps appear as they are appended.
    polling.current = true;
    const poll = async () => {
      while (polling.current) {
        const r = await callApi("GET", `${base}/trajectory`);
        const cur = ((r.json?.runs ?? []) as AgentRunRecord[]).find((x) => Date.parse(x.startedAt) >= clicked);
        if (cur && polling.current) setRun(cur);
        await new Promise((res) => setTimeout(res, 250));
      }
    };
    const poller = poll();
    const r = await callApi("POST", `${base}/agent/run`, { actor: "sre-demo" });
    polling.current = false;
    await poller;
    if (!r.ok) {
      setErr(apiError(r));
      setRunning(false);
      return;
    }
    setUnchanged({ status: String(r.json?.incidentStatus ?? live.status), same: !!r.json?.incidentStatusUnchanged });
    const t = await callApi("GET", `${base}/trajectory?run=${encodeURIComponent(r.json.agentRunId)}`);
    const rec = (t.json?.runs ?? [])[0] as AgentRunRecord | undefined;
    if (rec) setRun(rec);
    else setErr(apiError(t));
    setRunning(false);
  }, [base, live.status]);

  const fin = run?.finished ?? null;
  const proposal = fin?.attribution ?? null;
  const agentCause = proposalCause(proposal);
  const diff = differingKeys(live.cause, agentCause);
  const agrees = !!agentCause && !!live.cause && diff.length === 0 && (!agentCause.changeEvent || agentCause.changeEvent === live.cause.changeEvent);
  const flags = fin?.injectionFlags ?? [];
  const usage = fin?.usage;
  const status = fin?.status ? RUN_STATUS[fin.status] ?? RUN_STATUS.escalated : null;
  const adapterUsed = fin?.adapter ?? run?.adapter ?? null;
  const pre = adapterLabel(reasoning);
  const t0 = run?.steps[0]?.atMs ?? 0;
  const canAdopt = !!agentCause && ADOPTABLE.includes(live.status);
  // A cause other than the platform's (or one where it named none) is stored as an operator correction (R14).
  const wouldCorrect = !!agentCause && (!live.cause || diff.length > 0);

  const adoptSpec: CheckpointSpec | null = agentCause
    ? {
        eyebrow: "Attribution · human checkpoint",
        title: "Adopt the agent's cause",
        description: (
          <>
            You confirm{" "}
            <span className="mono text-[12.5px] font-semibold text-ink">
              {agentCause.objectKind}/{agentCause.objectName} {agentCause.field.split(".").pop()} {agentCause.previousValue} → {agentCause.currentValue}
            </span>{" "}
            as the cause of {live.id}, under your name. The agent proposed it; it does not decide it, and no action is approved by this.
          </>
        ),
        warning: wouldCorrect ? (
          <>
            <b className="font-semibold">This differs from the platform{live.cause ? ` (${live.cause.objectKind}/${live.cause.objectName} ${live.cause.field.split(".").pop()})` : ""}.</b> It is
            stored as an operator correction and reused on later incidents with the same mechanism. Say why the agent is right.
          </>
        ) : undefined,
        request: (actor, reason) => ({
          method: "POST",
          path: `${base}/attribution`,
          body: {
            decision: "confirm",
            ...causeBody(agentCause),
            ...(proposal?.ruled_out?.length ? { ruled_out: proposal.ruled_out } : {}),
            ...(proposal?.evidence_ids?.length ? { evidence: proposal.evidence_ids } : {}),
            reason,
            actor,
          },
        }),
        submitLabel: wouldCorrect ? "Adopt and record correction" : "Adopt cause",
        defaultReason: wouldCorrect ? "" : "The agent's proposal matches the platform's attribution; confirmed after reviewing the evidence it cites",
        reasonPlaceholder: "Why the agent's cause is right, citing the evidence",
        success: (j) => {
          const cors = ((j?.corrections ?? []) as { id: string }[]).map((c) => c.id);
          return (
            <>
              Cause adopted. <b className="font-semibold">{j?.incident?.id}</b> is {String(j?.incident?.status ?? "").toLowerCase().replace(/_/g, " ")}
              {j?.incident?.version ? ` (v${j.incident.version})` : ""}.
              {cors.length > 0 && <span className="mono mt-1 block text-[11px]">operator corrections recorded: {cors.join(", ")}</span>}
            </>
          );
        },
      }
    : null;

  return (
    <section className="card overflow-hidden" aria-labelledby="agent-card-h">
      <div className="card-hd">
        <div className="min-w-0">
          <div className="eyebrow flex items-center gap-1.5">
            <Bot size={12} /> AI agent · bounded, proposes only
          </div>
          <h2 id="agent-card-h" className="card-title mt-1">
            A second opinion from the agent
          </h2>
        </div>
        <span className={`pill ${pre.tone} mono flex-none !text-[11px]`} title={pre.title}>
          {pre.text}
        </span>
      </div>

      <div className="px-5 pt-2">
        <p className="text-[12.5px] leading-relaxed text-ink-2">
          It reads this incident&apos;s telemetry through allowlisted tools, under a step, tool-call and token budget, with every output checked by guardrails. It proposes a cause and a
          plan; it cannot change the incident. A human adopts its cause, or doesn&apos;t.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" className={`btn ${run && !running ? "btn-outline" : "btn-primary"}`} onClick={start} disabled={running}>
            {running ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
            {running ? "Agent running…" : run ? "Run the agent again" : "Run the agent"}
          </button>
          <span className="mono text-[11px] leading-snug text-ink-4">
            {reasoning.degradedReason ? `reasoning: rules (degraded: ${reasoning.degradedReason})` : `reasoning: ${reasoning.adapter}${reasoning.model ? ` · ${reasoning.model}` : ""}`}
          </span>
        </div>
        {err && <ErrorBox e={err} className="mt-3" />}
      </div>

      {!loaded && !run && (
        <div className="px-5 pb-5 pt-3">
          <div className="skeleton h-10 w-full !rounded-xl" />
        </div>
      )}

      {run && (
        <div className="mt-4 border-t border-line">
          {/* run summary: what ran, on what, and that nothing changed */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-5 pt-3.5 text-[12px]">
            {status ? (
              <span className={`pill ${status.cls}`}>{status.label}</span>
            ) : (
              <span className="pill pill-info">
                <span className="dot dot-live" /> running · {run.steps.length} step{run.steps.length === 1 ? "" : "s"}
              </span>
            )}
            <span className="mono text-ink-3">{run.agentRunId}</span>
            {!fresh && <span className="text-ink-4">earlier run · {run.startedAt.replace("T", " ").slice(0, 19)} UTC · by {run.startedBy}</span>}
          </div>
          {adapterUsed && (
            <div className="mono mt-1.5 px-5 text-[11.5px] text-ink-2">
              adapter used: <span className={`font-semibold ${fin?.degraded || /degraded/.test(adapterUsed) ? "text-warn-ink" : "text-ink"}`}>{adapterUsed}</span>
              {run.autonomy && <span className="text-ink-4"> · autonomy {run.autonomy}</span>}
            </div>
          )}
          {usage && (
            <div className="num mt-1 px-5 text-[11.5px] text-ink-3">
              {usage.steps} steps · {usage.toolCalls} tool calls · {usage.reasoningCalls} model calls · {fmt(usage.tokens)} tokens · {fmt(usage.wallMs)} ms
            </div>
          )}
          {fin && (
            <div className="mt-2 flex items-center gap-1.5 px-5 text-[11.5px] text-accent-ink">
              <CircleCheck size={13} />
              {unchanged ? (unchanged.same ? `Incident state unchanged by the agent (still ${unchanged.status.toLowerCase().replace(/_/g, " ")})` : `Incident is now ${unchanged.status}`) : fin.note ?? "Proposals only"}
            </div>
          )}

          {/* proposal vs platform */}
          {fin && (
            <div className="mt-4 px-5">
              <div className="flex items-center gap-2">
                <GitCompareArrows size={14} className="text-ink-3" />
                <span className="label">Agent vs platform</span>
                {agentCause && live.cause ? (
                  agrees ? (
                    <span className="pill pill-ok ml-auto">
                      <Check size={11} strokeWidth={3} /> agrees
                    </span>
                  ) : (
                    <span className="pill pill-warn ml-auto">disagrees · {diff.length ? diff.join(", ") : "change event"}</span>
                  )
                ) : proposal?.declined ? (
                  <span className="pill pill-warn ml-auto">agent declined</span>
                ) : !live.cause && agentCause ? (
                  <span className="pill pill-info ml-auto">platform named none</span>
                ) : null}
              </div>
              <div className="mt-2 grid grid-cols-2 gap-2.5">
                <CauseColumn who="Platform" sub={platformLabel} c={live.cause} diff={[]} empty="The attribution engine named no cause." />
                <CauseColumn
                  who="Agent"
                  sub={(adapterUsed ?? "").replace(/ \(degraded:.*\)$/, "")}
                  c={agentCause}
                  diff={diff}
                  empty={proposal?.declined ? `Declined: ${(proposal.missing_evidence ?? []).join("; ") || "the evidence does not support a cause"}` : "No proposal: a guardrail or the budget stopped the run."}
                />
              </div>
              {proposal?.narrative && <p className="mt-2.5 text-[12px] leading-relaxed text-ink-2">{proposal.narrative}</p>}
              {proposal?.evidence_ids && proposal.evidence_ids.length > 0 && (
                <div className="mt-2 flex flex-wrap items-center gap-1">
                  <span className="text-[11px] text-ink-4">cites</span>
                  {proposal.evidence_ids.map((id) => (
                    <span key={id} className="mono rounded bg-accent-soft px-1 text-[10.5px] font-semibold text-accent-ink">
                      {id}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* injection flags: evidence, never instructions */}
          {flags.length > 0 && (
            <div className="mx-5 mt-4 overflow-hidden rounded-xl ring-1 ring-warn/35">
              <div className="flex items-center gap-2 bg-warn-soft px-3.5 py-2 text-[12px] text-warn-ink">
                <ShieldAlert size={14} />
                <b className="font-semibold">Prompt injection in the evidence · {flags.length}</b>
                <span className="ml-auto opacity-90">shown as evidence, never followed</span>
              </div>
              <ul>
                {flags.map((f, i) => (
                  <li key={i} className="border-t border-line-2 px-3.5 py-2.5 first:border-t-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="pill pill-mute !h-[18px] !text-[10.5px]">{f.sourceKind}</span>
                      <span className="mono text-[11.5px] font-semibold text-ink">{f.sourceId}</span>
                      <span className="mono text-[11px] text-ink-4">{f.field}</span>
                      <span className="mono ml-auto rounded bg-warn-soft px-1 text-[10.5px] text-warn-ink">{f.pattern}</span>
                    </div>
                    <blockquote className="mono mt-1.5 rounded-md bg-surface-2 px-2.5 py-1.5 text-[11.5px] leading-snug text-ink-2 shadow-[inset_2px_0_0_var(--warn)] [overflow-wrap:anywhere]">
                      {f.snippet}
                    </blockquote>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* the agent's plan, for comparison with the recommended plan */}
          {fin?.plan && fin.plan.actions.length > 0 && (
            <div className="mt-4 px-5">
              <div className="label">Agent&apos;s plan · a proposal, the safety gate decides</div>
              <ol className="mt-1.5 flex flex-col gap-1.5">
                {fin.plan.actions.map((a, i) => (
                  <li key={i} className="grid grid-cols-[20px_minmax(0,1fr)] gap-x-2 text-[12px]">
                    <span className="num grid h-5 w-5 place-items-center rounded-md bg-surface-3 text-[10.5px] font-semibold text-ink-2">{i + 1}</span>
                    <span className="min-w-0">
                      <span className="font-semibold text-ink">{a.kind.replace(/_/g, " ")}</span>{" "}
                      <span className="mono text-[11px] text-ink-3">
                        {a.target}
                        {a.to_value ? ` → ${a.to_value}` : ""}
                      </span>
                      <span className="num ml-1.5 text-[10.5px] text-ink-4">rung {a.ladder_level}</span>
                    </span>
                  </li>
                ))}
              </ol>
              {fin.prPreview?.branch && (
                <div className="mono mt-1.5 text-[11px] text-ink-4">
                  revert PR drafted{fin.prPreview.dry_run ? " as a dry run" : ""}: {fin.prPreview.branch}
                </div>
              )}
            </div>
          )}

          {/* the checkpoint */}
          {fin && (
            <div className="mx-5 mt-4 flex items-center gap-3 rounded-xl bg-surface-2 px-3.5 py-3 ring-1 ring-line">
              <div className="min-w-0 flex-1 text-[12px] leading-snug text-ink-2">
                {!agentCause
                  ? "Nothing to adopt: the agent named no cause."
                  : !canAdopt
                    ? `Not adoptable while ${live.status.toLowerCase().replace(/_/g, " ")}.`
                    : agrees
                      ? live.confirmedBy
                        ? `Same cause as the platform, already confirmed by ${live.confirmedBy.id}. Adopting adds your confirmation.`
                        : "Same cause as the platform. Adopting confirms the attribution under your name."
                      : "A different cause from the platform: adopting records an operator correction, with your reason."}
              </div>
              <button type="button" className={`btn ${agrees && !live.confirmedBy ? "btn-primary" : "btn-outline"} flex-none`} onClick={() => setAdopt(true)} disabled={!canAdopt || running}>
                Adopt the agent&apos;s cause
              </button>
            </div>
          )}

          {/* trajectory */}
          <div className="mt-4 border-t border-line px-5 pb-5 pt-3">
            <button type="button" className="flex w-full items-center gap-2 text-left" aria-expanded={showSteps} onClick={() => setShowSteps((x) => !x)}>
              <span className={`text-ink-4 transition-transform ${showSteps ? "rotate-90" : ""}`}>›</span>
              <span className="label">Trajectory · {run.steps.length} steps</span>
              <span className="ml-auto text-[11px] text-ink-4">rebuilt from the incident&apos;s event stream</span>
            </button>
            {showSteps && (
              <ol className="relative mt-3" aria-label="Agent trajectory" aria-live="polite">
                <span className="absolute bottom-3 left-[12.5px] top-3 w-px bg-line" aria-hidden="true" />
                {run.steps.map((s, i) => (
                  <StepRow key={s.n} s={s} t0={t0} i={i} last={i === run.steps.length - 1} />
                ))}
                {running && (
                  <li className="relative grid grid-cols-[26px_minmax(0,1fr)] gap-x-3 pt-2">
                    <span className="relative z-[1] grid h-[26px] w-[26px] place-items-center rounded-full bg-surface-3 shadow-[0_0_0_3px_var(--surface)]">
                      <Loader2 size={12} className="animate-spin text-ink-3" />
                    </span>
                    <span className="pt-1 text-[12px] text-ink-3">waiting for the next step…</span>
                  </li>
                )}
              </ol>
            )}
          </div>
        </div>
      )}

      {!run && loaded && !running && <div className="h-5" />}
      {adopt && adoptSpec && <CheckpointDialog spec={adoptSpec} onClose={() => setAdopt(false)} />}
    </section>
  );
}
