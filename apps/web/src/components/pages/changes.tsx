// Changes feed: commits as a refined log, the attributed cause highlighted, every other change explained.

import { AlertOctagon, CircleSlash, GitBranch, GitMerge, RefreshCw, ShieldAlert, Sparkles } from "lucide-react";
import { dateLong, hhmmss } from "@/lib/format";
import type { ChangesView, CommitView, FieldChange, Verdict } from "@/server/pages/changes";
import { ObjRef, Sha } from "./badges";
import { Avatar, PrincipalBadge } from "./frame";

export function span(ms: number) {
  const neg = ms < 0;
  let s = Math.round(Math.abs(ms) / 1000);
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  const parts = d ? [`${d}d`, h ? `${h}h` : ""] : h ? [`${h}h`, m ? `${m}m` : ""] : m ? [`${m}m`, s ? `${s}s` : ""] : [`${s}s`];
  return `${neg ? "−" : "+"}${parts.filter(Boolean).join(" ")}`;
}

const SOURCE: Record<string, string> = { git: "Git", gitops: "GitOps sync", k8s_audit: "Kubernetes audit", feature_flag: "Feature flag" };

const VERDICT: Record<Verdict, { label: string; cls: string }> = {
  cause: { label: "Attributed cause", cls: "pill-crit" },
  related: { label: "Same change event", cls: "pill-warn" },
  amplifier: { label: "Amplifier, not cause", cls: "pill-info" },
  ruled_out: { label: "Ruled out", cls: "pill-mute" },
  unranked: { label: "Not implicated", cls: "pill-mute" },
};

export function ChangeFeed({ v }: { v: ChangesView }) {
  const onset = v.onsetMs;
  // Insert the onset divider between the commits that took effect after it and before it (newest first).
  const after = onset ? v.commits.filter((c) => c.effectiveAtMs > onset) : [];
  const before = onset ? v.commits.filter((c) => c.effectiveAtMs <= onset) : v.commits;
  return (
    <ol className="relative">
      <span className="absolute bottom-6 left-[15px] top-4 w-px bg-line-strong" aria-hidden="true" />
      {after.map((c, i) => (
        <CommitItem key={c.key} c={c} onset={onset} i={i} />
      ))}
      {onset && (
        <li className="relative grid grid-cols-[32px_minmax(0,1fr)] items-center gap-x-4 pb-6">
          <span className="relative z-[1] grid h-8 w-8 place-items-center rounded-full bg-crit-soft text-crit-ink shadow-[0_0_0_4px_var(--canvas)]">
            <AlertOctagon size={15} />
          </span>
          <div className="flex items-center gap-3">
            <span className="text-[13px] font-semibold text-crit-ink">Failures began</span>
            <span className="num text-[12.5px] text-ink-2">{hhmmss(onset)} +06:00</span>
            <span className="h-px flex-1 bg-[repeating-linear-gradient(90deg,var(--crit)_0_4px,transparent_4px_8px)] opacity-40" />
          </div>
        </li>
      )}
      {before.map((c, i) => (
        <CommitItem key={c.key} c={c} onset={onset} i={i + after.length} />
      ))}
    </ol>
  );
}

