// Who is calling. Demo-grade identity: the caller names itself (`actor`, optional `role`, optional `actor_kind`).
// The directory below is the source of truth for roles: a directory person always acts with their directory role
// (a different claimed role is refused), and an id outside it is unknown: it is refused (403 UNKNOWN_ACTOR) at every
// human checkpoint and wherever an actor is recorded acting. Agents are told apart by id ("agent"/"bot" anywhere in
// it) or by `actor_kind: "agent"`, and only KNOWN_AGENTS may act as one; the platform's own components (SYSTEM_IDS)
// are system actors that a request body can never claim. Approver roles come from the safety policy
// (DestinationRule → platform-engineer, Rollout → service-owner, default sre-on-call).

import type { Actor } from "@ops/core";
import { forbidden, unprocessable } from "./errors";

export const HUMAN_ROLES = ["sre-on-call", "platform-engineer", "service-owner", "engineering-manager"] as const;

/** The role a human outside the directory acts with: none of the platform's roles. */
export const UNVERIFIED_ROLE = "unverified";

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

/**
 * The platform's own components act as system actors (never humans, never the model). These ids are reserved: a
 * request body can never claim one. In-process callers (worker, service, agent loop) pass an Actor object directly,
 * and an HTTP command that defaults to a component (verification → "verifier", plans → "planner") gets it only when
 * the body names no actor at all, which grants nothing a human checkpoint needs.
 */
export const SYSTEM_IDS = new Set(["platform", "planner", "verifier", "attribution-engine", "scheduler"]);

/** The agents the platform runs. An agent id outside this list is refused wherever an agent may act. */
export const KNOWN_AGENTS = new Set(["auto-agent"]);

export const inDirectory = (id: string): boolean => Object.hasOwn(DIRECTORY, id);

const isReservedId = (id: string): boolean => SYSTEM_IDS.has(id.toLowerCase());

/** Anything that names itself an agent or a bot is treated as one (least privilege when in doubt). */
export function isAgentId(id: string): boolean {
  return /agent|bot/i.test(id);
}

const KINDS = ["human", "agent", "system"] as const;

/** Parse `actor` (+ optional `role`, `actor_kind`) from a request body. Throws 422 with the field to fix, 403 on a role claim. */
export function parseActor(body: Record<string, unknown> | null, opts: { required?: boolean; fallback?: string } = {}): Actor {
  const raw = body?.actor;
  if (raw === undefined || raw === null || raw === "") {
    if (opts.required !== false || !opts.fallback) {
      throw unprocessable("FIELD_REQUIRED", "actor is required", 'Send "actor": a person id such as "sre-demo", or "auto-agent" for the agent');
    }
  } else if (typeof raw !== "string" || !raw.trim()) {
    throw unprocessable("INVALID_FIELD", "actor must be a non-empty string", 'e.g. "actor": "rakib.hasan@kolapata.example"');
  } else if (raw.length > 200 || raw.includes("\u0000")) {
    throw unprocessable("INVALID_FIELD", "actor is not a valid id", "At most 200 characters, no control bytes");
  }
  const fromBody = typeof raw === "string" && raw.trim() !== "";
  const id = fromBody ? (raw as string).trim() : opts.fallback!;
  // A platform component's id is never accepted from a request body: only the route's own default may be one.
  if (fromBody && isReservedId(id)) {
    throw forbidden("RESERVED_ACTOR", `"${id}" is a platform component and cannot be claimed by a request`, "Omit actor for the platform's own default, or act under your directory id (or auto-agent for the agent)", {
      reserved: [...SYSTEM_IDS],
      directory: Object.keys(DIRECTORY),
    });
  }

  const kindIn = body?.actor_kind;
  if (kindIn !== undefined && (typeof kindIn !== "string" || !(KINDS as readonly string[]).includes(kindIn))) {
    throw unprocessable("INVALID_FIELD", `actor_kind "${String(kindIn)}" is not valid`, `Use one of: ${KINDS.join(", ")}`);
  }
  const given = body?.role;
  if (given !== undefined && (typeof given !== "string" || ![...HUMAN_ROLES, "agent", "platform"].includes(given))) {
    throw unprocessable("INVALID_ROLE", `role "${String(given)}" is not a platform role`, `Use one of: ${HUMAN_ROLES.join(", ")}`);
  }
  const roleMismatch = (message: string, detail: string, extra: Record<string, unknown> = {}) =>
    forbidden("ROLE_MISMATCH", message, detail, { claimedRole: given ?? null, claimedKind: kindIn ?? null, ...extra });

  // System: only the platform's own components, and they cannot be claimed by anyone else.
  if (SYSTEM_IDS.has(id)) {
    if ((kindIn !== undefined && kindIn !== "system") || (given !== undefined && given !== "platform")) {
      throw roleMismatch(`"${id}" is a platform component; it acts as a system actor only`, "Drop role/actor_kind, or act under your own id");
    }
    return { id, role: "platform", kind: "system" };
  }
  if (kindIn === "system") {
    throw roleMismatch(`"${id}" cannot act as a system actor`, `Only the platform's own components are system actors: ${[...SYSTEM_IDS].join(", ")}`);
  }

  // Agents: by declaration, or by id (a directory person is never re-classified by a substring of their id).
  if (kindIn === "agent" || (!inDirectory(id) && isAgentId(id))) {
    if (given !== undefined && given !== "agent") {
      throw roleMismatch(`Agent "${id}" cannot hold the ${given} role`, "Human roles are held by named people in the directory; an agent acts as an agent", {
        holders: holdersOf(given),
      });
    }
    return { id, role: "agent", kind: "agent" };
  }

  // Humans: the directory decides the role.
  if (inDirectory(id)) {
    const role = DIRECTORY[id];
    if (given !== undefined && given !== role) {
      throw roleMismatch(`${id} holds the ${role} role, not ${given}`, `Drop "role" or send "role": "${role}"; ${given} is held by ${holdersOf(given).join(", ") || "nobody in the directory"}`, {
        directoryRole: role,
        holders: holdersOf(given),
      });
    }
    return { id, role, kind: "human" };
  }
  if (given !== undefined) {
    throw roleMismatch(
      `${id} is not in the directory, so it cannot hold the ${given} role`,
      `${given} is held by ${holdersOf(given).join(", ") || "nobody in the directory"}; act under a directory id or drop "role"`,
      { holders: holdersOf(given) },
    );
  }
  return { id, role: UNVERIFIED_ROLE, kind: "human" };
}

