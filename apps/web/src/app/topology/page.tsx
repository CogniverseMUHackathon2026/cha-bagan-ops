import { Suspense } from "react";
import { EyeOff, Network } from "lucide-react";
import { int, pctSmart } from "@/lib/format";
import { attempt, scenarioFrom } from "@/server/pages/data";
import { loadTopology } from "@/server/pages/topology";
import { ErrorState, PageFrame, PageHeader, Sk } from "@/components/pages/frame";
import { TopologyMap } from "@/components/pages/topology";
import { requirePageUser } from "@/server/auth/session";

export const metadata = { title: "Topology · Cha-Bagan Ops" };

type SP = Promise<Record<string, string | string[] | undefined>>;

const ROLE_TEXT: Record<string, { cls: string; label: string }> = {
  symptom: { cls: "bg-crit text-white", label: "symptom" },
  constrained: { cls: "bg-warn text-white dark:text-[#1a1200]", label: "constrained" },
  cause: { cls: "bg-ink text-canvas", label: "cause" },
  subset: { cls: "bg-warn text-white dark:text-[#1a1200]", label: "subset" },
};

export default function TopologyPage({ searchParams }: { searchParams: SP }) {
  return (
    <PageFrame>
      <PageHeader eyebrow="Topology" icon={Network} title="Who calls whom." muted="And who is actually hurt.">
        Eight services, one path that customers touch. The service returning errors is often the victim; the map shows which
        call is failing, who owns each hop, and which look-alikes were kept out on purpose.
      </PageHeader>
      <Suspense fallback={<TopologySkeleton />}>
        <TopologyBody searchParams={searchParams} />
      </Suspense>
    </PageFrame>
  );
}

