// The live feed's shared secret. demo-mesh publishes snapshots (POST /api/live/runs) and pulls/reports remediation
// orders (/api/live/remediations) with the same token.
//
// Without LIVE_INGEST_TOKEN (the zero-config local demo) only a caller on this machine is accepted. A Next.js route
// handler is not given the socket's remote address; Next's server sets `x-forwarded-for` to it, but only when the
// client did not send that header itself (base-server.js: `req.headers['x-forwarded-for'] ??= socket.remoteAddress`).
// So the check below stops other machines on the LAN that call the server's LAN address, and browser pages on other
// sites (Origin / Sec-Fetch-Site), but a deliberate client that forges `Host: localhost` and `X-Forwarded-For:
// 127.0.0.1` is not stopped by headers alone. Anything reachable from other machines must set LIVE_INGEST_TOKEN.

import { timingSafeEqual } from "node:crypto";
import { apiError } from "./http";

/** 127.0.0.0/8, ::1 and their IPv4-mapped forms, or the name localhost. */
function isLoopbackAddress(raw: string): boolean {
  let a = raw.trim().toLowerCase();
  if (a.startsWith("[")) a = a.slice(1, a.indexOf("]") > 0 ? a.indexOf("]") : undefined);
  if (a === "localhost" || a === "::1" || a === "0:0:0:0:0:0:0:1") return true;
  if (a.startsWith("::ffff:")) a = a.slice("::ffff:".length);
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

function hostnameOf(hostHeader: string): string | null {
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch {
    return null;
  }
}

/**
 * Whether the request came from this machine, by what the server can see: every `x-forwarded-for` hop and the Host
 * are loopback, and a browser request (Origin / Sec-Fetch-Site) is same-origin on a loopback origin.
 */
export function isLoopbackRequest(req: Request): boolean {
  const h = req.headers;
  const fwd = h.get("x-forwarded-for");
  // Next always sets it from the socket; without it the caller's address is unknown, so not local.
  if (!fwd) return false;
  if (!fwd.split(",").every((hop) => isLoopbackAddress(hop))) return false;
  const host = hostnameOf(h.get("x-forwarded-host") ?? h.get("host") ?? "");
  if (!host || !isLoopbackAddress(host)) return false;
  const hostOnly = hostnameOf(h.get("host") ?? "");
  if (h.get("host") && (!hostOnly || !isLoopbackAddress(hostOnly))) return false;
  const origin = h.get("origin");
  if (origin) {
    let originHost = "";
    try {
      originHost = new URL(origin).hostname; // "null" (sandboxed page, file://) throws: not local
    } catch {
      return false;
    }
    if (!isLoopbackAddress(originHost)) return false;
  }
  if ((h.get("sec-fetch-site") ?? "").toLowerCase() === "cross-site") return false;
  return true;
}

/**
 * With LIVE_INGEST_TOKEN set, a caller must send `Authorization: Bearer <token>`.
 * Unset, only a caller on this machine may call (see the header comment for what that check can and cannot stop).
 */
export function liveAuthorised(req: Request): boolean {
  const token = process.env.LIVE_INGEST_TOKEN;
  if (!token) return isLoopbackRequest(req);
  const got = Buffer.from((req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

export const liveUnauthorised = () =>
  apiError(
    401,
    "UNAUTHORISED",
    process.env.LIVE_INGEST_TOKEN ? "Missing or wrong ingest token" : "Live routes accept only local callers while LIVE_INGEST_TOKEN is unset",
    process.env.LIVE_INGEST_TOKEN
      ? "Send Authorization: Bearer <LIVE_INGEST_TOKEN>"
      : "Call from this machine (http://localhost:3000), or set LIVE_INGEST_TOKEN on the platform and the same value for demo-mesh, then send Authorization: Bearer <token>",
  );
