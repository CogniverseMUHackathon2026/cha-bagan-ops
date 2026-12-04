// Small status vocabulary shared by the workspace pages.

export function SeverityPill({ severity, title }: { severity: string; title?: string }) {
  const cls =
    severity === "SEV-1"
      ? "pill-crit"
      : severity === "SEV-2"
        ? "pill-warn"
        : severity === "SEV-3"
          ? "pill-info"
          : severity === "UNATTRIBUTED"
            ? "pill-mute"
            : "pill-mute";
  return (
    <span className={`pill ${cls} mono !text-[11px]`} title={title}>
      {severity === "SEV-1" && <span className="dot" />}
      {severity === "UNATTRIBUTED" ? "UNATTR." : severity}
    </span>
  );
}

export function Tone({ tone, children }: { tone: "ok" | "warn" | "info" | "crit" | "mute"; children: React.ReactNode }) {
  return (
    <span className={`pill pill-${tone}`}>
      <span className="dot" />
      {children}
    </span>
  );
}

/** A git-style sha chip. */
export function Sha({ sha, strong = false }: { sha: string; strong?: boolean }) {
  return (
    <span
      className={`mono inline-flex h-[20px] items-center rounded-md px-1.5 text-[11.5px] font-semibold ${
        strong ? "bg-accent text-white dark:text-[#03140d]" : "bg-surface-3 text-ink-2"
      }`}
    >
      {sha.slice(0, 7)}
    </span>
  );
}

/** Object reference: Kind/name in mono, with the kind muted. */
export function ObjRef({ kind, name, className = "" }: { kind: string; name: string; className?: string }) {
  return (
    <span className={`mono whitespace-nowrap text-[12px] ${className}`}>
      <span className="text-ink-3">{kind}/</span>
      <span className="font-semibold text-ink">{name}</span>
    </span>
  );
}

/** "200 → 20" value change. */
export function ValueChange({ from, to }: { from: string; to: string }) {
  return (
    <span className="mono inline-flex items-center gap-1.5 text-[12px]">
      <span className="rounded bg-crit-soft px-1 text-crit-ink line-through decoration-1">{from}</span>
      <span className="text-ink-4">→</span>
      <span className="rounded bg-accent-soft px-1 font-semibold text-accent-ink">{to}</span>
    </span>
  );
}
