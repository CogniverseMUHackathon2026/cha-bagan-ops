"use client";

// The signed-in person as the console shows them (GET /api/auth/me), read once per tab and shared by every component.
// Display only: the server reads the session cookie for every request and decides; the console never sends who it is.

import { useSyncExternalStore } from "react";

export interface Me {
  id: string;
  displayName: string;
  role: "engineer" | "admin";
}

type State = { me: Me | null; signedOut: boolean; error: string | null; loaded: boolean };
let state: State = { me: null, signedOut: false, error: null, loaded: false };
const listeners = new Set<() => void>();
let inflight: Promise<void> | null = null;

function set(next: Partial<State>) {
  state = { ...state, ...next, loaded: true };
  for (const l of listeners) l();
}

function load(): Promise<void> {
  if (inflight) return inflight;
  inflight = fetch("/api/auth/me", { cache: "no-store" })
    .then(async (r) => {
      const j = await r.json().catch(() => null);
      if (r.status === 401) set({ me: null, signedOut: true, error: null });
      else if (r.ok && j?.user) set({ me: j.user as Me, signedOut: false, error: null });
      else set({ error: j?.message ?? `could not read your session (${r.status})` });
    })
    .catch((e: Error) => set({ error: `could not read your session: ${e.message}` }))
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  if (!state.loaded && !inflight) void load();
  return () => {
    listeners.delete(cb);
  };
}

const read = () => state;
const serverRead = () => null;

/** The signed-in person (null while loading or during SSR). */
export function useMe(): State | null {
  return useSyncExternalStore(subscribe, read, serverRead);
}

/** A 401 from any API call: the session ended. Send the person to sign in again, back to this page. */
export function sessionEnded(): void {
  const here = window.location.pathname + window.location.search;
  window.location.assign(`/login?next=${encodeURIComponent(here)}`);
}
