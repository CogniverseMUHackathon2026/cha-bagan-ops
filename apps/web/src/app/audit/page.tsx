import { Suspense } from "react";
import { History } from "lucide-react";
import { loadAudit } from "@/server/pages/audit";
import { attempt, param } from "@/server/pages/data";
import { AuditLog } from "@/components/pages/audit";
import { ErrorState, PageFrame, PageHeader, Sk } from "@/components/pages/frame";
import { requirePageUser } from "@/server/auth/session";

export const metadata = { title: "Audit log · Cha-Bagan Ops" };

type SP = Promise<Record<string, string | string[] | undefined>>;

export default function AuditPage({ searchParams }: { searchParams: SP }) {
  return (
    <PageFrame>
      <PageHeader eyebrow="Audit log" icon={History} title="Everything that happened." muted="Written once, never edited.">
        Every computation, decision, approval and refusal is appended here with who did it and the exact data they saw. Filter by
        what it touched, who did it or what kind of event it was; open any row to read its full record.
      </PageHeader>
      <Suspense fallback={<AuditSkeleton />}>
        <AuditBody searchParams={searchParams} />
      </Suspense>
    </PageFrame>
  );
}

async function AuditBody({ searchParams }: { searchParams: SP }) {
  await requirePageUser("/audit");
  const sp = await searchParams;
  const res = await attempt(() => loadAudit());
  if (!res.ok) return <ErrorState error={res.error} hint={res.hint} />;
  const { events, nowMs } = res.data;
  const first = events.length ? events[events.length - 1].tsMs : null;
  const actors = new Set(events.map((e) => e.actor)).size;
  const entities = new Set(events.map((e) => e.entityId)).size;
  return (
    <>
      <div className="card rise mt-8 grid grid-cols-4 divide-x divide-line">
        <Cell label="Events" value={events.length.toLocaleString("en-US")} foot={events.length >= 1000 ? "latest 1,000 loaded" : "all loaded"} />
        <Cell label="Entities" value={String(entities)} foot="incidents, runs, config, settings" />
        <Cell label="Actors" value={String(actors)} foot="humans, agents and the platform" />
        <Cell label="Recording since" value={first ? new Date(first + 6 * 3600_000).toISOString().slice(11, 16) : "—"} foot={first ? "+06:00, oldest event shown" : "nothing yet"} />
      </div>
      <div className="mt-6">
        <AuditLog
          events={events}
          nowMs={nowMs}
          initial={{ entity: param(sp, "entity") ?? "", actor: param(sp, "actor") ?? "", type: param(sp, "type") ?? "" }}
        />
      </div>
    </>
  );
}

function Cell({ label, value, foot }: { label: string; value: string; foot: string }) {
  return (
    <div className="min-w-0 px-5 py-4">
      <div className="label">{label}</div>
      <div className="num mt-1.5 text-[24px] font-semibold leading-none tracking-[-0.03em] text-ink">{value}</div>
      <div className="mt-2 truncate text-[12px] text-ink-3">{foot}</div>
    </div>
  );
}

function AuditSkeleton() {
  return (
    <>
      <div className="card mt-8 grid grid-cols-4 divide-x divide-line">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="px-5 py-4">
            <Sk w={70} h={11} />
            <Sk w={60} h={24} className="mt-2" />
            <Sk w={150} h={11} className="mt-2.5" />
          </div>
        ))}
      </div>
      <div className="card mt-6 overflow-hidden">
        <div className="flex gap-2 px-5 py-3.5">
          <Sk w={92} h={32} className="!rounded-full" />
          <Sk w={86} h={32} className="!rounded-full" />
          <Sk w={86} h={32} className="!rounded-full" />
          <Sk w={240} h={32} className="ml-auto" />
        </div>
        <div className="h-[33px] border-y border-line bg-surface-2" />
        {Array.from({ length: 10 }, (_, i) => (
          <div key={i} className="grid grid-cols-[112px_168px_minmax(0,1fr)_150px] items-center gap-x-4 border-b border-line-2 px-5 py-2.5">
            <Sk w={70} h={26} />
            <Sk w={120} h={20} className="!rounded-full" />
            <Sk w="70%" h={26} />
            <Sk w={110} h={22} />
          </div>
        ))}
      </div>
    </>
  );
}
