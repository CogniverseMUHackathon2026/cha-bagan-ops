"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Activity,
  BookOpenCheck,
  Check,
  ChevronDown,
  CornerDownLeft,
  GitCommitHorizontal,
  Gauge,
  GitBranch,
  GitPullRequest,
  FileSearch,
  FolderGit2,
  History,
  Link2,
  ScanSearch,
  Sparkles,
  LayoutDashboard,
  Loader2,
  Moon,
  Network,
  Play,
  Search,
  ShieldCheck,
  Siren,
  Sun,
} from "lucide-react";
import { LogoMark } from "./brand";
import { NotificationBell } from "./notification-bell";
import { CONSOLE_HUMAN, LEVEL_SHORT, LEVELS, loadSettings, updateSettings, useSettings, useSettingsBroadcast } from "./settings-client";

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
  { href: "/reliability", label: "Reliability", icon: Activity, hint: "R8" },
  { href: "/audit", label: "Audit log", icon: History, hint: "R6" },
];

const GITOPS = [
  { href: "/gitops", label: "Overview", icon: GitBranch, exact: true },
  { href: "/gitops/connect", label: "Connect Repository", icon: Link2 },
  { href: "/gitops/repositories", label: "Repositories", icon: FolderGit2 },
  { href: "/gitops/explorer", label: "Repository Explorer", icon: FileSearch },
  { href: "/gitops/analysis", label: "Configuration Analysis", icon: ScanSearch },
  { href: "/gitops/changes", label: "Change History", icon: History },
  { href: "/gitops/recommendations", label: "AI Recommendations", icon: Sparkles },
  { href: "/gitops/pull-requests", label: "Pull Requests", icon: GitPullRequest },
];

/**
 * Where "replay scenario X" should land from the current page: stay on the same page (keeping its other
 * query params, e.g. the agent's mode) with the new scenario; an incident page moves to that scenario's incident.
 */
function scenarioHref(path: string, search: string, id: string) {
  if (path.startsWith("/incidents/")) return `/incidents/${id}`;
  const q = new URLSearchParams(search);
  q.set("s", id);
  return `${path}?${q.toString()}`;
}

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
/**
 * Open incidents: per scenario, the incident of its latest replay run (the one the list and the detail page show)
 * that is not resolved yet; older replays are history. Run ids embed a timestamp (RUN-A-20261204075025-559a), so
 * within one scenario comparing them as strings orders runs by time. Incident numbers do not follow run order.
 */
function useOpenIncidents(path: string) {
  const [n, setN] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    fetch("/api/incidents")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!live || !d) return;
        const latest = new Map<string, { runId: string; number: number; status: string }>();
        for (const i of (d.incidents ?? []) as { scenarioId: string; runId: string; number: number; status: string }[]) {
          const cur = latest.get(i.scenarioId);
          if (!cur || i.runId > cur.runId || (i.runId === cur.runId && i.number > cur.number)) latest.set(i.scenarioId, i);
        }
        setN([...latest.values()].filter((i) => i.status !== "RESOLVED").length);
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
    <aside className="sticky top-0 flex h-dvh w-[232px] flex-none flex-col overflow-y-auto border-r border-line bg-canvas/70 px-3 pb-3 pt-4 backdrop-blur">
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

      <div className="mt-6 px-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-4">GitOps</div>
      <div className="mt-1.5 flex flex-col gap-0.5">
        {GITOPS.map((n) => (
          <Link
            key={n.href}
            href={n.href}
            data-on={n.exact ? path === n.href : path.startsWith(n.href)}
            className="flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[13px] font-medium text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink data-[on=true]:bg-accent-soft data-[on=true]:font-semibold data-[on=true]:text-accent-ink"
          >
            <n.icon size={16} strokeWidth={2} className="opacity-70" />
            {n.label}
          </Link>
        ))}
      </div>

      <AutonomyCard path={path} />
    </aside>
  );
}

/**
 * The agent's real autonomy level and kill switch (GET /api/settings), not a picture of them.
 * The kill switch is a control: engaging or releasing it asks once inline, then PUTs /api/settings as the
 * console's human (audited) and refreshes the page so any plan on screen re-gates at the new level.
 */