async function TopologyBody({ searchParams }: { searchParams: SP }) {
  await requirePageUser("/topology");
  const s = scenarioFrom(await searchParams);
  const res = await attempt(() => loadTopology(s));
  if (!res.ok) return <ErrorState error={res.error} hint={res.hint} />;
  const v = res.data;
  if (!v) return <ErrorState error={`Replay ${s} could not be loaded`} hint="The fixture for this scenario is missing. Regenerate fixtures, then reload." />;

  const affected = v.nodes.filter((n) => n.role);
  const excluded = v.nodes.filter((n) => n.excludedReason);

  return (
    <>
      <section className="card rise mt-8 overflow-hidden" aria-label="Service map">
        <div className="card-hd !pb-0">
          <div>
            <h2 className="card-title">Service map · replay {s}</h2>
            <div className="card-sub">{v.title}. Select a service to see its owner, health and role.</div>
          </div>
          {v.failing ? (
            <span className="pill pill-crit">
              <span className="dot dot-live" /> {v.failing.from} → {v.failing.to}
            </span>
          ) : (
            <span className="pill pill-mute">no failing call between services</span>
          )}
        </div>
        <TopologyMap v={v} />
      </section>

      <div className="mt-6 grid grid-cols-2 gap-6">
        <section className="card rise overflow-hidden" aria-labelledby="br-h">
          <div className="card-hd">
            <div>
              <h2 id="br-h" className="card-title">
                Blast radius
              </h2>
              <div className="card-sub">Who is in it, and why. It never widens to a shared team or namespace.</div>
            </div>
          </div>
          <div className="mt-4 grid grid-cols-3 divide-x divide-line border-y border-line">
            <Fig label="Users felt" value={pctSmart(v.userVisible.errorRate)} sub={`${int(v.userVisible.bad)} of ${int(v.userVisible.total)}`} tone={v.userVisible.errorRate >= 0.001 ? "crit" : undefined} />
            <Fig label="Internal attempts" value={pctSmart(v.internal.errorRate)} sub={`${int(v.internal.bad)} of ${int(v.internal.total)}`} />
            <Fig
              label="Retry load"
              value={`${v.amplification.load.toFixed(2)}×`}
              sub={v.amplification.attemptsPerFailed ? `${v.amplification.attemptsPerFailed.toFixed(1)} attempts per failure` : "no retries"}
            />
          </div>
          <ul className="px-5 py-2">
            {affected.length === 0 && <li className="py-4 text-[13px] text-ink-3">No service is affected in this replay.</li>}
            {affected.map((n) => (
              <li key={n.id} className="grid grid-cols-[92px_minmax(0,1fr)] items-baseline gap-x-3 border-t border-line-2 py-3 first:border-t-0">
                <span>
                  <span className={`rounded-full px-1.5 text-[10.5px] font-semibold leading-[17px] ${ROLE_TEXT[n.role!].cls}`}>{ROLE_TEXT[n.role!].label}</span>
                </span>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="mono text-[12.5px] font-semibold text-ink">{n.id}</span>
                    <span className="mono text-[11px] text-ink-4">{n.owner}</span>
                  </div>
                  <div className="mt-0.5 text-[12.5px] leading-snug text-ink-2">{n.roleReason}</div>
                </div>
              </li>
            ))}
            {v.subset && (
              <li className="border-t border-line-2 py-3 text-[12.5px] text-ink-2">
                Confined to <span className="mono font-semibold text-ink">{v.subset}</span>
              </li>
            )}
          </ul>
        </section>

        <section className="card rise overflow-hidden" aria-labelledby="ko-h">
          <div className="card-hd">
            <div>
              <h2 id="ko-h" className="card-title">
                Kept out on purpose
              </h2>
              <div className="card-sub">Services that look involved but are not, and why.</div>
            </div>
            <EyeOff size={16} className="text-ink-4" />
          </div>
          <ul className="mt-3 px-5 pb-4">
            {v.lookAlikes.map((l) => (
              <li key={`${l.a}-${l.b}`} className="border-t border-line-2 py-3 first:border-t-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="mono rounded-md bg-accent-soft px-1.5 text-[12px] font-semibold text-accent-ink">{l.a}</span>
                  <span className="text-[12px] font-semibold text-warn-ink">≠</span>
                  <span className="mono rounded-md bg-surface-3 px-1.5 text-[12px] font-semibold text-ink-2">{l.b}</span>
                  <span className="pill pill-warn !h-[18px] !text-[10.5px]">look-alike</span>
                </div>
                <p className="mt-1.5 text-[12.5px] leading-snug text-ink-2">{l.why}</p>
              </li>
            ))}
            {excluded.map((n) => (
              <li key={n.id} className="border-t border-line-2 py-3 first:border-t-0">
                <span className="mono text-[12.5px] font-semibold text-ink">{n.id}</span>
                <p className="mt-0.5 text-[12.5px] leading-snug text-ink-2">{n.excludedReason}</p>
              </li>
            ))}
            {v.nodes
              .filter((n) => !n.edgePath && !n.role && !excluded.includes(n) && !v.lookAlikes.some((l) => l.b === n.id))
              .map((n) => (
                <li key={n.id} className="border-t border-line-2 py-3 first:border-t-0">
                  <span className="mono text-[12.5px] font-semibold text-ink">{n.id}</span>
                  <span className="mono ml-2 text-[11px] text-ink-4">{n.owner}</span>
                  <p className="mt-0.5 text-[12.5px] leading-snug text-ink-2">
                    Off the edge request path{n.calls.length ? `; it calls ${n.calls.join(" and ")}, but nothing on the user path calls it` : ""}. Its errors are
                    reported internally and never charged to the user-visible budget.
                  </p>
                </li>
              ))}
            {v.unknownServices.length > 0 && (
              <li className="border-t border-line-2 py-3">
                <span className="pill pill-warn">unknown service ids</span>
                <p className="mt-1.5 text-[12.5px] leading-snug text-ink-2">
                  <span className="mono">{v.unknownServices.join(", ")}</span> appeared in telemetry but are not in the directory. They are surfaced, not
                  silently mapped to a known service.
                </p>
              </li>
            )}
          </ul>
        </section>
      </div>
    </>
  );
}

function Fig({ label, value, sub, tone }: { label: string; value: string; sub: string; tone?: "crit" }) {
  return (
    <div className="min-w-0 px-5 py-3.5">
      <div className="label">{label}</div>
      <div className={`num mt-1 text-[20px] font-semibold leading-none tracking-[-0.02em] ${tone === "crit" ? "text-crit-ink" : "text-ink"}`}>{value}</div>
      <div className="num mt-1.5 text-[11.5px] leading-snug text-ink-3">{sub}</div>
    </div>
  );
}

function TopologySkeleton() {
  return (
    <>
      <div className="card mt-8 overflow-hidden">
        <div className="px-5 pt-4">
          <Sk w={180} h={14} />
          <Sk w={320} h={12} className="mt-2" />
        </div>
        <div className="grid grid-cols-[minmax(0,1fr)_264px]">
          <div className="p-5">
            <Sk w="100%" h={524} className="!rounded-[14px]" />
            <Sk w={460} h={12} className="mt-4" />
          </div>
          <div className="border-l border-line p-5">
            <Sk w={180} h={44} />
            <Sk w="100%" h={60} className="mt-6" />
            <Sk w="100%" h={80} className="mt-6" />
          </div>
        </div>
      </div>
      <div className="mt-6 grid grid-cols-2 gap-6">
        <div className="card h-[320px]" />
        <div className="card h-[320px]" />
      </div>
    </>
  );
}
