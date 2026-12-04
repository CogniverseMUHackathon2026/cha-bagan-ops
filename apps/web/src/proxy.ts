// Edge of the app: a cheap first line, not the authority. It
//  - sends a browser without a session cookie to /login (pages) or answers 401 (API), and
//  - refuses state-changing API requests sent from another site (Origin / Sec-Fetch-Site), on top of SameSite=Lax.
// The session itself is verified on the server where the data is read: handle() for every API route and
// requirePageUser() in every page, so an invalid or expired cookie that passes here is still refused there.

import { NextResponse, type NextRequest } from "next/server";

const SESSION_COOKIE = "cbo_session"; // kept in step with server/auth/session.ts
const PUBLIC_PAGES = new Set(["/login"]);
// The GitHub webhook carries no session: its handler verifies the HMAC signature (X-Hub-Signature-256) instead.
const PUBLIC_API = new Set(["/api/auth/login", "/api/auth/logout", "/api/livez", "/api/readyz", "/api/metrics", "/api/gitops/webhooks/github"]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function crossSite(req: NextRequest): boolean {
  if (req.headers.get("sec-fetch-site") === "cross-site") return true;
  const origin = req.headers.get("origin");
  if (!origin) return false; // non-browser clients (curl, scripts) send no Origin; the session cookie still has to be valid
  try {
    return new URL(origin).host !== (req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? req.nextUrl.host);
  } catch {
    return true;
  }
}

const json = (status: number, error: string, message: string, detail: string) => NextResponse.json({ error, message, detail }, { status });

export function proxy(req: NextRequest) {
  const path = req.nextUrl.pathname;
  const isApi = path.startsWith("/api/");

  if (isApi && !SAFE_METHODS.has(req.method) && crossSite(req)) {
    return json(403, "CROSS_SITE_REQUEST", "Cross-site requests cannot change state", "Use the console on this site");
  }
  if (isApi ? PUBLIC_API.has(path) : PUBLIC_PAGES.has(path)) return NextResponse.next();
  if (req.cookies.get(SESSION_COOKIE)?.value) return NextResponse.next();

  if (isApi) {
    return json(401, "UNAUTHENTICATED", "Sign in to use this endpoint", 'POST /api/auth/login {"username", "password"}; the session cookie it sets authenticates later requests');
  }
  const login = new URL("/login", req.url);
  const back = path + req.nextUrl.search;
  if (back !== "/") login.searchParams.set("next", back);
  return NextResponse.redirect(login);
}

export const config = {
  // Everything except Next's static assets and files with an extension (favicon, images).
  matcher: ["/((?!_next/static|_next/image|.*\\.[a-zA-Z0-9]+$).*)"],
};
