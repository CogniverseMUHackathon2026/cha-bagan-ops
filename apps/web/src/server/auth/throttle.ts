// Failed sign-in throttle: after MAX_FAILURES failures for one username inside WINDOW_MS, further attempts
// are refused until the window passes. In-process memory: enough for one local instance; a multi-instance
// deployment would keep this in the shared store.

export const MAX_FAILURES = 10;
export const WINDOW_MS = 15 * 60 * 1000;

const g = globalThis as unknown as { __opsLoginFailures?: Map<string, number[]> };
const failures: Map<string, number[]> = (g.__opsLoginFailures ??= new Map<string, number[]>());

const recent = (key: string, now: number) => (failures.get(key) ?? []).filter((t) => now - t < WINDOW_MS);

/** Milliseconds until another attempt is allowed, or 0. */
export function retryAfterMs(key: string, now = Date.now()): number {
  const r = recent(key, now);
  return r.length >= MAX_FAILURES ? WINDOW_MS - (now - r[0]) : 0;
}

export function recordFailure(key: string, now = Date.now()): void {
  const r = recent(key, now);
  r.push(now);
  failures.set(key, r);
  if (failures.size > 10_000) for (const k of [...failures.keys()].slice(0, 5_000)) failures.delete(k);
}

export function clearFailures(key: string): void {
  failures.delete(key);
}
