// Who is calling. The signed-in person (the session; see server/auth) is the only source of human identity and role:
// a request body can no longer name who it acts as. Rules for the optional body fields `actor` / `actor_kind` / `role`:
//  - absent: the command runs as the signed-in person, or, where the route has a platform component as its default
//    actor (the planner proposes plans, the verifier measures recovery), as that component on the person's request;
//  - the signed-in person's own id, or that default component: accepted;
//  - an agent id ("agent"/"bot" in it) or actor_kind "agent": the command runs as that agent, with an agent's (lesser)
//    rights, requested by the signed-in person;
//  - anyone else (another person, another platform component, actor_kind "system"): 403 ACTOR_MISMATCH, recorded as
//    an attempt to act under another identity;
//  - a `role` other than the one the session gives: 403 ROLE_MISMATCH.
// Console roles: "engineer" (investigate, plan, execute what an admin approved, verify, close) and "admin"
// (additionally approve or reject actions and make the platform less safe). Approver roles from the safety policy
// (DestinationRule → platform-engineer, Rollout → service-owner, default sre-on-call) are held by every admin.

import type { Actor } from "@ops/core";
import { currentPrincipal, type AppRole, type Principal } from "../auth/principal";
import { forbidden, HttpError, unprocessable } from "./errors";

/** The safety policy's approver roles; an admin holds all of them. */
export const HUMAN_ROLES = ["sre-on-call", "platform-engineer", "service-owner", "engineering-manager"] as const;

/** The platform's own components act as system actors (never humans, never the model). */
export const SYSTEM_IDS = new Set(["platform", "planner", "verifier", "attribution-engine", "scheduler"]);

/** Anything that names itself an agent or a bot is treated as one (least privilege when in doubt). */
export function isAgentId(id: string): boolean {
  return /agent|bot/i.test(id);
}

const KINDS = ["human", "agent", "system"] as const;

export const unauthenticatedError = () =>
  new HttpError(401, "UNAUTHENTICATED", "Sign in to do this", 'POST /api/auth/login {"username", "password"}; the session cookie it sets authenticates later requests');

/** The signed-in person, or 401. */
export function requirePrincipal(): Principal {
  const p = currentPrincipal();
  if (!p) throw unauthenticatedError();
  return p;
}

/** The signed-in person as a lifecycle actor: their account id and console role. */
export const sessionActor = (p: Principal): Actor => ({ id: p.id, role: p.role, kind: "human" });

/**
 * Resolve who a command runs as, from the session (see the rules above). `fallback` names the platform component
 * the route uses when the body names nobody (e.g. "planner"); without one the signed-in person acts.
 */
export function parseActor(body: Record<string, unknown> | null, opts: { required?: boolean; fallback?: string } = {}): Actor {
  const me = requirePrincipal();
  const raw = body?.actor;
  if (raw !== undefined && raw !== null && raw !== "") {
    if (typeof raw !== "string" || !raw.trim()) throw unprocessable("INVALID_FIELD", "actor must be a non-empty string", "Leave actor out: you act as the signed-in person");
    if (raw.length > 200 || raw.includes("\u0000")) throw unprocessable("INVALID_FIELD", "actor is not a valid id", "At most 200 characters, no control bytes");
  }
  const named = typeof raw === "string" && raw.trim() ? raw.trim() : null;

  const kindIn = body?.actor_kind;
  if (kindIn !== undefined && (typeof kindIn !== "string" || !(KINDS as readonly string[]).includes(kindIn))) {
    throw unprocessable("INVALID_FIELD", `actor_kind "${String(kindIn)}" is not valid`, `Use one of: ${KINDS.join(", ")}`);
  }
  const given = body?.role;
  if (given !== undefined && typeof given !== "string") throw unprocessable("INVALID_ROLE", "role must be a string", "Leave role out: the session decides it");

  const systemFallback = opts.fallback && SYSTEM_IDS.has(opts.fallback) ? opts.fallback : null;
  const mismatch = (message: string) =>
    forbidden("ACTOR_MISMATCH", message, `You are signed in as ${me.id} (${me.role}); leave "actor" out to act as yourself`, {
      claimedActor: named,
      claimedKind: kindIn ?? null,
      signedInAs: me.id,
    });
  const roleCheck = (a: Actor): Actor => {
    if (given !== undefined && given !== a.role) {
      throw forbidden("ROLE_MISMATCH", `${a.id} acts with the ${a.role} role, not ${given}`, "Leave role out: the session decides it", { claimedRole: given, role: a.role });
    }
    return a;
  };

  // The route's own platform component (planner, verifier), named or by default.
  if ((named === null && systemFallback && kindIn !== "human" && kindIn !== "agent") || (named !== null && named === systemFallback)) {
    if (kindIn !== undefined && kindIn !== "system") throw mismatch(`"${systemFallback}" is a platform component; it acts as a system actor only`);
    return roleCheck({ id: systemFallback!, role: "platform", kind: "system" });
  }
  if (named === null || named === me.id) {
    if (kindIn === "system") throw mismatch(`${me.id} cannot act as a system actor`);
    if (kindIn === "agent") throw mismatch(`${me.id} is a person, not an agent; name the agent in "actor"`);
    return roleCheck(sessionActor(me));
  }
  if (SYSTEM_IDS.has(named) || kindIn === "system") throw mismatch(`Requests cannot act as the platform component "${named}"`);
  if (kindIn === "agent" || (kindIn !== "human" && isAgentId(named))) {
    return roleCheck({ id: named, role: "agent", kind: "agent" });
  }
  throw mismatch(`You cannot act as ${named}`);
}

/**
 * 403 unless the actor is the signed-in person (a human), holding `roles` when given. `roles` are console roles
 * ("admin"). `verified` is kept for call sites: every signed-in person is verified by their session.
 */
export function requireHuman(actor: Actor, what: string, roles?: AppRole[], _opts: { verified?: boolean } = {}): Principal {
  const me = requirePrincipal();
  if (actor.kind !== "human") {
    throw forbidden("HUMAN_REQUIRED", `${what} is a human decision; ${actor.kind} "${actor.id}" cannot do it`, roles?.includes("admin") ? "Requires a signed-in admin" : "Requires a signed-in person", {
      requiredRole: roles?.[0] ?? null,
    });
  }
  if (actor.id !== me.id) throw forbidden("ACTOR_MISMATCH", `${what} must be done by the signed-in person`, `You are signed in as ${me.id}`, { signedInAs: me.id });
  if (roles?.length && !roles.includes(me.role)) {
    throw forbidden("ADMIN_REQUIRED", `${what} requires the ${roles.join(" or ")} role; ${me.id} is ${me.role}`, "Ask an admin to do it", { requiredRole: roles[0], actorRole: me.role });
  }
  return me;
}

/** Who can grant a safety-policy approver role: every admin (shown in messages and approval requests). */
export function holdersOf(_role: string): string[] {
  return ["any admin"];
}
