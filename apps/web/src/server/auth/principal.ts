// Who is signed in for the request being served. handle() (every API route) and the page guard resolve the session
// cookie to a Principal and run the handler inside runAs(); the incident commands read it with currentPrincipal().
// No Next.js imports here, so the commands and their tests can use it without a request.

import { AsyncLocalStorage } from "node:async_hooks";
import type { AppRole } from "@ops/adapters/src/db/authStore";

export type { AppRole };

export interface Principal {
  /** The signed-in person's account id (app_users.id). */
  id: string;
  displayName: string;
  role: AppRole;
}

const g = globalThis as unknown as { __opsPrincipal?: AsyncLocalStorage<Principal> };
const store = (g.__opsPrincipal ??= new AsyncLocalStorage<Principal>());

/** Runs `fn` as `p`: currentPrincipal() returns `p` inside it, across awaits. */
export function runAs<T>(p: Principal, fn: () => T): T {
  return store.run(Object.freeze({ ...p }), fn);
}

export function currentPrincipal(): Principal | null {
  return store.getStore() ?? null;
}

export const isAdmin = (p: Principal | null | undefined): boolean => p?.role === "admin";
