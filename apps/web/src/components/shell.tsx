"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Activity,
  ArrowRight,
  BookOpenCheck,
  Check,
  ChevronDown,
  CornerDownLeft,
  GitCommitHorizontal,
  Gauge,
  History,
  LayoutDashboard,
  Moon,
  Network,
  Play,
  Search,
  ShieldCheck,
  Siren,
  Sun,
} from "lucide-react";
import { LogoMark } from "./brand";

export interface CatalogItem {
  id: string;
  title: string;
}

const NAV = [
  { href: "/", label: "Overview", icon: LayoutDashboard, match: (p: string) => p === "/" },
  { href: "/incidents", label: "Incidents", icon: Siren, match: (p: string) => p.startsWith("/incidents") },
];
const WORKSPACE = [
  { href: "/slo", label: "SLO policy", icon: Gauge, hint: "R1" },
  { href: "/changes", label: "Changes", icon: GitCommitHorizontal, hint: "R2" },
  { href: "/topology", label: "Topology", icon: Network, hint: "R3" },
  { href: "/agent", label: "Agent", icon: ShieldCheck, hint: "R15" },
  { href: "/audit", label: "Audit log", icon: History, hint: "R6" },
];

function useScenario() {
  const sp = useSearchParams();
  const path = usePathname();
  const fromPath = path.startsWith("/incidents/") ? path.split("/")[2] : null;
  return (fromPath ?? sp.get("s") ?? "A").toUpperCase();
}

/* ---------------- theme ---------------- */
// The theme lives on <html data-theme> (set before paint by the layout script); subscribe to it directly.
const subscribeTheme = (cb: () => void) => {
  const mo = new MutationObserver(cb);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => mo.disconnect();
};
const readTheme = () => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");

export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribeTheme, readTheme, () => null);
  const flip = () => {
    const next = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    localStorage.setItem("theme", next);
  };
  return (
    <button className="btn btn-ghost !h-8 !w-8 !p-0" onClick={flip} aria-label="Toggle colour theme" title="Toggle theme">
      {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
    </button>
  );
}

/* ---------------- sidebar ---------------- */
/** Open incidents: the newest incident of each scenario that is not resolved yet (older replays are history). */
function useOpenIncidents(path: string) {
  const [n, setN] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    fetch("/api/incidents")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!live || !d) return;
        const newest = new Map<string, { number: number; status: string }>();
        for (const i of (d.incidents ?? []) as { scenarioId: string; number: number; status: string }[]) {
          const cur = newest.get(i.scenarioId);
          if (!cur || i.number > cur.number) newest.set(i.scenarioId, i);
        }
        setN([...newest.values()].filter((i) => i.status !== "RESOLVED").length);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [path]);
  return n;
}

