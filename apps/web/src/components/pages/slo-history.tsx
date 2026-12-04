// "What changed": SLO config versions as a refined diff feed (server-rendered).

import { GitCompareArrows } from "lucide-react";
import { dateLong, hhmmss } from "@/lib/format";
import type { ConfigVersionChange } from "@/server/pages/slo";
import { Avatar } from "./frame";

export function SloHistory({ history, nowMs }: { history: ConfigVersionChange[]; nowMs: number }) {
  return (
    <section className="card rise overflow-hidden" aria-labelledby="hist-h">
      <div className="card-hd">
        <div>
          <h2 id="hist-h" className="card-title">
            What changed
          </h2>
          <div className="card-sub">Every saved policy is a new version; older versions are never edited in place.</div>
        </div>
        <span className="pill pill-mute num flex-none">{history.length} events</span>
      </div>
      {history.length === 0 ? (
        <div className="flex flex-col items-center px-6 py-12 text-center">
          <span className="grid h-10 w-10 place-items-center rounded-2xl bg-surface-3 text-ink-3">
            <GitCompareArrows size={18} />
          </span>
          <div className="mt-3 text-[14px] font-semibold text-ink">No policy changes yet</div>
          <p className="mt-1 max-w-[380px] text-[13px] text-ink-3">Change the objective or a rule above and save it; the diff appears here.</p>
        </div>
      ) : (
        <ol className="relative mt-4 px-5 pb-5">
          <span className="absolute bottom-8 left-[31px] top-3 w-px bg-line" aria-hidden="true" />
          {history.map((h) => (
            <li key={h.id} className="relative grid grid-cols-[24px_minmax(0,1fr)] gap-x-4 pb-5 last:pb-0">
              <span className="relative z-[1] mt-0.5 grid h-6 w-6 place-items-center rounded-full bg-surface shadow-[0_0_0_1px_var(--line-strong)]">
                <span className={`h-2 w-2 rounded-full ${h.kind === "seeded" ? "bg-ink-4" : "bg-accent"}`} />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="mono text-[12.5px] font-semibold text-ink">
                    {h.kind === "seeded" ? `v${h.toVersion}` : `v${h.fromVersion} → v${h.toVersion}`}
                  </span>
                  <span className="text-[12.5px] text-ink-3">{h.kind === "seeded" ? "seeded from config/platform.json" : `${h.changes.length || "no"} field${h.changes.length === 1 ? "" : "s"} changed`}</span>
                  <span className="ml-auto flex items-center gap-2 text-[12px] text-ink-3">
                    <Avatar name={h.actor} size={18} />
                    <span className="font-medium text-ink-2">{h.actor}</span>
                    <span className="text-ink-4">·</span>
                    <time className="num" dateTime={new Date(h.tsMs).toISOString()} title={`${dateLong(h.tsMs)} ${hhmmss(h.tsMs)} +06:00`}>
                      {ago(nowMs - h.tsMs)}
                    </time>
                  </span>
                </div>
                {h.reason && (
                  <p className="mt-1.5 text-[12.5px] leading-relaxed text-ink-2">
                    <span className="text-ink-3">Reason: </span>
                    {h.reason}
                  </p>
                )}
                {h.changes.length > 0 && (
                  <div className="diff mt-2 overflow-hidden rounded-lg bg-surface-2 py-1 shadow-[inset_0_0_0_1px_var(--line)]">
                    {h.changes.map((c, i) => (
                      <div key={i}>
                        {c.before && (
                          <div className="ln del">
                            <span>{i * 2 + 1}</span>
                            <span>−</span>
                            <span>
                              <span className="tok-k">{c.field}: </span>
                              <span className="tok-v">{c.before}</span>
                            </span>
                          </div>
                        )}
                        {c.after && (
                          <div className="ln add">
                            <span>{i * 2 + 2}</span>
                            <span>+</span>
                            <span>
                              <span className="tok-k">{c.field}: </span>
                              <span className="tok-v">{c.after}</span>
                            </span>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export function ago(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}