function CommitItem({ c, onset, i }: { c: CommitView; onset: number | null; i: number }) {
  const cause = c.verdict === "cause";
  const quiet = c.verdict === "ruled_out" || c.verdict === "unranked";
  const Icon = c.source === "k8s_audit" ? ShieldAlert : c.source === "feature_flag" ? Sparkles : c.source === "gitops" ? RefreshCw : GitBranch;
  return (
    <li className="rise relative grid grid-cols-[32px_minmax(0,1fr)] gap-x-4 pb-6 last:pb-0" style={{ animationDelay: `${i * 50}ms` }}>
      <span
        className={`relative z-[1] mt-4 grid h-8 w-8 place-items-center rounded-full shadow-[0_0_0_4px_var(--canvas)] ${
          cause ? "bg-accent text-white dark:text-[#03140d]" : "bg-surface text-ink-3 shadow-[0_0_0_4px_var(--canvas),inset_0_0_0_1px_var(--line-strong)]"
        }`}
      >
        <Icon size={14} strokeWidth={2.2} />
      </span>

      <article
        className={`card min-w-0 overflow-hidden ${cause ? "shadow-[0_0_0_1.5px_var(--accent),var(--shadow-card)]" : ""}`}
        aria-label={`Commit ${c.sha}: ${c.message}`}
      >
        {cause && (
          <div className="flex items-center gap-2 bg-accent-soft-2 px-5 py-2 text-[12px] font-semibold text-accent-ink">
            <span className="dot dot-live text-accent" /> Picked as the cause of this incident
          </div>
        )}
        <header className="px-5 pt-4">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <Sha sha={c.sha} strong={cause} />
                <span className={`truncate text-[14px] font-semibold ${quiet ? "text-ink-2" : "text-ink"}`}>{c.message}</span>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-ink-3">
                <span className="font-medium text-ink-2">{SOURCE[c.source] ?? c.source}</span>
                <span className="text-ink-4">·</span>
                <span className="mono text-[11.5px]">{c.repository}</span>
                {c.paths.map((p) => (
                  <span key={p} className="mono text-[11.5px] text-ink-4">
                    /{p}
                  </span>
                ))}
              </div>
            </div>
            <div className="flex flex-none flex-col items-end gap-1.5">
              <span className={`pill ${VERDICT[c.verdict].cls}`}>
                {c.verdict === "ruled_out" ? <CircleSlash size={11} /> : <span className="dot" />}
                {VERDICT[c.verdict].label}
              </span>
              {c.isEmergency && <span className="pill pill-warn !h-5 !text-[10.5px]">declared emergency</span>}
            </div>
          </div>
        </header>

        {/* principals */}
        <div className="mt-4 grid grid-cols-2 gap-px border-y border-line bg-line">
          <Principal role="Authored" name={c.author} kind={c.authorKind} />
          {c.mergedBy ? (
            <Principal role={c.mergedBy === c.author ? "Merged own change" : "Merged"} name={c.mergedBy} kind={c.mergedByKind ?? "unknown"} />
          ) : (
            <div className="flex items-center bg-surface px-5 py-2.5 text-[12px] text-ink-4">No merge step: applied directly</div>
          )}
        </div>

        {/* mini timeline */}
        <Timeline c={c} onset={onset} />

        {/* field diffs */}
        <div className="flex flex-col gap-3 px-5 pb-5">
          {c.fields.map((f) => (
            <FieldDiff key={f.revisionId} f={f} />
          ))}
          {c.changeRecord && (
            <div className="flex items-center gap-2 rounded-lg bg-surface-2 px-3 py-2 text-[12px] text-ink-2 shadow-[inset_0_0_0_1px_var(--line)]">
              <span className="mono font-semibold text-ink">{c.changeRecord.id}</span>
              {c.changeRecord.type && <span className="pill pill-warn !h-[18px] !text-[10.5px]">{c.changeRecord.type}</span>}
              {c.changeRecord.status && <span className="text-ink-3">{c.changeRecord.status}</span>}
              {c.changeRecord.openedBy && <span className="ml-auto text-ink-3">opened by {c.changeRecord.openedBy.split("@")[0]}</span>}
            </div>
          )}
        </div>
      </article>
    </li>
  );
}

function Principal({ role, name, kind }: { role: string; name: string; kind: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5 bg-surface px-5 py-2.5">
      <Avatar name={name} kind={kind} />
      <div className="min-w-0">
        <div className="label !text-[11px]">{role}</div>
        <div className="truncate text-[12.5px] font-medium text-ink" title={name}>
          {name.split("@")[0]}
        </div>
      </div>
      <span className="ml-auto">
        <PrincipalBadge kind={kind} />
      </span>
    </div>
  );
}

