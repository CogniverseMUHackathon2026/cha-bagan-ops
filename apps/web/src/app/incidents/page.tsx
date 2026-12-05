import { Suspense } from "react";
import { Siren } from "lucide-react";
import { burn } from "@/lib/format";
import { attempt, scenarioFrom } from "@/server/pages/data";
import { listIncidents } from "@/server/pages/incidents";
import { ErrorState, PageFrame, PageHeader } from "@/components/pages/frame";
import { IncidentTable, IncidentTableSkeleton } from "@/components/pages/incidents";
import { ScenarioNotice } from "@/components/pages/scenario-notice";
import { scenarioState } from "@/server/pages/scenario-state";
import { readFixtureIndex } from "@/server/scenarios";

export const metadata = { title: "Incidents · Cha-Bagan Ops" };

type SP = Promise<{ s?: string | string[]; all?: string | string[] }>;

export default function IncidentsPage({ searchParams }: { searchParams: SP }) {
  return (
    <PageFrame>
      <PageHeader eyebrow="Incidents" icon={Siren} title="Every failure we replayed." muted="Ranked by what users felt.">
        One incident per scenario: its latest recorded window that went wrong (a live feed: its newest incident), with its live
        lifecycle status from the incident record. Severity comes from the error rate people actually saw and how fast it spends the
        error budget, never from how many errors were logged.
      </PageHeader>
      <Suspense fallback={null}>
        <ScenarioParam searchParams={searchParams} />
      </Suspense>
      <Suspense fallback={<IncidentsSkeleton />}>
        <IncidentsBody searchParams={searchParams} />
      </Suspense>
    </PageFrame>
  );
}

/**
 * This page lists every scenario, so ?s= (kept by the scenario switcher for the other pages) never filters it. A ?s=
 * the catalog does not hold is still reported with the shared unknown-scenario notice instead of being dropped silently.
 */
async function ScenarioParam({ searchParams }: { searchParams: Promise<{ s?: string | string[] }> }) {
  const raw = (await searchParams).s;
  const s = (Array.isArray(raw) ? raw[0] : raw)?.trim().toUpperCase();
  if (!s || scenarioState(readFixtureIndex(), s).kind !== "unknown") return null;
  return (
    <>
      <ScenarioNotice id={s} hrefFor={(id) => `/incidents?s=${id}`} />
      <p className="mt-2 px-1 text-[12px] text-ink-3">This page lists every scenario, so ?s= does not filter it; the list below is unaffected.</p>
    </>
  );
}

async function IncidentsBody({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const s = scenarioFrom(sp);
  const all = (Array.isArray(sp.all) ? sp.all[0] : sp.all) === "1";
  // In a live feed's view (also the default without ?s= when a live feed exists), list only that feed's incidents: the recorded replays are hidden (not deleted).
  const liveFeed = s && readFixtureIndex().scenarios.some((x) => x.id === s && x.live) ? s : undefined;
  const res = await attempt(() => listIncidents({ liveFeed, all }));
  if (!res.ok) return <ErrorState error={res.error} hint={res.hint} />;
  const { rows, quiet, failed } = res.data;
  // "Open" matches the sidebar badge: the newest incident of each scenario that is not RESOLVED.
  const open = rows.filter((r) => r.status.key !== "resolved");
  const resolved = rows.length - open.length;
  const sev1 = open.filter((r) => r.severity === "SEV-1").length;
  const human = open.filter((r) => r.status.key === "human").length;
  const pool = open.length ? open : rows;
  const worst = pool.reduce((m, r) => (r.burn > m.burn ? r : m), pool[0] ?? null);

  return (
    <>
      <div className="card rise mt-8 grid grid-cols-4 divide-x divide-line">
        <Cell
          label="Open incidents"
          value={String(open.length)}
          // Per scenario, its newest run only (older replays are history; GET /api/incidents lists every record).
          foot={liveFeed ? `${resolved ? `${resolved} resolved · ` : ""}${rows.length} live incident${rows.length === 1 ? "" : "s"}${all ? "" : " in the last hour"}` : `${resolved ? `${resolved} resolved · ` : ""}latest run of ${rows.length + quiet.length} scenarios`}
        />
        <Cell label="Paging now" value={String(sev1)} tone={sev1 ? "crit" : undefined} foot="open SEV-1, both windows burning" />
        <Cell label="Need a human first" value={String(human)} tone={human ? "warn" : undefined} foot="escalated or cause not proven" />
        <Cell
          label="Fastest budget burn"
          value={worst ? burn(worst.burn) : "—"}
          foot={worst ? `INC-${worst.id} · ${worst.title}` : "no burn measured"}
        />
      </div>

      {liveFeed && (
        <p className="mt-4 px-1 text-[12.5px] text-ink-3">
          {all ? "Showing every live incident. " : "Showing live incidents opened in the last hour; replays are in the Replay menu. "}
          <a className="font-semibold text-accent-ink underline" href={all ? `/incidents?s=${liveFeed}` : `/incidents?s=${liveFeed}&all=1`}>
            {all ? "Last hour only" : "Show older live incidents"}
          </a>
        </p>
      )}
      <div className="mt-6">
        <IncidentTable rows={rows} />
      </div>

      {(quiet.length > 0 || failed.length > 0) && (
        <div className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-1 px-1 text-[12px] text-ink-3">
          {quiet.length > 0 && (
            <span>
              Quiet windows (no incident opened): {quiet.map((q) => `${q.id} · ${q.title}`).join(", ")}
            </span>
          )}
          {failed.length > 0 && (
            <span className="text-warn-ink">Could not replay: {failed.map((q) => q.id).join(", ")}. Check that the fixtures exist and Postgres is up.</span>
          )}
        </div>
      )}
    </>
  );
}

function Cell({ label, value, foot, tone }: { label: string; value: string; foot: string; tone?: "crit" | "warn" }) {
  const c = tone === "crit" ? "text-crit-ink" : tone === "warn" ? "text-warn-ink" : "text-ink";
  return (
    <div className="min-w-0 px-5 py-4">
      <div className="label">{label}</div>
      <div className={`num mt-1.5 text-[26px] font-semibold leading-none tracking-[-0.03em] ${c}`}>{value}</div>
      <div className="mt-2 truncate text-[12px] text-ink-3">{foot}</div>
    </div>
  );
}

function IncidentsSkeleton() {
  return (
    <>
      <div className="card mt-8 grid grid-cols-4 divide-x divide-line">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="px-5 py-4">
            <span className="skeleton block h-3 w-24" />
            <span className="skeleton mt-2.5 block h-[26px] w-16" />
            <span className="skeleton mt-2.5 block h-3 w-40" />
          </div>
        ))}
      </div>
      <div className="mt-6">
        <IncidentTableSkeleton />
      </div>
    </>
  );
}
