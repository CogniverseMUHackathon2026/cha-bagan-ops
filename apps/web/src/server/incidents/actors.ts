// Who is calling. Demo-grade identity: the caller names itself (`actor`, optional `role`); agents are told
// apart from humans by id, and humans must carry one of the platform roles. Approver roles come from the
// safety policy (DestinationRule → platform-engineer, Rollout → service-owner, default sre-on-call).

import type { Actor } from "@ops/core";
import { forbidden, unprocessable } from "./errors";

export const HUMAN_ROLES = ["sre-on-call", "platform-engineer", "service-owner", "engineering-manager"] as const;

/** Synthetic people from the fixtures and the demo, with the role each one holds. */
export const DIRECTORY: Record<string, string> = {
  "sre-demo": "sre-on-call",
  "sre-demo@kolapata.example": "sre-on-call",
  "tanvir.hossain@kolapata.example": "sre-on-call",
  "rakib.hasan@kolapata.example": "platform-engineer",
  "platform-demo": "platform-engineer",
  "farhana.akter@kolapata.example": "service-owner",
  "owner-demo": "service-owner",
  "manager-demo": "engineering-manager",
};

/** The platform's own components act as system actors (never humans, never the model). */
export const SYSTEM_IDS = new Set(["platform", "planner", "verifier", "attribution-engine", "scheduler"]);

export function isAgentId(id: string): boolean {
  return /^(auto-)?agent$/i.test(id) || /^agent[-:]/i.test(id) || /-agent$/i.test(id) || /\[bot\]$/.test(id);
}

/** Parse `actor` (+ optional `role`, `actor_kind`) from a request body. Throws 422 with the field to fix. */
export function parseActor(body: Record<string, unknown> | null, opts: { required?: boolean; fallback?: string } = {}): Actor {
  const raw = body?.actor;
  if (raw === undefined || raw === null || raw === "") {
    if (opts.required !== false || !opts.fallback) {
      throw unprocessable("FIELD_REQUIRED", "actor is required", 'Send "actor": a person id such as "sre-demo", or "auto-agent" for the agent');
    }
  } else if (typeof raw !== "string" || !raw.trim()) {
    throw unprocessable("INVALID_FIELD", "actor must be a non-empty string", 'e.g. "actor": "rakib.hasan@kolapata.example"');
  }
  const id = typeof raw === "string" && raw.trim() ? raw.trim() : opts.fallback!;
  const kind =
    body?.actor_kind === "agent" || body?.actor_kind === "system"
      ? (body.actor_kind as "agent" | "system")
      : SYSTEM_IDS.has(id)
        ? "system"
        : isAgentId(id)
          ? "agent"
          : "human";
  if (kind !== "human") return { id, role: kind === "agent" ? "agent" : "platform", kind };

  const given = body?.role;
  if (given !== undefined && (typeof given !== "string" || !(HUMAN_ROLES as readonly string[]).includes(given))) {
    throw unprocessable("INVALID_ROLE", `role "${String(given)}" is not a platform role`, `Use one of: ${HUMAN_ROLES.join(", ")}`);
  }
  const role = (given as string | undefined) ?? DIRECTORY[id];
  if (!role) {
    throw unprocessable("ROLE_REQUIRED", `Human actor "${id}" has no role`, `Send "role": one of ${HUMAN_ROLES.join(", ")} (or use a directory id such as sre-demo / platform-demo)`);
  }
  return { id, role, kind: "human" };
}

export function holdersOf(role: string): string[] {
  return Object.entries(DIRECTORY)
    .filter(([, r]) => r === role)
    .map(([id]) => id);
}

/** 403 unless the actor is a human (optionally holding one of `roles`). */
export function requireHuman(actor: Actor, what: string, roles?: string[]): void {
  if (actor.kind !== "human") {
    const need = roles?.length ? `a human ${roles.join(" or ")}` : "a human";
    throw forbidden("HUMAN_REQUIRED", `${what} is a human decision; ${actor.kind} "${actor.id}" cannot do it`, `Requires ${need}${roles?.length ? ` (held by ${roles.flatMap(holdersOf).join(", ")})` : ""}`, {
      requiredRole: roles?.[0] ?? null,
    });
  }
  if (roles?.length && !roles.includes(actor.role)) {
    throw forbidden(
      "ROLE_REQUIRED",
      `${what} requires the ${roles.join(" or ")} role; ${actor.id} is ${actor.role}`,
      `Ask a ${roles.join(" or ")} (${roles.flatMap(holdersOf).join(", ") || "none in the directory"}) to do it`,
      { requiredRole: roles[0], actorRole: actor.role, holders: roles.flatMap(holdersOf) },
    );
  }
}
