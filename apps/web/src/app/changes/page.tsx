import { Suspense } from "react";
import { Activity, GitCommitHorizontal } from "lucide-react";
import { hhmmss } from "@/lib/format";
import { attempt, scenarioFrom } from "@/server/pages/data";
import { loadChanges } from "@/server/pages/changes";
import { Sha, ValueChange } from "@/components/pages/badges";
import { ChangeFeed } from "@/components/pages/changes";
import { WhyPanel } from "@/components/pages/changes-why";
import { EmptyState, ErrorState, PageFrame, PageHeader, Sk } from "@/components/pages/frame";
import { requirePageUser } from "@/server/auth/session";

export const metadata = { title: "Changes · Cha-Bagan Ops" };

type SP = Promise<Record<string, string | string[] | undefined>>;

export default function ChangesPage({ searchParams }: { searchParams: SP }) {
  return (
    <PageFrame>
      <PageHeader eyebrow="Changes" icon={GitCommitHorizontal} title="Every change to the mesh." muted="And the one that broke it.">
        Commits, GitOps syncs, cluster edits and flag flips from the replayed window, newest first. Each is judged on whether it
        can explain how requests failed, not just on when it landed.
      </PageHeader>
      <Suspense fallback={<ChangesSkeleton />}>
        <ChangesBody searchParams={searchParams} />
      </Suspense>
    </PageFrame>
  );
}

async function ChangesBody({ searchParams }: { searchParams: SP }) {
  await requirePageUser("/changes");
  const s = scenarioFrom(await searchParams);
  const res = await attempt(() => loadChanges(s));
  if (!res.ok) return <ErrorState error={res.error} hint={res.hint} />;
  const v = res.data;
  if (!v) return <ErrorState error={`Replay ${s} could not be loaded`} hint="The fixture for this scenario is missing. Regenerate fixtures, then reload." />;

  const cause = v.commits.find((c) => c.verdict === "cause");
  const causeField = cause?.fields.find((f) => f.verdict === "cause");

  return (
    <>
      <div className="card rise mt-8 grid grid-cols-[1fr_1fr_1.6fr] divide-x divide-line">
        <Cell label="Changes in the window">
          <span className="num">{v.revisionCount}</span>
          <span className="ml-1.5 text-[13px] font-medium tracking-normal text-ink-3">
            field{v.revisionCount === 1 ? "" : "s"} · {v.commits.length} event{v.commits.length === 1 ? "" : "s"}
          </span>
        </Cell>
        <Cell label="Failures began">
          <span className="num">{v.onsetMs ? hhmmss(v.onsetMs) : "—"}</span>
          <span className="ml-1.5 text-[13px] font-medium tracking-normal text-ink-3">+06:00</span>
        </Cell>
        <div className="min-w-0 px-5 py-4">
          <div className="label">Picked as the cause</div>
          {cause && causeField ? (
            <div className="mt-2 flex min-w-0 items-center gap-2">
              <Sha sha={cause.sha} strong />
              <span className="mono truncate text-[12.5px]">
                <span className="text-ink-3">{causeField.objectKind}/</span>
                <span className="font-semibold text-ink">{causeField.objectName}</span>
              </span>
              <ValueChange from={causeField.previousValue} to={causeField.currentValue} />
            </div>
          ) : v.runtimeCause ? (
            <div className="mt-2 truncate text-[13px] text-ink">
              Not a config change: <span className="mono text-[12.5px] font-semibold">{v.runtimeCause.object}</span>
            </div>
          ) : (
            <div className="mt-2 text-[13px] text-ink-2">{v.externalUpstream ? `No mesh change: the fault is in ${v.externalUpstream}` : "No change explains it"}</div>
          )}
        </div>
      </div>

      <div className="mt-6 grid grid-cols-[minmax(0,1fr)_320px] items-start gap-6">
        <div className="min-w-0">
          {v.runtimeCause && (
            <div className="card rise mb-6 overflow-hidden">
              <div className="flex items-center gap-2 bg-accent-soft-2 px-5 py-2 text-[12px] font-semibold text-accent-ink">
                <Activity size={13} /> The cause was a runtime event, not a change anyone made
              </div>
              <div className="px-5 py-4">
                <div className="mono text-[12.5px] font-semibold text-ink">{v.runtimeCause.object}</div>
                <div className="mono mt-0.5 text-[11.5px] text-ink-3">{v.runtimeCause.field}</div>
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  <ValueChange from={v.runtimeCause.from} to={v.runtimeCause.to} />
                </div>
                <p className="mt-3 text-[12.5px] leading-relaxed text-ink-2">
                  {v.runtimeCause.description}
                  {v.runtimeCause.observedBy.length > 0 && <span className="text-ink-3"> Observed by {v.runtimeCause.observedBy.join(", ")}.</span>}
                </p>
              </div>
            </div>
          )}
          {v.commits.length === 0 ? (
            <div className="card">
              <EmptyState title="No configuration changed in this window" icon={GitCommitHorizontal}>
                No commit, sync, cluster edit or flag flip was recorded for replay {s}. Rolling back is therefore not on the table; the
                incident page proposes what to do instead.
              </EmptyState>
            </div>
          ) : (
            <ChangeFeed v={v} />
          )}
        </div>
        <aside className="sticky top-[76px]">
          <WhyPanel v={v} />
        </aside>
      </div>
    </>
  );
}

function Cell({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 px-5 py-4">
      <div className="label">{label}</div>
      <div className="mt-1.5 flex items-baseline text-[24px] font-semibold leading-none tracking-[-0.03em] text-ink">{children}</div>
    </div>
  );
}

function ChangesSkeleton() {
  return (
    <>
      <div className="card mt-8 grid grid-cols-[1fr_1fr_1.6fr] divide-x divide-line">
        {[0, 1, 2].map((i) => (
          <div key={i} className="px-5 py-4">
            <Sk w={110} h={11} />
            <Sk w={i === 2 ? 260 : 120} h={24} className="mt-2" />
          </div>
        ))}
      </div>
      <div className="mt-6 grid grid-cols-[minmax(0,1fr)_320px] items-start gap-6">
        <div className="flex flex-col gap-6 pl-12">
          {[0, 1].map((i) => (
            <div key={i} className="card h-[340px] p-5">
              <Sk w={320} h={16} />
              <Sk w={220} h={12} className="mt-2.5" />
              <Sk w="100%" h={44} className="mt-5" />
              <Sk w="100%" h={40} className="mt-5" />
              <Sk w="100%" h={96} className="mt-5" />
            </div>
          ))}
        </div>
        <div className="card h-[460px] p-5">
          <Sk w={140} h={11} />
          <Sk w={220} h={16} className="mt-2.5" />
          <Sk w="100%" h={60} className="mt-4" />
        </div>
      </div>
    </>
  );
}
