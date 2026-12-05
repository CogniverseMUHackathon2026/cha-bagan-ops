// The one state every scenario page shows when ?s= names no run to show: unknown id, a data set (R8-72H), an
// ungenerated Part II fixture, or a live feed that has not published yet. Wording: server/pages/scenario-state.ts.

import Link from "next/link";
import { AlertTriangle, ArrowRight, Info } from "lucide-react";
import { readFixtureIndex } from "@/server/scenarios";
import { firstReplayable, scenarioNotice, scenarioState } from "@/server/pages/scenario-state";

export function ScenarioNotice({ id, hrefFor, className = "mt-8" }: { id: string; hrefFor: (id: string) => string; className?: string }) {
  const index = readFixtureIndex();
  const n = scenarioNotice(scenarioState(index, id), hrefFor, firstReplayable(index));
  const error = n.tone === "error";
  return (
    <div className={`card ${className} flex items-start gap-4 p-6`} role={error ? "alert" : "status"} data-scenario-state={id}>
      <span className={`grid h-10 w-10 flex-none place-items-center rounded-xl ${error ? "bg-crit-soft text-crit-ink" : "bg-info-soft text-info-ink"}`}>
        {error ? <AlertTriangle size={18} /> : <Info size={18} />}
      </span>
      <div className="min-w-0">
        <div className="text-[15px] font-semibold text-ink">{n.title}</div>
        <p className="mt-1 max-w-[640px] text-[13.5px] leading-relaxed text-ink-2">{n.detail}</p>
        {n.links.length > 0 && (
          <div className="mt-4 flex flex-wrap gap-2">
            {n.links.map((l) => (
              <Link key={l.href} href={l.href} className="btn btn-outline">
                {l.label} <ArrowRight size={14} />
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
