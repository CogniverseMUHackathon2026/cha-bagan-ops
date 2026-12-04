"use client";

// The platform's autonomy level and kill switch, as the server holds them (GET /api/settings).
// One small store shared by the sidebar card and the incident plan: whoever changes a setting updates the
// store, so every reader in this tab re-renders, and posts on a BroadcastChannel so other open tabs re-read it.
// Only a signed-in person changes these (PUT /api/settings is audited server-side under their account; raising
// autonomy or releasing the kill switch needs an admin).

import { useEffect, useSyncExternalStore } from "react";

export type Level = "L0" | "L1" | "L2" | "L3";
export const LEVELS: Level[] = ["L0", "L1", "L2", "L3"];

export interface PlatformSettings {
  autonomy: Level;
  killSwitch: boolean;
  /** What the agent actually runs at: the kill switch forces L0. */
  effectiveAutonomy: Level;
  updatedBy: string;
  updatedAt: string | null;
}

/** One line per level, short enough for the sidebar card. */
export const LEVEL_SHORT: Record<Level, string> = {
  L0: "Observes and explains; never acts.",
  L1: "Suggests; a human confirms each step.",
  L2: "Acts only with a named human's approval.",
  L3: "Runs allowlisted, reversible fixes, then reports.",
};

/** Who changes settings from the console: the signed-in person (the server reads the session; the body names nobody). */
export const CONSOLE_HUMAN = "your account";

type State = { settings: PlatformSettings | null; error: string | null };
let state: State = { settings: null, error: null };
const listeners = new Set<() => void>();
let inflight: Promise<void> | null = null;
const CHANNEL = "ops-settings";

function set(next: Partial<State>) {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

function parse(j: Record<string, unknown> | null): PlatformSettings | null {
  if (!j || typeof j.autonomy !== "string") return null;
  const kill = Boolean(j.killSwitch ?? j.kill_switch);
  const autonomy = j.autonomy as Level;
  return {
    autonomy,
    killSwitch: kill,
    effectiveAutonomy: ((j.effectiveAutonomy as Level | undefined) ?? (kill ? "L0" : autonomy)) as Level,
    updatedBy: String(j.updatedBy ?? "system"),
    updatedAt: (j.updatedAt as string | null | undefined) ?? null,
  };
}

/** Re-read the settings from the server (coalesces concurrent calls). */
export function loadSettings(): Promise<void> {
  if (inflight) return inflight;
  inflight = fetch("/api/settings", { cache: "no-store" })
    .then(async (r) => {
      const j = await r.json().catch(() => null);
      const s = r.ok ? parse(j) : null;
      set(s ? { settings: s, error: null } : { error: j?.message ?? `settings unavailable (${r.status})` });
    })
    .catch((e: Error) => set({ error: `settings unavailable: ${e.message}` }))
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  if (!state.settings && !inflight) void loadSettings();
  return () => {
    listeners.delete(cb);
  };
}

const read = () => state;
const serverRead = () => null;

/** Live settings for a client component; null until the first read finishes (and during SSR). */
export function useSettings(): State | null {
  return useSyncExternalStore(subscribe, read, serverRead);
}

/**
 * Change a setting on the server as the signed-in person. Returns the server's message on refusal.
 * The caller refreshes its route (router.refresh) so server-rendered gates re-evaluate at the new level.
 */
export async function updateSettings(change: { autonomy?: Level; kill_switch?: boolean }, reason: string): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const r = await fetch("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...change, reason }),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok) return { ok: false, message: `${r.status} ${j?.error ?? ""} · ${j?.message ?? "the server refused the change"}` };
    const s = parse(j);
    if (s) set({ settings: s, error: null });
    else await loadSettings();
    try {
      const bc = new BroadcastChannel(CHANNEL);
      bc.postMessage({ at: Date.now() });
      bc.close();
    } catch {
      /* no BroadcastChannel: other tabs pick it up on their next navigation */
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, message: `Network error: ${(e as Error).message}` };
  }
}

/** Another tab changed a setting: re-read it and let the caller refresh its server-rendered view. */
export function useSettingsBroadcast(onChange: () => void) {
  useEffect(() => {
    let bc: BroadcastChannel | null = null;
    try {
      bc = new BroadcastChannel(CHANNEL);
    } catch {
      return;
    }
    bc.onmessage = () => {
      void loadSettings();
      onChange();
    };
    return () => bc?.close();
  }, [onChange]);
}
