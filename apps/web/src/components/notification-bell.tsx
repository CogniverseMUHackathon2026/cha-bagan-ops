"use client";

// In-app notifications (GET /api/notifications): the bell in the top bar polls every 15 s and on focus, shows the
// signed-in person's unread count, and lists what the worker relayed (newly detected incidents first among them).
// Each item says how the incident was detected and whether its telemetry was a replay or live.

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, Loader2 } from "lucide-react";
import { sessionEnded } from "./session-client";

interface Item {
  id: number;
  channel: string;
  subject: string;
  body: string;
  incidentId: string;
  eventType: string | null;
  scenarioId: string | null;
  incidentStatus: string | null;
  severity: string | null;
  detectedBy: string | null;
  telemetryMode: string | null;
  createdAt: string;
  read: boolean;
}

const POLL_MS = 15_000;

function ago(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86_400)}d ago`;
}

const EVENT_LABEL: Record<string, string> = {
  incident_detected: "New incident",
  approval_requested: "Approval needed",
  incident_escalated: "Escalated",
  cause_declined: "Needs review",
};

export function NotificationBell() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Item[] | null>(null);
  const [unread, setUnread] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/notifications?limit=20", { cache: "no-store" });
      if (r.status === 401) return sessionEnded();
      const j = await r.json().catch(() => null);
      if (!r.ok) return setError(j?.message ?? `notifications unavailable (${r.status})`);
      setItems(j.items as Item[]);
      setUnread(Number(j.unread) || 0);
      setError(null);
    } catch (e) {
      setError(`notifications unavailable: ${(e as Error).message}`);
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), POLL_MS);
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", onClick);
    window.addEventListener("keydown", onKey);
    return () => {
      clearInterval(t);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("mousedown", onClick);
      window.removeEventListener("keydown", onKey);
    };
  }, [load]);

  const markRead = async (body: { ids: number[] } | { all: true }) => {
    const r = await fetch("/api/notifications/read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (r.status === 401) return sessionEnded();
    const j = await r.json().catch(() => null);
    if (r.ok) setUnread(Number(j?.unread) || 0);
  };

  const openItem = async (n: Item) => {
    setOpen(false);
    if (!n.read) {
      setItems((xs) => xs?.map((x) => (x.id === n.id ? { ...x, read: true } : x)) ?? xs);
      void markRead({ ids: [n.id] });
    }
    if (n.scenarioId) router.push(`/incidents/${n.scenarioId}`);
  };

  const markAll = async () => {
    setBusy(true);
    await markRead({ all: true });
    setItems((xs) => xs?.map((x) => ({ ...x, read: true })) ?? xs);
    setBusy(false);
  };

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => {
          setOpen((o) => !o);
          if (!open) void load();
        }}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"}
        className="relative grid h-8 w-8 place-items-center rounded-lg bg-surface text-ink-2 shadow-card hover:shadow-pop"
      >
        <Bell size={15} />
        {unread > 0 && (
          <span className="absolute -right-1 -top-1 grid h-[17px] min-w-[17px] place-items-center rounded-full bg-crit px-1 text-[10px] font-bold leading-none text-white">
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>
      {open && (
        <div role="dialog" aria-label="Notifications" className="rise absolute right-0 top-10 z-40 w-[400px] overflow-hidden rounded-xl bg-surface shadow-pop">
          <div className="flex items-center justify-between border-b border-line px-3.5 py-2.5">
            <div className="text-[13px] font-semibold text-ink">Notifications</div>
            <button className="link text-[12px] disabled:text-ink-4" onClick={markAll} disabled={busy || unread === 0}>
              {busy ? <Loader2 size={12} className="mr-1 inline animate-spin" /> : null}Mark all read
            </button>
          </div>
          <div className="max-h-[420px] overflow-y-auto">
            {error ? (
              <div role="alert" className="px-3.5 py-4 text-[12.5px] leading-snug text-crit-ink">
                {error}
              </div>
            ) : items === null ? (
              <div className="flex items-center gap-2 px-3.5 py-4 text-[12.5px] text-ink-3">
                <Loader2 size={14} className="animate-spin" /> Loading…
              </div>
            ) : items.length === 0 ? (
              <div className="px-3.5 py-4 text-[12.5px] leading-snug text-ink-3">
                No notifications yet. The worker (<span className="mono">pnpm worker</span>) detects incidents in the background and relays them here.
              </div>
            ) : (
              items.map((n) => (
                <button key={n.id} onClick={() => openItem(n)} className="flex w-full gap-2.5 border-b border-line px-3.5 py-2.5 text-left last:border-b-0 hover:bg-surface-3">
                  <span className={`mt-[6px] h-2 w-2 flex-none rounded-full ${n.read ? "bg-transparent" : "bg-accent"}`} aria-label={n.read ? undefined : "unread"} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="text-[12.5px] font-semibold text-ink">{EVENT_LABEL[n.eventType ?? ""] ?? (n.eventType ?? "update").replace(/_/g, " ")}</span>
                      <span className="mono text-[11.5px] text-ink-3">{n.incidentId}</span>
                      {n.severity && <span className="pill pill-crit !h-[17px] !px-1.5 !text-[10px]">{n.severity}</span>}
                      <span className="ml-auto flex-none text-[11px] text-ink-4">{ago(n.createdAt)}</span>
                    </span>
                    <span className="mt-0.5 block truncate text-[12px] text-ink-2" title={n.body}>
                      {n.body}
                    </span>
                    <span className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-4">
                      {n.telemetryMode && (
                        <span className={`pill ${n.telemetryMode === "live" ? "pill-warn" : "pill-info"} !h-[17px] !px-1.5 !text-[10px]`}>
                          {n.telemetryMode === "live" ? "live telemetry" : `replay${n.scenarioId ? ` ${n.scenarioId}` : ""} · fixture`}
                        </span>
                      )}
                      {n.detectedBy && <span>{n.detectedBy === "worker" ? "detected in the background" : "detected on request"}</span>}
                      {n.incidentStatus && <span>· now {n.incidentStatus.toLowerCase().replace(/_/g, " ")}</span>}
                    </span>
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
