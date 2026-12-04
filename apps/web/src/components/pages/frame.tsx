// Shared page furniture for the workspace pages: frame, two-tone header, empty/error states, skeleton blocks.

import Link from "next/link";
import { AlertTriangle, ArrowRight, Inbox } from "lucide-react";

export function PageFrame({ children, wide = false }: { children: React.ReactNode; wide?: boolean }) {
  return <div className={`mx-auto w-full ${wide ? "max-w-[1240px]" : "max-w-[1120px]"} px-8 pb-24 pt-10`}>{children}</div>;
}

export function PageHeader({
  eyebrow,
  icon: Icon,
  title,
  muted,
  children,
  aside,
}: {
  eyebrow: string;
  icon?: React.ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  title: string;
  muted: string;
  children: React.ReactNode;
  aside?: React.ReactNode;
}) {
  return (
    <header className="rise flex items-end justify-between gap-8">
      <div className="min-w-0 max-w-[700px]">
        <div className="eyebrow flex items-center gap-2">
          {Icon && (
            <span className="grid h-5 w-5 place-items-center rounded-md bg-accent-soft text-accent-ink">
              <Icon size={12} strokeWidth={2.4} />
            </span>
          )}
          {eyebrow}
        </div>
        <h1 className="display mt-3 text-[34px] text-ink">
          {title} <span className="muted">{muted}</span>
        </h1>
        <p className="mt-3 max-w-[620px] text-[14.5px] leading-relaxed text-ink-2">{children}</p>
      </div>
      {aside && <div className="flex flex-none items-center gap-2 pb-1">{aside}</div>}
    </header>
  );
}

/** "Replay A · Connection pool collapsed" chip shown in page headers. */
export function ScenarioChip({ id, title }: { id: string; title?: string }) {
  return (
    <span className="inline-flex h-8 items-center gap-2 rounded-lg bg-surface pl-1.5 pr-3 text-[12.5px] shadow-card">
      <span className="grid h-5 w-5 place-items-center rounded-md bg-accent-soft text-[11px] font-bold text-accent-ink">{id}</span>
      <span className="font-medium text-ink">Replay</span>
      {title && <span className="max-w-[200px] truncate text-ink-3">{title}</span>}
    </span>
  );
}

export function ErrorState({ error, hint, action }: { error: string; hint: string; action?: { href: string; label: string } }) {
  return (
    <div className="card mt-8 flex items-start gap-4 p-6" role="alert">
      <span className="grid h-10 w-10 flex-none place-items-center rounded-xl bg-crit-soft text-crit-ink">
        <AlertTriangle size={18} />
      </span>
      <div className="min-w-0">
        <div className="text-[15px] font-semibold text-ink">{error}</div>
        <p className="mt-1 max-w-[640px] text-[13.5px] leading-relaxed text-ink-2">{hint}</p>
        {action && (
          <Link href={action.href} className="btn btn-outline mt-4">
            {action.label} <ArrowRight size={14} />
          </Link>
        )}
      </div>
    </div>
  );
}

export function EmptyState({
  title,
  children,
  action,
  icon: Icon = Inbox,
}: {
  title: string;
  children: React.ReactNode;
  action?: { href: string; label: string };
  icon?: React.ComponentType<{ size?: number; className?: string }>;
}) {
  return (
    <div className="flex flex-col items-center px-6 py-14 text-center">
      <span className="grid h-11 w-11 place-items-center rounded-2xl bg-surface-3 text-ink-3">
        <Icon size={19} />
      </span>
      <div className="mt-4 text-[14.5px] font-semibold text-ink">{title}</div>
      <p className="mt-1.5 max-w-[440px] text-[13px] leading-relaxed text-ink-3">{children}</p>
      {action && (
        <Link href={action.href} className="btn btn-outline mt-5">
          {action.label} <ArrowRight size={14} />
        </Link>
      )}
    </div>
  );
}

/** Skeleton line / block with fixed geometry so the final layout does not shift. */
export function Sk({ w = "100%", h = 12, className = "" }: { w?: number | string; h?: number; className?: string }) {
  return <span className={`skeleton block ${className}`} style={{ width: w, height: h }} />;
}

export function HeaderSkeleton() {
  return (
    <div className="flex flex-col">
      <Sk w={120} h={14} />
      <Sk w={520} h={32} className="mt-4" />
      <Sk w={440} h={14} className="mt-4" />
      <Sk w={360} h={14} className="mt-2" />
    </div>
  );
}

/** Small kind badge for principals: human / bot / service account / unknown. */
export function PrincipalBadge({ kind }: { kind: string }) {
  const map: Record<string, { label: string; cls: string }> = {
    human: { label: "human", cls: "pill-ok" },
    bot: { label: "bot", cls: "pill-info" },
    service_account: { label: "service account", cls: "pill-warn" },
  };
  const m = map[kind] ?? { label: kind.replace(/_/g, " "), cls: "pill-mute" };
  return <span className={`pill ${m.cls} !h-[18px] !px-1.5 !text-[10.5px]`}>{m.label}</span>;
}

export function Avatar({ name, kind, size = 22 }: { name: string; kind?: string; size?: number }) {
  const parts = name.split("@")[0].split(/[._-]/).filter(Boolean);
  const ini = ((parts[0]?.[0] ?? "?") + (parts[1]?.[0] ?? "")).toUpperCase();
  const tone =
    kind === "bot" ? "bg-info-soft text-info-ink" : kind === "service_account" ? "bg-warn-soft text-warn-ink" : "bg-accent-soft text-accent-ink";
  return (
    <span
      className={`grid flex-none place-items-center rounded-full text-[10px] font-bold ${tone}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {ini}
    </span>
  );
}
