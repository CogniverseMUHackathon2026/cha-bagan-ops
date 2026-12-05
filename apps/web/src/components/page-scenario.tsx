"use client";

// A page whose URL does not name its scenario (/incidents/INC-580) tells the shell which scenario it shows, so the
// top-bar switcher and sidebar links follow the incident rather than falling back to scenario A. The value is tied
// to the path that set it: once the person navigates away it no longer applies, even before the page unmounts.

import { useEffect, useSyncExternalStore } from "react";

type Claim = { path: string; scenario: string } | null;
let claim: Claim = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

/** Renders nothing; declares that the page at `path` shows `scenario`. */
export function PageScenario({ path, scenario }: { path: string; scenario: string }) {
  useEffect(() => {
    const mine = { path, scenario: scenario.toUpperCase() };
    claim = mine;
    emit();
    return () => {
      if (claim === mine) {
        claim = null;
        emit();
      }
    };
  }, [path, scenario]);
  return null;
}

/** The scenario the page at `path` declared, if any (null on the server and before the page has mounted). */
export function usePageScenario(path: string): string | null {
  const c = useSyncExternalStore(
    subscribe,
    () => claim,
    () => null,
  );
  return c && same(c.path, path) ? c.scenario : null;
}

function same(a: string, b: string) {
  const norm = (p: string) => {
    try {
      return decodeURIComponent(p).toLowerCase();
    } catch {
      return p.toLowerCase();
    }
  };
  return norm(a) === norm(b);
}
