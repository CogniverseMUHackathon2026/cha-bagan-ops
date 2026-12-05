import { Suspense } from "react";
import { Gauge } from "lucide-react";
import { attempt, scenarioFrom } from "@/server/pages/data";
import { loadSloPage } from "@/server/pages/slo";
import { ErrorState, PageFrame, PageHeader, Sk } from "@/components/pages/frame";
import { ScenarioNotice } from "@/components/pages/scenario-notice";
import { scenarioState } from "@/server/pages/scenario-state";
import { readFixtureIndex } from "@/server/scenarios";
import { SloEditor } from "@/components/pages/slo";
import { SloHistory } from "@/components/pages/slo-history";

export const metadata = { title: "SLO policy · Cha-Bagan Ops" };

type SP = Promise<Record<string, string | string[] | undefined>>;

export default function SloPage({ searchParams }: { searchParams: SP }) {
  return (
    <PageFrame>
      <PageHeader eyebrow="SLO policy" icon={Gauge} title="One promise to every customer." muted="Counted the way they feel it.">
        The objective says how many payments may fail before we have broken our word. Some traffic never reached a customer,
        so we leave it out, and each rule below shows exactly what the number would be without it.
      </PageHeader>
      <Suspense fallback={<SloSkeleton />}>
        <SloBody searchParams={searchParams} />
      </Suspense>
    </PageFrame>
  );
}

async function SloBody({ searchParams }: { searchParams: SP }) {
  const s = scenarioFrom(await searchParams);
  // The preview replays the policy over this scenario's run: an id with no run (unknown, or a data set such as
  // R8-72H) gets the same state as every other page instead of an editor with nothing behind it.
  const st = scenarioState(readFixtureIndex(), s).kind;
  if (st === "unknown" || st === "not-replayable") return <ScenarioNotice id={s} hrefFor={(id) => `/slo?s=${id}`} />;
  const res = await attempt(() => loadSloPage(s));
  if (!res.ok) return <ErrorState error={res.error} hint={res.hint} />;
  const { slo, preview, history, title, nowMs } = res.data;
  return (
    <div className="mt-8 flex flex-col gap-6">
      <SloEditor
        key={`${slo.version}-${s}`}
        scenarioId={s}
        scenarioTitle={title}
        version={slo.version}
        saved={{ objective: slo.objective, windowDays: slo.windowDays, exclusions: slo.exclusions, historyAssumption: slo.historyAssumption }}
        initial={preview}
      />
      <SloHistory history={history} nowMs={nowMs} />
    </div>
  );
}

function SloSkeleton() {
  return (
    <div className="mt-8 flex flex-col gap-6">
      <div className="grid grid-cols-[minmax(0,1fr)_340px] items-start gap-6">
        <div className="card overflow-hidden">
          <div className="px-5 pb-4 pt-4">
            <Sk w={80} h={14} />
            <Sk w={380} h={12} className="mt-2" />
          </div>
          {[0, 1, 2].map((i) => (
            <div key={i} className="grid grid-cols-[200px_1fr] items-center gap-6 border-t border-line px-5 py-4">
              <div>
                <Sk w={110} h={13} />
                <Sk w={170} h={11} className="mt-2" />
              </div>
              <Sk w={i === 2 ? "100%" : 360} h={i === 2 ? 72 : 32} />
            </div>
          ))}
          <div className="border-t border-line px-5 py-4">
            <Sk w={140} h={13} />
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="mt-4 flex items-center gap-4">
                <Sk w={34} h={20} className="!rounded-full" />
                <Sk w="50%" h={13} />
                <Sk w={60} h={13} className="ml-auto" />
                <Sk w={70} h={13} />
              </div>
            ))}
          </div>
          <div className="h-[60px] border-t border-line bg-surface-2" />
        </div>
        <div className="card p-5">
          <Sk w={150} h={12} />
          <Sk w={160} h={34} className="mt-5" />
          <Sk w={200} h={12} className="mt-2" />
          <Sk w="100%" h={8} className="mt-6" />
          <Sk w="100%" h={8} className="mt-5" />
          <Sk w="100%" h={64} className="mt-6" />
          <Sk w="100%" h={8} className="mt-6" />
        </div>
      </div>
      <div className="card h-[300px]" />
    </div>
  );
}