function Timeline({ c, onset }: { c: CommitView; onset: number | null }) {
  const steps: { label: string; t: number; icon: React.ReactNode; tone?: "crit" }[] = [{ label: "Committed", t: c.committedAtMs, icon: <GitBranch size={11} /> }];
  if (c.mergedAtMs) steps.push({ label: "Merged", t: c.mergedAtMs, icon: <GitMerge size={11} /> });
  if (c.syncedAtMs) steps.push({ label: "Synced to cluster", t: c.syncedAtMs, icon: <RefreshCw size={11} /> });
  if (onset) steps.push({ label: onset >= c.effectiveAtMs ? "Failures began" : "Failures had begun", t: onset, icon: <AlertOctagon size={11} />, tone: "crit" });
  const ordered = [...steps].sort((a, b) => a.t - b.t);
  return (
    <div className="px-5 py-4">
      <div className="relative grid" style={{ gridTemplateColumns: `repeat(${ordered.length}, minmax(0, 1fr))` }}>
        <span className="absolute left-[9px] top-[9px] h-px bg-line-strong" style={{ right: `calc(${100 / ordered.length}% - 9px)` }} aria-hidden="true" />
        {ordered.map((s, i) => (
          <div key={s.label} className="relative min-w-0">
            <span
              className={`relative z-[1] grid h-[19px] w-[19px] place-items-center rounded-full ${
                s.tone === "crit" ? "bg-crit-soft text-crit-ink shadow-[0_0_0_3px_var(--surface)]" : "bg-surface-3 text-ink-2 shadow-[0_0_0_3px_var(--surface)]"
              }`}
            >
              {s.icon}
            </span>
            <div className={`mt-2 text-[11.5px] font-medium ${s.tone === "crit" ? "text-crit-ink" : "text-ink-2"}`}>{s.label}</div>
            <div className="num text-[11.5px] text-ink-3">
              {i === 0 ? hhmmss(s.t) : span(s.t - ordered[i - 1].t)}
              {i === 0 && <span className="text-ink-4">{onset && dateLong(s.t) !== dateLong(onset) ? ` · ${dateLong(s.t)}` : " +06:00"}</span>}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function FieldDiff({ f }: { f: FieldChange }) {
  const leaf = f.field.split(".").pop() ?? f.field;
  const parent = f.field.slice(0, f.field.length - leaf.length);
  return (
    <div className="overflow-hidden rounded-lg shadow-[inset_0_0_0_1px_var(--line)]">
      <div className="flex items-center gap-2 bg-surface-2 px-3 py-1.5">
        <ObjRef kind={f.objectKind} name={f.objectName} className="flex-none" />
        <span className="mono truncate text-[11.5px] text-ink-3" title={f.field}>
          · {parent}
          <span className="font-semibold text-ink-2">{leaf}</span>
        </span>
        {f.rank !== null && <span className="mono ml-auto flex-none text-[10.5px] text-ink-4">rank #{f.rank}</span>}
      </div>
      <div className="diff py-0.5">
        <div className="ln del">
          <span />
          <span>−</span>
          <span>
            <span className="tok-k">{leaf}: </span>
            <span className="tok-v">{f.previousValue}</span>
          </span>
        </div>
        <div className="ln add">
          <span />
          <span>+</span>
          <span>
            <span className="tok-k">{leaf}: </span>
            <span className="tok-v">{f.currentValue}</span>
          </span>
        </div>
      </div>
      {f.fitReason && (
        <div className="flex gap-2 border-t border-line px-3 py-2 text-[12px] leading-snug text-ink-2">
          <span className={`mt-[5px] h-1.5 w-1.5 flex-none rounded-full ${f.verdict === "cause" ? "bg-crit" : f.verdict === "ruled_out" ? "bg-ink-4" : f.verdict === "amplifier" ? "bg-info" : "bg-warn"}`} />
          {f.fitReason}
        </div>
      )}
    </div>
  );
}
