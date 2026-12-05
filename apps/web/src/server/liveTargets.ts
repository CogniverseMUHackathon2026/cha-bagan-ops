// Which objects a live feed's remediation order may name (demo-mesh/runtime/PROTOCOL.md, "Real remediation").
//
// A live system applies an order to a real file chosen from the order's kind and name (demo-mesh: mesh/<plural>/<name>.json,
// services/<name>.mjs). The remediator resolves and confines that path itself; the platform also refuses to create or
// serve an order whose kind is not one a live system knows or whose name is not a plain Kubernetes-style name, so a
// forged snapshot (fake revision with objectName "../../x") can never turn into an order at all.

/** Kinds a live remediator can change. */
export const LIVE_OBJECT_KINDS = ["Deployment", "DestinationRule", "VirtualService", "EnvoyFilter", "ConfigMap"] as const;

/** A Kubernetes object name as a DNS label: lowercase letters, digits and "-", starting alphanumeric, at most 63. */
export const LIVE_OBJECT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Field segments that would reach an object's prototype in the remediator's leaf walk. */
const RESERVED_FIELD_SEGMENT = /(^|[.[\]])(__proto__|prototype|constructor)([.[\]]|$)/;

/** Why an order for `kind/name` (field) must not exist, or null when it may. */
export function liveTargetProblem(kind: unknown, name: unknown, field?: unknown): string | null {
  if (typeof kind !== "string" || !(LIVE_OBJECT_KINDS as readonly string[]).includes(kind)) {
    return `object kind ${JSON.stringify(String(kind ?? "")).slice(0, 80)} is not one a live system can change (${LIVE_OBJECT_KINDS.join(", ")})`;
  }
  if (typeof name !== "string" || !LIVE_OBJECT_NAME.test(name)) {
    return `object name ${JSON.stringify(String(name ?? "")).slice(0, 80)} is not a valid object name (lowercase letters, digits and "-", at most 63 characters)`;
  }
  if (field !== undefined && field !== null && RESERVED_FIELD_SEGMENT.test(String(field))) {
    return `field ${JSON.stringify(String(field)).slice(0, 80)} names a reserved key`;
  }
  return null;
}