export function holdersOf(role: string): string[] {
  return Object.entries(DIRECTORY)
    .filter(([, r]) => r === role)
    .map(([id]) => id);
}

/** 403 UNKNOWN_ACTOR: an id that is neither a directory person nor one of the platform's agents. */
function unknownActor(actor: Actor, what: string, roles?: string[]): never {
  const holders = roles?.length ? roles.flatMap(holdersOf) : Object.keys(DIRECTORY);
  const directory = Object.keys(DIRECTORY);
  throw forbidden(
    "UNKNOWN_ACTOR",
    `${what} requires ${roles?.length ? `the ${roles.join(" or ")} role` : "a person in the directory"}; ${actor.id} is not in the directory and holds no role`,
    `Act under a directory id (${directory.join(", ")})${roles?.length ? `; ${roles.join(" or ")} is held by ${holders.join(", ") || "nobody"}` : ""}`,
    { requiredRole: roles?.[0] ?? null, actorRole: actor.role, holders, directory },
  );
}

/**
 * 403 unless the actor is a human in the directory (optionally holding one of `roles`). Every human checkpoint
 * records a named person with a role, so an id outside the directory is refused (UNKNOWN_ACTOR) whether or not a role
 * is required; `verified` is kept for callers that state it explicitly and is now always the case.
 */
export function requireHuman(actor: Actor, what: string, roles?: string[], _opts: { verified?: boolean } = {}): void {
  if (actor.kind !== "human") {
    const need = roles?.length ? `a human ${roles.join(" or ")}` : "a human";
    throw forbidden("HUMAN_REQUIRED", `${what} is a human decision; ${actor.kind} "${actor.id}" cannot do it`, `Requires ${need}${roles?.length ? ` (held by ${roles.flatMap(holdersOf).join(", ")})` : ""}`, {
      requiredRole: roles?.[0] ?? null,
      holders: roles?.length ? roles.flatMap(holdersOf) : undefined,
    });
  }
  if (!inDirectory(actor.id)) unknownActor(actor, what, roles);
  if (roles?.length && !roles.includes(actor.role)) {
    throw forbidden(
      "ROLE_REQUIRED",
      `${what} requires the ${roles.join(" or ")} role; ${actor.id} is ${actor.role}`,
      `Ask a ${roles.join(" or ")} (${roles.flatMap(holdersOf).join(", ") || "none in the directory"}) to do it`,
      { requiredRole: roles[0], actorRole: actor.role, holders: roles.flatMap(holdersOf) },
    );
  }
}

/**
 * 403 unless the actor is someone the platform knows: a directory person, one of the platform's own agents
 * (KNOWN_AGENTS), or a platform component (reachable only as a route's default, never from a body). Used where an
 * agent may act as well as a human (execute, plan, verify, run the agent), so every recorded actor is attributable.
 */
export function requireKnownActor(actor: Actor, what: string): void {
  if (actor.kind === "system") return;
  if (actor.kind === "agent") {
    if (KNOWN_AGENTS.has(actor.id)) return;
    throw forbidden(
      "UNKNOWN_ACTOR",
      `${what}: agent "${actor.id}" is not one of the platform's agents`,
      `Known agents: ${[...KNOWN_AGENTS].join(", ")}; people act under a directory id (${Object.keys(DIRECTORY).join(", ")})`,
      { knownAgents: [...KNOWN_AGENTS], directory: Object.keys(DIRECTORY) },
    );
  }
  if (!inDirectory(actor.id)) unknownActor(actor, what);
}
