// Audit page data: the append-only history, newest first, with the request time for relative labels.

import { getCtx } from "../context";

export async function loadAudit(limit = 1000) {
  const ctx = await getCtx();
  const events = await ctx.audit.list({ limit });
  return { events, nowMs: Date.now() };
}
