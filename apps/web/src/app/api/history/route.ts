import { connection, type NextRequest } from "next/server";
import { getCtx } from "@/server/context";
import { apiError, handle, intParam } from "@/server/http";

export async function GET(req: NextRequest) {
  await connection();
  return handle(async () => {
    const q = req.nextUrl.searchParams;
    const limit = intParam(q.get("limit"), 200, 1, 1000);
    if (limit === null) return apiError(422, "INVALID_LIMIT", "limit is invalid", "limit must be a whole number 1..1000");
    const entity = q.get("entity") ?? undefined;
    const ctx = await getCtx();
    const events = await ctx.audit.list({ entityId: entity, limit });
    return Response.json({ entity: entity ?? null, count: events.length, events });
  });
}
