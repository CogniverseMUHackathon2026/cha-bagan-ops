// The body of POST /api/scenarios/{id}/play: { actor? }. Kept apart from the route so the contract is unit-tested.

import { apiError, assertKnownFields } from "./http";

export const PLAY_FIELDS = ["actor"] as const;

/** Who played the scenario (default sre-demo). Throws a 422 Response on an unknown field or an invalid actor. */
export function playActorFrom(body: Record<string, unknown> | null): string {
  assertKnownFields(body, PLAY_FIELDS);
  const raw = body?.actor;
  if (raw !== undefined && (typeof raw !== "string" || !raw.trim() || raw.length > 200)) {
    throw apiError(422, "INVALID_FIELD", "actor must be a non-empty string", `Got ${JSON.stringify(raw)}`, { field: "actor" });
  }
  return typeof raw === "string" ? raw.trim() : "sre-demo";
}