export function Sidebar() {
  const path = usePathname();
  const s = useScenario();
  const open = useOpenIncidents(path);
  return (
    <aside className="sticky top-0 flex h-dvh w-[232px] flex-none flex-col border-r border-line bg-canvas/70 px-3 pb-3 pt-4 backdrop-blur">
      <Link href={`/?s=${s}`} className="flex items-center gap-2.5 rounded-lg px-2 py-1">
        <LogoMark size={28} />
        <div className="leading-tight">
          <div className="text-[14px] font-semibold tracking-[-0.02em] text-ink">Cha-Bagan Ops</div>
          <div className="text-[11.5px] text-ink-3">Incident commander</div>
        </div>
      </Link>

      <div className="mt-4 rounded-[10px] bg-surface px-2.5 py-2 shadow-card">
        <div className="flex items-center justify-between">
          <div className="text-[12.5px] font-semibold text-ink">Kolapata Pay</div>
          <span className="pill pill-ok !h-[18px] !px-1.5 !text-[10.5px]">
            <span className="dot dot-live" /> live
          </span>
        </div>
        <div className="mt-0.5 text-[11.5px] text-ink-3">mesh · prod (simulated)</div>
      </div>

      <nav className="mt-5 flex flex-col gap-0.5" aria-label="Primary">
        {NAV.map((n) => {
          const on = n.match(path);
          const href = `${n.href}?s=${s}`;
          return (
            <Link
              key={n.label}
              href={href}
              data-on={on}
              className="group flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[13px] font-medium text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink data-[on=true]:bg-accent-soft data-[on=true]:font-semibold data-[on=true]:text-accent-ink"
            >
              <n.icon size={16} strokeWidth={2} className="opacity-80" />
              {n.label}
              {n.label === "Incidents" && !!open && (
                <span className="ml-auto rounded-full bg-crit px-1.5 text-[10.5px] font-semibold leading-[17px] text-white" aria-label={`${open} open incidents`}>
                  {open}
                </span>
              )}
            </Link>
          );
        })}
      </nav>

      <div className="mt-6 px-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-4">Workspace</div>
      <div className="mt-1.5 flex flex-col gap-0.5">
        {WORKSPACE.map((n) => (
          <Link
            key={n.label}
            href={`${n.href}?s=${s}`}
            data-on={path.startsWith(n.href)}
            className="flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[13px] font-medium text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink data-[on=true]:bg-accent-soft data-[on=true]:font-semibold data-[on=true]:text-accent-ink"
          >
            <n.icon size={16} strokeWidth={2} className="opacity-70" />
            {n.label}
            <span className="ml-auto mono text-[10.5px] text-ink-4">{n.hint}</span>
          </Link>
        ))}
      </div>

      <div className="mt-auto rounded-xl bg-surface p-3 shadow-card">
        <div className="flex items-center justify-between">
          <div className="label">Agent autonomy</div>
          <span className="mono text-[11px] font-semibold text-accent-ink">L2</span>
        </div>
        <div className="mt-2 flex gap-1" aria-hidden="true">
          {[0, 1, 2, 3].map((i) => (
            <span key={i} className={`h-1.5 flex-1 rounded-full ${i <= 2 ? "bg-accent" : "bg-surface-3"}`} />
          ))}
        </div>
        <div className="mt-2 text-[12px] leading-snug text-ink-2">Acts only with a named human&apos;s approval.</div>
        <div className="mt-2.5 flex items-center justify-between border-t border-line pt-2.5">
          <span className="text-[12px] font-medium text-ink-2">Kill switch</span>
          <span className="pill pill-mute !h-5 !text-[10.5px]">armed · off</span>
        </div>
      </div>
    </aside>
  );
}

/* ---------------- top bar ---------------- */
export function Topbar({ catalog }: { catalog: CatalogItem[] }) {
  const s = useScenario();
  const path = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [palette, setPalette] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const current = catalog.find((c) => c.id === s);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
      }
      if (e.key === "Escape") {
        setOpen(false);
        setPalette(false);
      }
    };
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onClick);
    };
  }, []);

  const go = (id: string) => {
    setOpen(false);
    router.push(path.startsWith("/incidents") ? `/incidents/${id}` : `/?s=${id}`);
  };

  return (
    <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-line bg-canvas/80 px-6 backdrop-blur-md">
      <button
        onClick={() => setPalette(true)}
        className="flex h-8 w-[340px] items-center gap-2 rounded-lg bg-surface px-2.5 text-left text-[13px] text-ink-3 shadow-card transition-shadow hover:shadow-pop"
      >
        <Search size={15} />
        Search services, commits, incidents…
        <span className="ml-auto flex gap-0.5">
          <span className="kbd">Ctrl</span>
          <span className="kbd">K</span>
        </span>
      </button>

      <div className="relative ml-auto" ref={ref}>
        <button
          onClick={() => setOpen((o) => !o)}
          className="flex h-8 items-center gap-2 rounded-lg bg-surface pl-2 pr-2.5 text-[13px] shadow-card hover:shadow-pop"
          aria-haspopup="listbox"
          aria-expanded={open}
        >
          <span className="grid h-5 w-5 place-items-center rounded-md bg-accent-soft text-[11px] font-bold text-accent-ink">{s}</span>
          <span className="font-medium text-ink">Replay</span>
          <span className="max-w-[220px] truncate text-ink-3">{current?.title ?? "scenario"}</span>
          <ChevronDown size={14} className="text-ink-3" />
        </button>
        {open && (
          <div
            role="listbox"
            className="rise absolute right-0 top-10 w-[380px] overflow-hidden rounded-xl bg-surface p-1.5 shadow-pop"
          >
            <div className="px-2.5 pb-1.5 pt-1 label">Replay a recorded incident window</div>
            {catalog.map((c) => (
              <button
                key={c.id}
                role="option"
                aria-selected={c.id === s}
                onClick={() => go(c.id)}
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-surface-3"
              >
                <span
                  className={`grid h-6 w-6 flex-none place-items-center rounded-md text-[11.5px] font-bold ${
                    c.id === s ? "bg-accent text-white" : "bg-surface-3 text-ink-2"
                  }`}
                >
                  {c.id}
                </span>
                <span className="truncate text-[13px] text-ink">{c.title}</span>
                {c.id === s && <Check size={15} className="ml-auto flex-none text-accent" />}
              </button>
            ))}
          </div>
        )}
      </div>

      <ThemeToggle />
      <div className="grid h-8 w-8 place-items-center rounded-full bg-[conic-gradient(from_200deg,#13955f,#f3d27a,#e9744e,#13955f)] p-[2px]">
        <div className="grid h-full w-full place-items-center rounded-full bg-surface text-[11px] font-bold text-ink">SR</div>
      </div>

      {palette && <CommandPalette catalog={catalog} scenario={s} onClose={() => setPalette(false)} />}
    </header>
  );
}

