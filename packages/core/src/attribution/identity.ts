// Identity normalisation. Matching is EXACT on a normalised service id; it never uses name
// similarity, so fx-rates-service and fx-rates-cache stay different entities.

import type { ServiceInfo } from "../types";

/**
 * Normalise an Envoy cluster name, host or plain service name to a service id.
 * "outbound|8080||ledger-service.payments.svc.cluster.local" → "ledger-service"
 * "ledger-service.payments.svc.cluster.local:8080"          → "ledger-service"
 */
export function normaliseServiceId(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let s = String(raw).trim();
  if (s.includes("||")) s = s.split("||").pop() ?? s;
  s = s.replace(/:\d+$/, "");
  s = s.split(".")[0];
  return s.length > 0 ? s.toLowerCase() : null;
}

export function lookupService(services: ServiceInfo[], raw: string | undefined | null): { id: string | null; known: boolean } {
  const id = normaliseServiceId(raw);
  if (!id) return { id: null, known: false };
  return { id, known: services.some((s) => s.id === id) };
}

export type PrincipalClass = "human" | "bot" | "service_account" | "unknown";

/** Classify a principal name. A declared kind (from the change source) wins over inference. */
export function classifyPrincipal(name: string | undefined, declared?: string): PrincipalClass {
  if (declared === "human" || declared === "bot" || declared === "service_account") return declared;
  if (!name) return "unknown";
  const n = name.toLowerCase();
  if (n.startsWith("system:serviceaccount:")) return "service_account";
  if (/\[bot\]$|(^|[-_.])bot($|[-_.])|-bot$/.test(n)) return "bot";
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(n)) return "human";
  return "unknown";
}
