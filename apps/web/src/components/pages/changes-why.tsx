// Right rail of the Changes page: why the cause was picked and what was ruled out.

import { Check, HelpCircle, X } from "lucide-react";
import type { ChangesView } from "@/server/pages/changes";

const READING: Record<string, { label: string; cls: string; text: string }> = {
  declared_emergency: { label: "Declared emergency", cls: "pill-warn", text: "A named human declared this change as an emergency mitigation. Reverting it needs their sign-off." },
  ambiguous: { label: "Intent ambiguous", cls: "pill-warn", text: "It reads like a deliberate fix, but nothing declares it. A human must confirm before anyone reverts it." },
  routine: { label: "Routine change", cls: "pill-mute", text: "An ordinary change with no sign of being a mitigation." },
  automated: { label: "Automated", cls: "pill-info", text: "Made by a bot or controller, not a person." },
  not_applicable: { label: "Not applicable", cls: "pill-mute", text: "No configuration change is blamed, so there is no intent to read." },
};

export function WhyPanel({ v }: { v: ChangesView }) {
  const r = READING[v.intent.reading] ?? READING.not_applicable;
  return (
    <div className="flex flex-col gap-4">
      <section className="card overflow-hidden" aria-labelledby="why-h">
        <div className="px-5 pt-4">
          <div className="eyebrow">How the cause was chosen</div>
          <h2 id="why-h" className="mt-1.5 text-[15px] font-semibold leading-snug tracking-[-0.01em] text-ink">
            {v.kind === "attributed" ? "Mechanism first, timing second." : v.kind === "external" ? "The mesh is not to blame." : "Not enough evidence to name one."}
          </h2>
          <p className="mt-2 text-[12.5px] leading-relaxed text-ink-2">{v.summary}</p>
        </div>
        {v.mechanism && (
          <div className="mx-5 mt-4 rounded-lg bg-surface-2 px-3 py-2.5 shadow-[inset_0_0_0_1px_var(--line)]">
            <div className="label">Failure mechanism</div>
            <div className="mt-0.5 text-[12.5px] font-semibold text-ink">{v.mechanism.label}</div>
            <div className="mono mt-1 text-[11px] leading-snug text-ink-3">{v.mechanism.signal}</div>
          </div>
        )}
        <div className="mt-4 border-t border-line px-5 py-4">
          <div className="label">Ruled out</div>
          {v.ruledOut.length === 0 ? (
            <div className="mt-2 text-[12.5px] text-ink-3">Nothing else was considered.</div>
          ) : (
            <ul className="mt-2 flex flex-col gap-2.5">
              {v.ruledOut.map((x) => (
                <li key={x.alternative} className="grid grid-cols-[16px_minmax(0,1fr)] gap-x-2">
                  <span className="mt-[2px] grid h-4 w-4 place-items-center rounded-full bg-surface-3 text-ink-3">
                    <X size={10} strokeWidth={3} />
                  </span>
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-medium text-ink line-through decoration-ink-4/60">{x.alternative}</div>
                    <div className="text-[12px] leading-snug text-ink-3">{x.reason}</div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <section className="card overflow-hidden" aria-labelledby="intent-h">
        <div className="flex items-center justify-between px-5 pt-4">
          <h2 id="intent-h" className="card-title">
            Was it on purpose?
          </h2>
          <span className={`pill ${r.cls}`}>{r.label}</span>
        </div>
        <p className="px-5 pt-1.5 text-[12.5px] leading-relaxed text-ink-2">{r.text}</p>
        {v.intent.hints.length > 0 && (
          <ul className="mt-3 flex flex-col gap-2 border-t border-line px-5 py-3.5">
            {v.intent.hints.map((h) => (
              <li key={h} className="grid grid-cols-[14px_minmax(0,1fr)] gap-x-2 text-[12px] leading-snug text-ink-2">
                <Check size={13} className="mt-[2px] text-accent" />
                {h}
              </li>
            ))}
          </ul>
        )}
        {(v.unknowns.length > 0 || v.missingEvidence.length > 0) && (
          <div className="border-t border-line bg-surface-2 px-5 py-3.5">
            <div className="label">Still unknown</div>
            <ul className="mt-1.5 flex flex-col gap-1.5">
              {[...v.unknowns, ...v.missingEvidence].map((u) => (
                <li key={u} className="grid grid-cols-[14px_minmax(0,1fr)] gap-x-2 text-[12px] leading-snug text-ink-2">
                  <HelpCircle size={13} className="mt-[2px] text-warn" />
                  {u}
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
    </div>
  );
}