function AutonomyCard({ path }: { path: string }) {
  const router = useRouter();
  const live = useSettings();
  const s = live?.settings ?? null;
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const refresh = useCallback(() => router.refresh(), [router]);
  useSettingsBroadcast(refresh);
  // Re-read on navigation, so a change made elsewhere (another console, the API) shows up.
  useEffect(() => {
    void loadSettings();
  }, [path]);

  const kill = !!s?.killSwitch;
  const eff = s?.effectiveAutonomy ?? null;
  const effIdx = eff ? LEVELS.indexOf(eff) : -1;

  const flip = async () => {
    if (!s) return;
    setBusy(true);
    setErr(null);
    const r = await updateSettings(
      { kill_switch: !kill },
      kill ? "kill switch released from the console sidebar" : "kill switch engaged from the console sidebar",
    );
    setBusy(false);
    if (!r.ok) return setErr(r.message);
    setAsking(false);
    router.refresh();
  };

  return (
    <div className={`mt-auto rounded-xl bg-surface p-3 shadow-card ${kill ? "ring-1 ring-crit/40" : ""}`}>
      <div className="flex items-center justify-between">
        <div className="label">Agent autonomy</div>
        {s ? (
          <span className={`mono text-[11px] font-semibold ${kill ? "text-crit-ink" : "text-accent-ink"}`} title={kill ? `Set to ${s.autonomy}; the kill switch forces L0` : `Effective level ${s.effectiveAutonomy}`}>
            {kill ? (
              <>
                L0 <span className="font-medium text-ink-4 line-through">{s.autonomy}</span>
              </>
            ) : (
              s.effectiveAutonomy
            )}
          </span>
        ) : (
          <span className="mono text-[11px] text-ink-4">{live?.error ? "n/a" : "…"}</span>
        )}
      </div>
      <div className="mt-2 flex gap-1" aria-hidden="true">
        {LEVELS.map((l, i) => (
          <span key={l} className={`h-1.5 flex-1 rounded-full ${s && i <= effIdx ? (kill ? "bg-crit" : "bg-accent") : "bg-surface-3"}`} />
        ))}
      </div>
      <div className="mt-2 text-[12px] leading-snug text-ink-2" aria-live="polite">
        {s ? (kill ? "Kill switch on: the agent only observes. Nothing runs." : LEVEL_SHORT[s.effectiveAutonomy]) : live?.error ? "Settings unavailable: the server's level applies." : "Reading the server's setting…"}
      </div>
      <div className="mt-2.5 border-t border-line pt-2.5">
        <div className="flex items-center justify-between">
          <span className="text-[12px] font-medium text-ink-2">Kill switch</span>
          <button
            role="switch"
            aria-checked={kill}
            aria-label={kill ? "Kill switch is on. Release it" : "Kill switch is off. Engage it"}
            disabled={!s || busy}
            onClick={() => {
              setErr(null);
              setAsking((a) => !a);
            }}
            className={`pill !h-5 cursor-pointer !text-[10.5px] transition-shadow hover:shadow-card disabled:cursor-default disabled:opacity-60 ${kill ? "pill-crit" : "pill-mute"}`}
          >
            {kill ? (
              <>
                <span className="dot dot-live" /> on · L0
              </>
            ) : (
              "armed · off"
            )}
          </button>
        </div>
        {asking && s && (
          <div className="rise mt-2 rounded-lg bg-surface-2 p-2 ring-1 ring-line" role="group" aria-label="Confirm kill switch change">
            <div className="text-[11.5px] leading-snug text-ink-2">
              {kill
                ? `Release it? Every incident goes back to ${s.autonomy}.`
                : "Engage it? Every incident drops to L0: the agent stops acting."}{" "}
              <span className="text-ink-4">Audited as {CONSOLE_HUMAN}.</span>
            </div>
            <div className="mt-2 flex gap-1.5">
              <button
                className={`btn !h-7 flex-1 !px-2 !text-[12px] ${kill ? "btn-primary" : "bg-crit text-white hover:opacity-90"}`}
                onClick={flip}
                disabled={busy}
                autoFocus
              >
                {busy && <Loader2 size={12} className="animate-spin" />}
                {kill ? "Release" : "Engage"}
              </button>
              <button className="btn btn-ghost !h-7 !px-2 !text-[12px]" onClick={() => setAsking(false)} disabled={busy}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {err && (
          <div className="mt-2 text-[11.5px] leading-snug text-crit-ink [overflow-wrap:anywhere]" role="alert">
            {err}
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------- top bar ---------------- */
export interface ShellUser {
  id: string;
  displayName: string;
  role: "engineer" | "admin";
}

export function Topbar({ catalog, user }: { catalog: CatalogItem[]; user: ShellUser }) {
  const s = useScenario();
  const path = usePathname();
  const search = useSearchParams().toString();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [palette, setPalette] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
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
    router.push(scenarioHref(path, search, id));
  };

  return (
    <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-line bg-canvas/80 px-6 backdrop-blur-md">
      <button
        onClick={() => setPalette(true)}
        aria-keyshortcuts="Control+K Meta+K"
        aria-haspopup="dialog"
        className="flex h-8 w-[340px] items-center gap-2 rounded-lg bg-surface px-2.5 text-left text-[13px] text-ink-3 shadow-card transition-shadow hover:shadow-pop"
      >
        <Search size={15} />
        Jump to a page, incident or replay…
        <span className="ml-auto flex gap-0.5">
          <span className="kbd">Ctrl</span>
          <span className="kbd">K</span>
        </span>
      </button>

      <div className="relative ml-auto" ref={ref}>
        <button
          ref={trigger}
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
            aria-label="Replay a recorded incident window"
            className="rise absolute right-0 top-10 w-[380px] overflow-hidden rounded-xl bg-surface p-1.5 shadow-pop"
            ref={(el) => {
              // Opening the menu moves focus to the current scenario so the arrow keys work straight away.
              if (el && !el.contains(document.activeElement)) el.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") return trigger.current?.focus();
              if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
              e.preventDefault();
              const opts = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')];
              const at = opts.indexOf(document.activeElement as HTMLButtonElement);
              opts[(at + (e.key === "ArrowDown" ? 1 : -1) + opts.length) % opts.length]?.focus();
            }}
          >
            <div className="px-2.5 pb-1.5 pt-1 label">Replay a recorded incident window</div>
            {catalog.map((c) => (
              <button
                key={c.id}
                role="option"
                aria-selected={c.id === s}
                onClick={() => go(c.id)}
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-surface-3 focus-visible:bg-surface-3"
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
      <NotificationBell />
      <UserMenu user={user} />

      {palette && <CommandPalette catalog={catalog} scenario={s} onClose={() => setPalette(false)} />}
    </header>
  );
}

/* ---------------- signed-in person ---------------- */
function UserMenu({ user }: { user: ShellUser }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onClick);
    return () => window.removeEventListener("mousedown", onClick);
  }, []);
  const initials = user.displayName.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase() || user.id.slice(0, 2).toUpperCase();
  const signOut = async () => {
    setBusy(true);
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    window.location.assign("/login");
  };
  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Signed in as ${user.displayName} (${user.role})`}
        className="grid h-8 w-8 place-items-center rounded-full bg-[conic-gradient(from_200deg,#13955f,#f3d27a,#e9744e,#13955f)] p-[2px]"
      >
        <span className="grid h-full w-full place-items-center rounded-full bg-surface text-[11px] font-bold text-ink">{initials}</span>
      </button>
      {open && (
        <div role="menu" className="rise absolute right-0 top-10 w-[240px] rounded-xl bg-surface p-1.5 shadow-pop">
          <div className="px-2.5 py-2">
            <div className="truncate text-[13px] font-semibold text-ink">{user.displayName}</div>
            <div className="mt-0.5 flex items-center gap-1.5 text-[12px] text-ink-3">
              <span className="mono truncate">{user.id}</span>
              <span className={`pill ${user.role === "admin" ? "pill-info" : "pill-mute"} !h-[18px] !px-1.5 !text-[10.5px]`}>{user.role}</span>
            </div>
            <div className="mt-1.5 text-[11.5px] leading-snug text-ink-4">
              {user.role === "admin" ? "You can approve or reject actions and raise autonomy." : "You can investigate, plan and execute approved actions; approvals need an admin."}
            </div>
          </div>
          <button role="menuitem" onClick={signOut} disabled={busy} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink hover:bg-surface-3">
            {busy ? <Loader2 size={14} className="animate-spin" /> : null} Sign out
          </button>
        </div>
      )}
    </div>
  );
}

/* ---------------- command palette ---------------- */
interface PaletteItem {
  group: string;
  label: string;
  hint?: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  href: string;
}

function CommandPalette({ catalog, scenario, onClose }: { catalog: CatalogItem[]; scenario: string; onClose: () => void }) {
  const router = useRouter();
  const path = usePathname();
  const search = useSearchParams().toString();
  const [q, setQ] = useState("");
  const [i, setI] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => input.current?.focus(), []);

  const items = useMemo(() => {
    const all: PaletteItem[] = [
      { group: "Go to", label: "Overview", hint: "edge health", icon: LayoutDashboard, href: `/?s=${scenario}` },
      { group: "Go to", label: "Incidents", hint: "ranked by what users felt", icon: Siren, href: `/incidents?s=${scenario}` },
      ...WORKSPACE.map((w) => ({ group: "Go to", label: w.label, hint: w.hint, icon: w.icon, href: `${w.href}?s=${scenario}` })),
      ...catalog.map((c) => ({
        group: "Open incident",
        label: `INC-${c.id} · ${c.title}`,
        hint: "cause, evidence, safe next step",
        icon: Siren,
        href: `/incidents/${c.id}`,
      })),
      ...catalog.map((c) => ({
        group: "Replay scenario on this page",
        label: `${c.id} · ${c.title}`,
        hint: c.id === scenario ? "current" : undefined,
        icon: Play,
        href: scenarioHref(path, search, c.id),
      })),
      { group: "Learn", label: "How the user-visible SLI is measured", icon: BookOpenCheck, href: `/?s=${scenario}#sli` },
      { group: "Learn", label: "Burn-rate ladder: which window pages", icon: Activity, href: `/?s=${scenario}#burn` },
    ];
    const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return terms.length ? all.filter((x) => terms.every((t) => `${x.group} ${x.label} ${x.hint ?? ""}`.toLowerCase().includes(t))) : all;
  }, [q, catalog, scenario, path, search]);

  // Keep the active row visible while moving with the arrow keys.
  useEffect(() => {
    list.current?.querySelector(`[data-k="${i}"]`)?.scrollIntoView({ block: "nearest" });
  }, [i]);

  const pick = (k: number) => {
    const it = items[k];
    if (!it) return;
    router.push(it.href);
    onClose();
  };

  let lastGroup = "";
  return (
    <div className="fixed inset-0 z-50 grid place-items-start bg-[rgb(6_20_14/0.35)] pt-[12vh] backdrop-blur-[3px]" onMouseDown={onClose}>
      <div
        className="rise mx-auto w-[600px] overflow-hidden rounded-2xl bg-surface shadow-float"
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
      >
        <div className="flex items-center gap-2.5 border-b border-line px-4">
          <Search size={17} className="text-ink-3" />
          <input
            ref={input}
            value={q}
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={items.length ? `palette-${i}` : undefined}
            aria-label="Search pages, incidents and replays"
            onChange={(e) => {
              setQ(e.target.value);
              setI(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setI((v) => (items.length ? (v + 1) % items.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setI((v) => (items.length ? (v - 1 + items.length) % items.length : 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                pick(i);
              } else if (e.key === "Tab") e.preventDefault();
            }}
            placeholder="Jump to a page, open an incident, replay a scenario…"
            className="h-14 flex-1 bg-transparent text-[15px] text-ink outline-none placeholder:text-ink-4 focus-visible:shadow-none"
          />
          <span className="kbd">Esc</span>
        </div>
        <div ref={list} id="palette-list" role="listbox" aria-label="Results" className="max-h-[380px] scroll-py-2 overflow-y-auto p-2">
          {items.length === 0 && <div className="px-3 py-8 text-center text-[13px] text-ink-3">Nothing matches “{q}”.</div>}
          {items.map((it, k) => {
            const head = it.group !== lastGroup ? it.group : null;
            lastGroup = it.group;
            return (
              <div key={`${it.group}-${it.label}`} role="presentation">
                {head && (
                  <div className="px-3 pb-1 pt-2.5 label" role="presentation">
                    {head}
                  </div>
                )}
                <button
                  id={`palette-${k}`}
                  data-k={k}
                  role="option"
                  aria-selected={k === i}
                  tabIndex={-1}
                  onMouseMove={() => k !== i && setI(k)}
                  onClick={() => pick(k)}
                  data-on={k === i}
                  className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[13.5px] text-ink-2 data-[on=true]:bg-accent-soft data-[on=true]:text-ink"
                >
                  <it.icon size={16} className="flex-none text-ink-3" />
                  <span className="truncate">{it.label}</span>
                  {it.hint && <span className="flex-none truncate text-[12px] text-ink-4">{it.hint}</span>}
                  <CornerDownLeft size={14} className={`ml-auto flex-none text-accent ${k === i ? "" : "opacity-0"}`} />
                </button>
              </div>
            );
          })}
        </div>
        <div className="flex items-center gap-3 border-t border-line bg-surface-2 px-4 py-2 text-[11.5px] text-ink-3">
          <span className="flex items-center gap-1">
            <span className="kbd">↑</span>
            <span className="kbd">↓</span> move
          </span>
          <span className="flex items-center gap-1">
            <span className="kbd">Enter</span> open
          </span>
          <span className="ml-auto num">
            {items.length} result{items.length === 1 ? "" : "s"}
          </span>
        </div>
      </div>
    </div>
  );
}
