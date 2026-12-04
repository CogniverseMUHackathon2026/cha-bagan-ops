// Remediation orders of live feeds (demo-mesh/runtime/PROTOCOL.md, "Real remediation"): the listing the live system
// polls and the report it sends back once it has applied (or failed to apply) an order to the real system.

import type { LiveRemediation, LiveRemediationStatus } from "@ops/adapters/src/db/liveRemediationStore";
import { apiError, assertKnownFields } from "./http";
import type { IncidentCtx } from "./incidents/context";
import { isLiveFeed, LIVE_FEEDS } from "./scenarios";

const STATUSES: LiveRemediationStatus[] = ["pending", "applied", "failed"];

/** The order as the live system sees it (the scoped idempotency key stays internal). */
export function remediationView(r: LiveRemediation) {
  const { idempotencyKey: _k, ...view } = r;
  return view;
}

export async function listLiveRemediations(ctx: IncidentCtx, q: URLSearchParams): Promise<Response> {
  const feed = q.get("feed") ?? LIVE_FEEDS[0].id;
  if (!isLiveFeed(feed)) return apiError(404, "UNKNOWN_FEED", `"${feed}" is not a live feed`, `Known feeds: ${LIVE_FEEDS.map((f) => f.id).join(", ")}`);
  const status = q.get("status");
  if (status !== null && !STATUSES.includes(status as LiveRemediationStatus)) {
    return apiError(422, "INVALID_FIELD", `status must be one of ${STATUSES.join(", ")}`, `Got "${status}"`, { field: "status" });
  }
  const incident = q.get("incident") ?? undefined;
  const rows = await ctx.liveRemediations.list({ feed, status: (status ?? undefined) as LiveRemediationStatus | undefined, incidentId: incident });
  return Response.json({ feed, count: rows.length, remediations: rows.map(remediationView) });
}

const REPORT_FIELDS = ["status", "detail", "revertRevisionId"] as const;

export async function reportLiveRemediation(ctx: IncidentCtx, id: string, body: Record<string, unknown> | null): Promise<Response> {
  if (!body) return apiError(422, "FIELD_REQUIRED", "A report body is required", '{"status": "applied", "detail": "...", "revertRevisionId": "CFG-L0002"}');
  assertKnownFields(body, REPORT_FIELDS);
  const status = body.status;
  if (status !== "applied" && status !== "failed") {
    return apiError(422, "INVALID_FIELD", 'status must be "applied" or "failed"', `Got ${JSON.stringify(status)}`, { field: "status" });
  }
  const detail = body.detail === undefined || body.detail === null ? "" : body.detail;
  if (typeof detail !== "string" || detail.length > 2000) {
    return apiError(422, "INVALID_FIELD", "detail must be a string of at most 2000 characters", `Got ${typeof detail}`, { field: "detail" });
  }
  const rev = body.revertRevisionId === undefined ? null : body.revertRevisionId;
  if (rev !== null && (typeof rev !== "string" || !rev.trim() || rev.length > 200)) {
    return apiError(422, "INVALID_FIELD", "revertRevisionId must be a non-empty string (at most 200 characters) or null", `Got ${JSON.stringify(rev)}`, { field: "revertRevisionId" });
  }
  if (status === "failed" && !detail.trim()) {
    return apiError(422, "FIELD_REQUIRED", "detail is required when status is failed", "Say why the order could not be applied", { field: "detail" });
  }

  const r = await ctx.liveRemediations.report(id, { status, detail, revertRevisionId: rev === null ? null : rev.trim() });
  if (r.kind === "not_found") return apiError(404, "REMEDIATION_NOT_FOUND", `Remediation "${id}" was not found`, "List orders with GET /api/live/remediations?status=pending");
  if (r.kind === "conflict") {
    return apiError(409, "ALREADY_REPORTED", `${id} is already ${r.remediation.status}; a finished order never changes`, "Send the same report again (a no-op) or nothing", {
      remediation: remediationView(r.remediation),
    });
  }
  if (r.kind === "updated") {
    const o = r.remediation;
    await ctx.audit.append({
      entityId: o.incidentId,
      eventType: o.status === "applied" ? "live_remediation_applied" : "live_remediation_failed",
      actor: o.feed === "LIVE" ? "demo-mesh" : `live:${o.feed}`,
      payload: {
        remediationId: o.id,
        feed: o.feed,
        actionId: o.actionId,
        object: `${o.objectKind}/${o.objectName}`,
        field: o.field,
        fromValue: o.fromValue,
        toValue: o.toValue,
        revisionId: o.revisionId,
        revertRevisionId: o.revertRevisionId,
        detail: o.detail,
      },
    });
  }
  return Response.json({ remediation: remediationView(r.remediation), changed: r.kind === "updated" });
}
