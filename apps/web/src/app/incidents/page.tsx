import { Suspense } from "react";
import Link from "next/link";
import { ArrowRight, Siren } from "lucide-react";
import { burn } from "@/lib/format";
import { attempt } from "@/server/pages/data";
import { listIncidents } from "@/server/pages/incidents";
import { ErrorState, PageFrame, PageHeader } from "@/components/pages/frame";
import { IncidentTable, IncidentTableSkeleton } from "@/components/pages/incidents";
import { requirePageUser } from "@/server/auth/session";
import type { Principal } from "@/server/auth/principal";
import type { IncidentRow } from "@/server/pages/incidents";

export const metadata = { title: "Incidents · Cha-Bagan Ops" };

export default function IncidentsPage() {
  return (
    <PageFrame>
      <PageHeader eyebrow="Incidents" icon={Siren} title="Every failure we replayed." muted="Ranked by what users felt.">
        One incident per recorded window that went wrong, with its live lifecycle status from the incident record. Severity comes
        from the error rate people actually saw and how fast it spends the error budget, never from how many errors were logged.
      </PageHeader>
      <Suspense fallback={<IncidentsSkeleton />}>
        <IncidentsBody />
      </Suspense>
    </PageFrame>
  );
}

async function IncidentsBody() {
  const user = await requirePageUser("/incidents");
  const res = await attempt(listIncidents);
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
          foot={`${resolved ? `${resolved} resolved · ` : ""}from ${rows.length + quiet.length} replayed windows`}
        />
        <Cell label="Paging now" value={String(sev1)} tone={sev1 ? "crit" : undefined} foot="open SEV-1, both windows burning" />
        <Cell label="Need a human first" value={String(human)} tone={human ? "warn" : undefined} foot="escalated or cause not proven" />
        <Cell
          label="Fastest budget burn"
          value={worst ? burn(worst.burn) : "—"}
          foot={worst ? `INC-${worst.id} · ${worst.title}` : "no burn measured"}
        />
      </div>

      <WaitingOnYou rows={rows} user={user} />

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

/**
 * The workflow's hand-offs for the signed-in person: incidents waiting on an admin's approval (admins only), approved
 * actions ready to execute, and executed ones waiting for a recovery check. Each links to the incident record.
 */
function WaitingOnYou({ rows, user }: { rows: IncidentRow[]; user: Principal }) {
  const admin = user.role === "admin";
  const items = rows
    .filter((r) => r.incidentId && (r.lifecycle === "EXECUTING" || r.lifecycle === "VERIFYING" || (admin && r.lifecycle === "AWAITING_APPROVAL")))
    .map((r) => ({
      r,
      what: r.lifecycle === "AWAITING_APPROVAL" ? "Review the plan and approve or reject" : r.lifecycle === "EXECUTING" ? "Approved: review the preview and execute" : "Executed: check recovery, then close",
    }));
  const waitingAdmin = !admin ? rows.filter((r) => r.lifecycle === "AWAITING_APPROVAL").length : 0;
  if (!items.length && !waitingAdmin) return null;
  return (
    <section className="card mt-6 p-5" aria-labelledby="waiting-on-you">
      <div id="waiting-on-you" className="text-[13.5px] font-semibold text-ink">
        Waiting on you <span className="ml-1 text-[12px] font-normal text-ink-3">signed in as {user.displayName} ({user.role})</span>
      </div>
      {items.length > 0 && (
        <ul className="mt-3 flex flex-col divide-y divide-line">
          {items.map(({ r, what }) => (
            <li key={r.incidentId}>
              <Link href={`/incidents/${r.id}`} className="flex items-center gap-3 py-2 text-[13px] hover:text-ink">
                <span className="mono text-[12px] text-ink-3">{r.incidentId}</span>
                <span className="min-w-0 flex-1 truncate text-ink-2">{r.title}</span>
                <span className="text-ink">{what}</span>
                <ArrowRight size={14} className="text-ink-3" />
              </Link>
            </li>
          ))}
        </ul>
      )}
      {waitingAdmin > 0 && (
        <p className="mt-2 text-[12.5px] text-ink-3">
          {waitingAdmin} incident{waitingAdmin === 1 ? " is" : "s are"} waiting for an admin&apos;s approval. Engineers cannot approve; an admin will see
          {waitingAdmin === 1 ? " it" : " them"} here.
        </p>
      )}
    </section>
  );
}
