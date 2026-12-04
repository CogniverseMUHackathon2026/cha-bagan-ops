// The live feed's shared secret. demo-mesh publishes snapshots (POST /api/live/runs) and pulls/reports remediation
// orders (/api/live/remediations) with the same token.

import { timingSafeEqual } from "node:crypto";
import { apiError } from "./http";

/** With LIVE_INGEST_TOKEN set, a caller must send `Authorization: Bearer <token>`; unset, any local caller may call. */
export function liveAuthorised(req: Request): boolean {
  const token = process.env.LIVE_INGEST_TOKEN;
  if (!token) return true;
  const got = Buffer.from((req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

export const liveUnauthorised = () => apiError(401, "UNAUTHORISED", "Missing or wrong ingest token", "Send Authorization: Bearer <LIVE_INGEST_TOKEN>");
