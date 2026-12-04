"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { ArrowUpRight, CircleCheck, Search } from "lucide-react";
import { Sparkline } from "@/components/charts";
import { burn, dateLong, hhmm, int, pctSmart } from "@/lib/format";
import type { IncidentRow } from "@/server/pages/incidents";
import { SeverityPill, Sha, ValueChange } from "./badges";
import { EmptyState } from "./frame";

type Filter = "all" | "open" | "human" | "resolved" | "sev1" | "sev2";

const COLS = "grid-cols-[minmax(0,1fr)_156px_196px_118px_60px_52px]";

export function IncidentTable({ rows }: { rows: IncidentRow[] }) {
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");

  const counts = {
    all: rows.length,
    open: rows.filter((r) => r.status.key !== "resolved").length,
    human: rows.filter((r) => r.status.key === "human").length,
    resolved: rows.filter((r) => r.status.key === "resolved").length,
    sev1: rows.filter((r) => r.severity === "SEV-1").length,
    sev2: rows.filter((r) => r.severity === "SEV-2").length,
  };

  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return rows.filter((r) => {
      if (filter === "open" && r.status.key === "resolved") return false;
      if (filter === "human" && r.status.key !== "human") return false;
      if (filter === "resolved" && r.status.key !== "resolved") return false;
      if (filter === "sev1" && r.severity !== "SEV-1") return false;
      if (filter === "sev2" && r.severity !== "SEV-2") return false;
      if (!t) return true;
      const hay = `inc-${r.id} ${r.incidentId ?? ""} ${r.status.label} ${r.title} ${r.summary} ${r.cause?.kind === "object" ? `${r.cause.objectKind}/${r.cause.objectName} ${r.cause.field} ${r.cause.sha}` : (r.cause?.text ?? "")}`.toLowerCase();
      return hay.includes(t);
    });
  }, [rows, filter, q]);

  const tabs: { id: Filter; label: string }[] = [
    { id: "all", label: "All" },
    { id: "open", label: "Open" },
    { id: "human", label: "Needs a human" },
    { id: "resolved", label: "Resolved" },
    { id: "sev1", label: "SEV-1" },
    { id: "sev2", label: "SEV-2" },
  ];

  return (
    <div className="card overflow-hidden">
      <div className="flex items-center gap-3 px-5 py-3.5">
        <div className="seg" role="tablist" aria-label="Filter incidents">
          {tabs.map((t) => (
            <button key={t.id} role="tab" aria-selected={filter === t.id} data-on={filter === t.id} onClick={() => setFilter(t.id)}>
              {t.label}
              <span className="num text-[11px] font-medium text-ink-4">{counts[t.id]}</span>
            </button>
          ))}
        </div>
        <label className="relative ml-auto flex h-8 w-[260px] items-center">
          <Search size={14} className="pointer-events-none absolute left-2.5 text-ink-4" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Filter by object, field or commit"
            aria-label="Filter incidents"
            className="h-8 w-full rounded-lg bg-surface-2 pl-8 pr-3 text-[13px] text-ink shadow-[inset_0_0_0_1px_var(--line)] outline-none placeholder:text-ink-4 focus:shadow-[inset_0_0_0_1px_var(--accent),var(--ring)]"
          />
        </label>
      </div>

      <div className={`grid ${COLS} items-center gap-x-4 border-y border-line bg-surface-2 px-5 py-2 text-[11.5px] font-medium text-ink-3`}>
        <span>Incident</span>
        <span>Status</span>
        <span>Cause</span>
        <span className="text-right">Users felt</span>
        <span className="text-right">Burn</span>
        <span className="text-right">Started</span>
      </div>

      {rows.length === 0 ? (
        <EmptyState title="No incidents yet" icon={CircleCheck} action={{ href: "/incidents/A", label: "Open scenario A" }}>
          Nothing has burned the error budget. The worker (<span className="mono">pnpm worker</span>) checks recorded runs in the background and
          opens an incident, with an in-app notification, when one does. Opening a scenario also opens its incident.
        </EmptyState>
      ) : shown.length === 0 ? (
        <EmptyState title="No incidents match" icon={Search}>
          Nothing in the replayed windows matches this filter. Clear the search or pick <b className="text-ink">All</b>.
        </EmptyState>
      ) : (
        <ul>
          {shown.map((r, i) => {
            // A resolved incident is history: keep its numbers, drop the alarm colour.
            const alarm = r.decision === "page" && r.status.key !== "resolved";
            return (
              <li key={r.id} className="rise" style={{ animationDelay: `${i * 30}ms` }}>
                <Link
                  href={`/incidents/${r.id}`}
                  className={`group grid ${COLS} items-center gap-x-4 border-b border-line-2 px-5 py-3.5 transition-colors last:border-b-0 hover:bg-surface-2 focus-visible:!rounded-none focus-visible:bg-accent-soft-2`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <SeverityPill severity={r.severity} title={r.severityReason} />
                      <span className="truncate text-[13.5px] font-semibold text-ink group-hover:text-accent-ink">{r.title}</span>
                      <ArrowUpRight size={14} className="flex-none text-ink-4 opacity-0 transition-opacity group-hover:opacity-100" />
                    </div>
                    <div className="mt-1 flex min-w-0 items-center text-[12.5px] text-ink-3" title={r.summary}>
                      <span className="mono flex-none text-[11.5px] font-semibold text-ink-2">INC-{r.id}</span>
                      {r.incidentId && (
                        <span
                          className="mono ml-1.5 flex-none rounded-md bg-surface px-1.5 py-px text-[10.5px] text-ink-3 ring-1 ring-line"
                          title={`Incident record in the API (event-sourced) · ${r.lifecycle}`}
                        >
                          {r.incidentId}
                        </span>
                      )}
                      <span className="ml-1.5 truncate">{r.summary}</span>
                    </div>
                  </div>
  
                  <div>
                    <span className={`pill pill-${r.status.tone}`}>
                      <span className="dot" />
                      {r.status.label}
                    </span>
                    {r.status.key === "resolved" ? (
                      <div className="mt-1 flex items-center gap-1 text-[11.5px] text-ink-4">
                        <CircleCheck size={12} className="text-accent" /> Fix verified, closed
                      </div>
                    ) : (
                      <div className="mt-1 text-[11.5px] text-ink-4">
                        {r.affected} service{r.affected === 1 ? "" : "s"} in blast radius
                      </div>
                    )}
                  </div>
  
                  <div className="min-w-0">
                    {r.cause?.kind === "object" ? (
                      <>
                        <div className="flex min-w-0 items-center gap-1.5">
                          {r.cause.sha && <Sha sha={r.cause.sha} />}
                          <span className="mono truncate text-[12px]">
                            <span className="text-ink-3">{r.cause.objectKind}/</span>
                            <span className="font-semibold text-ink">{r.cause.objectName}</span>
                          </span>
                        </div>
                        <div className="mt-1 flex min-w-0 items-center gap-1.5">
                          <span className="mono truncate text-[11.5px] text-ink-3" title={r.cause.field}>
                            {r.cause.field.split(".").pop()}
                          </span>
                          <ValueChange from={r.cause.from} to={r.cause.to} />
                        </div>
                      </>
                    ) : r.cause ? (
                      <div className="line-clamp-2 text-[12px] leading-snug text-ink-2">{r.cause.text}</div>
                    ) : (
                      <span className="text-[12px] text-ink-4">—</span>
                    )}
                  </div>
  
                  <div className="flex items-center justify-end gap-2.5">
                    <Sparkline values={r.series} tone={alarm ? "crit" : "ink"} w={40} h={22} />
                    <div className="text-right">
                      <div className={`num text-[13px] font-semibold ${alarm ? "text-crit-ink" : "text-ink"}`}>{pctSmart(r.userErrorRate)}</div>
                      <div className="num text-[11px] text-ink-4">{int(r.userBad)} failed</div>
                    </div>
                  </div>
  
                  <div className="text-right">
                    <div className={`num text-[13px] font-semibold ${r.status.key !== "resolved" && r.threshold !== null && r.burn >= r.threshold ? "text-crit-ink" : "text-ink-2"}`}>{burn(r.burn)}</div>
                    <div className="num text-[11px] text-ink-4">{r.threshold !== null ? `≥ ${r.threshold}×` : ""}</div>
                  </div>
  
                  <div className="text-right">
                    <div className="num text-[13px] font-medium text-ink">{hhmm(r.startedMs)}</div>
                    <div className="num text-[11px] text-ink-4" title={dateLong(r.startedMs)}>{dateLong(r.startedMs).replace(/ \d{4}$/, "")}</div>
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function IncidentTableSkeleton() {
  return (
    <div className="card overflow-hidden">
      <div className="flex items-center gap-3 px-5 py-3.5">
        <span className="skeleton block h-8 w-[340px] !rounded-[10px]" />
        <span className="skeleton ml-auto block h-8 w-[260px]" />
      </div>
      <div className="h-[33px] border-y border-line bg-surface-2" />
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className={`grid ${COLS} items-center gap-x-4 border-b border-line-2 px-5 py-3.5`}>
          <div>
            <span className="skeleton block h-[18px] w-[70%]" />
            <span className="skeleton mt-2 block h-3 w-[90%]" />
          </div>
          <span className="skeleton block h-[22px] w-[140px] !rounded-full" />
          <div>
            <span className="skeleton block h-4 w-[180px]" />
            <span className="skeleton mt-2 block h-3 w-[140px]" />
          </div>
          <span className="skeleton ml-auto block h-6 w-[100px]" />
          <span className="skeleton ml-auto block h-6 w-[44px]" />
          <span className="skeleton ml-auto block h-6 w-[40px]" />
        </div>
      ))}
    </div>
  );
}
