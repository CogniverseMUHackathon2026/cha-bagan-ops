import { connection } from "next/server";
import { PgNotificationStore } from "@ops/adapters";
import { currentPrincipal } from "@/server/auth/principal";
import { getCtx } from "@/server/context";
import { apiError, assertKnownFields, handle, readJson } from "@/server/http";

/** POST /api/notifications/read { ids: number[] } or { all: true } — marks notifications read for the signed-in person. */
export async function POST(req: Request) {
  await connection();
  return handle(async () => {
    const body = await readJson(req);
    if (body instanceof Response) return body;
    assertKnownFields(body, ["ids", "all"]);
    const all = body?.all === true;
    const ids = body?.ids;
    if (!all && (!Array.isArray(ids) || ids.length === 0 || ids.length > 500 || !ids.every((x) => Number.isSafeInteger(x) && x > 0))) {
      return apiError(422, "INVALID_FIELD", 'Send "ids" (1..500 notification ids) or "all": true', '{"ids": [12, 13]} or {"all": true}', { field: "ids" });
    }
    const me = currentPrincipal()!;
    const store = new PgNotificationStore((await getCtx()).sql);
    const marked = await store.markRead(me.id, all ? "all" : (ids as number[]));
    return Response.json({ marked, unread: await store.unreadCount(me.id) });
  });
}