/* ---------------- command palette ---------------- */
function CommandPalette({ catalog, scenario, onClose }: { catalog: CatalogItem[]; scenario: string; onClose: () => void }) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [i, setI] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  const items = useMemo(() => {
    const all = [
      { group: "Go to", label: "Overview — edge health", icon: LayoutDashboard, run: () => router.push(`/?s=${scenario}`) },
      { group: "Go to", label: `Incident INC-${scenario} — cause, evidence, safe next step`, icon: Siren, run: () => router.push(`/incidents/${scenario}`) },
      ...catalog.map((c) => ({
        group: "Replay scenario",
        label: `${c.id} · ${c.title}`,
        icon: Play,
        run: () => router.push(`/?s=${c.id}`),
      })),
      { group: "Learn", label: "How the user-visible SLI is measured", icon: BookOpenCheck, run: () => router.push(`/?s=${scenario}#sli`) },
      { group: "Learn", label: "Burn-rate ladder: which window pages", icon: Activity, run: () => router.push(`/?s=${scenario}#burn`) },
    ];
    const t = q.trim().toLowerCase();
    return t ? all.filter((x) => x.label.toLowerCase().includes(t)) : all;
  }, [q, catalog, scenario, router]);

  const pick = (k: number) => {
    items[k]?.run();
    onClose();
  };

  let lastGroup = "";
  return (
    <div className="fixed inset-0 z-50 grid place-items-start bg-[rgb(6_20_14/0.35)] pt-[12vh] backdrop-blur-[3px]" onMouseDown={onClose}>
      <div
        className="rise mx-auto w-[600px] overflow-hidden rounded-2xl bg-surface shadow-float"
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Command palette"
      >
        <div className="flex items-center gap-2.5 border-b border-line px-4">
          <Search size={17} className="text-ink-3" />
          <input
            ref={input}
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setI(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setI((v) => Math.min(items.length - 1, v + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setI((v) => Math.max(0, v - 1));
              } else if (e.key === "Enter") pick(i);
            }}
            placeholder="Jump to a page, replay a scenario, or learn a concept…"
            className="h-14 flex-1 bg-transparent text-[15px] text-ink outline-none placeholder:text-ink-4"
          />
          <span className="kbd">Esc</span>
        </div>
        <div className="max-h-[380px] overflow-y-auto p-2">
          {items.length === 0 && <div className="px-3 py-8 text-center text-[13px] text-ink-3">Nothing matches “{q}”.</div>}
          {items.map((it, k) => {
            const head = it.group !== lastGroup ? it.group : null;
            lastGroup = it.group;
            return (
              <div key={it.label}>
                {head && <div className="px-3 pb-1 pt-2.5 label">{head}</div>}
                <button
                  onMouseEnter={() => setI(k)}
                  onClick={() => pick(k)}
                  data-on={k === i}
                  className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[13.5px] text-ink-2 data-[on=true]:bg-accent-soft data-[on=true]:text-ink"
                >
                  <it.icon size={16} className="flex-none text-ink-3" />
                  <span className="truncate">{it.label}</span>
                  {k === i ? (
                    <CornerDownLeft size={14} className="ml-auto text-accent" />
                  ) : (
                    <ArrowRight size={14} className="ml-auto opacity-0" />
                  )}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
