// Session cookie <-> signed-in person. The cookie holds an opaque random token (httpOnly, SameSite=Lax, Secure in
// production); the server looks it up in app_sessions on every request, so signing out or disabling an account
// takes effect at once. This module is the only place that reads the cookie: API routes go through handle(), pages
// and server actions through requirePageUser() / requireActionUser().

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { PgAuthStore } from "@ops/adapters";
import { getCtx } from "../context";
import type { Principal } from "./principal";

export const SESSION_COOKIE = "cbo_session";
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export async function authStore(): Promise<PgAuthStore> {
  return new PgAuthStore((await getCtx()).sql);
}

/** The signed-in person for this request, or null. Memoised per render. */
export const getSessionUser = cache(async (): Promise<Principal | null> => {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return (await authStore()).sessionUser(token);
});

/** A path to return to after sign-in: same-origin relative paths only (no open redirect). */
export function safeNext(next: string | null | undefined): string {
  if (typeof next !== "string" || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\") || next.length > 500) return "/";
  if (next.startsWith("/login") || next.startsWith("/api/")) return "/";
  return next;
}

/** For pages: the signed-in person, or a redirect to /login (which comes back to `from`). */
export async function requirePageUser(from?: string): Promise<Principal> {
  let user: Principal | null = null;
  try {
    user = await getSessionUser();
  } catch {
    // The state store is unreachable: nobody can be verified. The sign-in page says so.
  }
  if (!user) redirect(`/login${from ? `?next=${encodeURIComponent(safeNext(from))}` : ""}`);
  return user;
}

export async function setSessionCookie(token: string, expiresAt: Date): Promise<void> {
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    expires: expiresAt,
  });
}

export async function clearSessionCookie(): Promise<void> {
  (await cookies()).set(SESSION_COOKIE, "", { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 0 });
}

export async function sessionToken(): Promise<string | null> {
  return (await cookies()).get(SESSION_COOKIE)?.value ?? null;
}
