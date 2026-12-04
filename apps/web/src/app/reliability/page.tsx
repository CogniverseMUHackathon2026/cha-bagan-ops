import { Suspense } from "react";
import { Activity } from "lucide-react";
import { attempt, param } from "@/server/pages/data";
import { loadAlertStormTab, loadGrayTab, loadR8Tab, loadReviewTab, loadStormTab } from "@/server/pages/reliability";
import { EmptyState, ErrorState, PageFrame, PageHeader } from "@/components/pages/frame";
import { RELIABILITY_TABS, ReliabilitySkeleton, ReliabilityTabs, type ReliabilityTab } from "@/components/pages/reliability";
import { R8Section } from "@/components/pages/reliability-slo";
import { AlertStormSection, GraySection, StormSection } from "@/components/pages/reliability-scenarios";
import { ReviewSection } from "@/components/pages/reliability-review";
import { requirePageUser } from "@/server/auth/session";

export const metadata = { title: "Reliability · Cha-Bagan Ops" };

type SP = Promise<Record<string, string | string[] | undefined>>;

export default function ReliabilityPage({ searchParams }: { searchParams: SP }) {
  return (
    <PageFrame wide>
      <PageHeader eyebrow="Reliability" icon={Activity} title="Beyond one bad deploy." muted="The failures that fool dashboards.">
        Three days of counters with resets and gaps, a fix that removes the cause but not the outage, a slowdown no health check sees, and fifteen
        alerts that are really one incident. Every figure on this page is computed live from the recorded data.
      </PageHeader>
      <Suspense fallback={<TabsFallback />}>
        <Tabs searchParams={searchParams} />
      </Suspense>
      <Suspense fallback={<ReliabilitySkeleton />}>
        <Body searchParams={searchParams} />
      </Suspense>
    </PageFrame>
  );
}

function tabFrom(sp: Record<string, string | string[] | undefined>): ReliabilityTab {
  const raw = param(sp, "tab");
  return (RELIABILITY_TABS.find((t) => t.id === raw)?.id ?? "slo") as ReliabilityTab;
}

function hrefFor(sp: Record<string, string | string[] | undefined>) {
  return (t: ReliabilityTab) => {
    const q = new URLSearchParams();
    const s = param(sp, "s");
    if (s) q.set("s", s);
    if (t !== "slo") q.set("tab", t);
    const qs = q.toString();
    return `/reliability${qs ? `?${qs}` : ""}`;
  };
}

async function Tabs({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  return (
    <div className="rise mt-7 flex items-center gap-3">
      <ReliabilityTabs tab={tabFrom(sp)} hrefFor={hrefFor(sp)} />
    </div>
  );
}

function TabsFallback() {
  return (
    <div className="mt-7">
      <div className="seg">
        {RELIABILITY_TABS.map((t) => (
          <span key={t.id}>
            {t.label}
            <span className="mono text-[10.5px] text-ink-4">{t.tag}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

const REGEN = "Regenerate the advanced fixtures with pnpm fixtures:advanced, then reload. Nothing was changed.";

async function Body({ searchParams }: { searchParams: SP }) {
  await requirePageUser("/reliability");
  const tab = tabFrom(await searchParams);
  return <div className="mt-8">{await renderTab(tab)}</div>;
}

async function renderTab(tab: ReliabilityTab) {
  switch (tab) {
    case "storm": {
      const res = await attempt(loadStormTab);
      if (!res.ok) return <ErrorState error={res.error} hint={res.hint} />;
      if (!res.data.view) return <Missing what="Scenario M (metastable retry storm)" />;
      return <StormSection v={res.data.view} policy={res.data.policy} />;
    }
    case "gray": {
      const res = await attempt(loadGrayTab);
      if (!res.ok) return <ErrorState error={res.error} hint={res.hint} />;
      if (!res.data.view) return <Missing what="Scenario N (gray failure)" />;
      return <GraySection v={res.data.view} policy={res.data.policy} />;
    }
    case "alerts": {
      const res = await attempt(loadAlertStormTab);
      if (!res.ok) return <ErrorState error={res.error} hint={res.hint} />;
      if (!res.data.view) return <Missing what="Scenario O (alert storm)" />;
      return <AlertStormSection v={res.data.view} policy={res.data.policy} />;
    }
    case "review": {
      const res = await attempt(loadReviewTab);
      if (!res.ok) return <ErrorState error={res.error} hint={res.hint} />;
      return <ReviewSection review={res.data.review} source={res.data.source} calibration={res.data.calibration} policy={res.data.policy} />;
    }
    default: {
      const res = await attempt(loadR8Tab);
      if (!res.ok) return <ErrorState error={res.error} hint={res.hint} />;
      if (!res.data.view) return <Missing what="The 72-hour counter fixture (fixtures/advanced/slo-72h.json)" />;
      return <R8Section v={res.data.view} policy={res.data.policy} />;
    }
  }
}

function Missing({ what }: { what: string }) {
  return (
    <div className="card">
      <EmptyState title={`${what} is not on disk`}>{REGEN}</EmptyState>
    </div>
  );
}
