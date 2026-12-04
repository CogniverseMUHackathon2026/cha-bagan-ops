import { connection, type NextRequest } from "next/server";
import { PgNotificationStore } from "@ops/adapters";
import { currentPrincipal } from "@/server/auth/principal";
import { getCtx } from "@/server/context";
import { assertCleanParams, handle, intParam, apiError } from "@/server/http";

/**
 * GET /api/notifications?limit=20 — the in-app notifications the worker relayed (newest first), each with the
 * incident it is about, how it was detected (worker in the background, or a request) and whether the telemetry was a
 * replay ("fixture") or live; plus the signed-in person's unread count. Read flags are per person.
 */
export async function GET(req: NextRequest) {
  await connection();
  return handle(async () => {
    assertCleanParams(req.nextUrl.searchParams, "query parameter");
    const limit = intParam(req.nextUrl.searchParams.get("limit"), 20, 1, 100);
    if (limit === null) return apiError(422, "INVALID_FIELD", "limit must be a whole number 1..100", "e.g. ?limit=20", { field: "limit" });
    const me = currentPrincipal()!;
    const store = new PgNotificationStore((await getCtx()).sql);
    const [items, unread] = await Promise.all([store.list(me.id, limit), store.unreadCount(me.id)]);
    return Response.json({ items, unread });
  });
}
