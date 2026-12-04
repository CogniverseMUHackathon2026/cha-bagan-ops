// Console sign-in storage: people (app_users), sessions (app_sessions) and password hashing.
// Passwords are hashed with scrypt (node:crypto) and a per-user random salt, and compared in constant time.
// A session token is 32 random bytes handed to the browser; only its SHA-256 is stored, so the table alone cannot
// be replayed as a cookie.

import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import type { Sql } from "./client";

export type AppRole = "engineer" | "admin";
export const APP_ROLES: readonly AppRole[] = ["engineer", "admin"];

export interface AppUser {
  id: string;
  displayName: string;
  role: AppRole;
}

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function scrypt(password: string, salt: Buffer, N: number, r: number, p: number, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password.normalize("NFKC"), salt, keylen, { N, r, p, maxmem: 64 * 1024 * 1024 }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

/** `scrypt$N$r$p$<salt b64>$<hash b64>` */
export async function hashPassword(password: string): Promise<string> {
  if (typeof password !== "string" || password.length < 8) throw new Error("A password needs at least 8 characters");
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p, SCRYPT.keylen);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), key.toString("base64")].join("$");
}

/** Constant-time check; false (never a throw) for a malformed stored hash. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = typeof stored === "string" ? stored.split("$") : [];
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  if (![N, r, p].every((n) => Number.isInteger(n) && n > 0) || N > 1 << 20) return false;
  const salt = Buffer.from(parts[4], "base64");
  const want = Buffer.from(parts[5], "base64");
  if (!want.length) return false;
  const got = await scrypt(String(password ?? ""), salt, N, r, p, want.length);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** A hash no password matches, compared against when the user does not exist (same cost, no user enumeration by timing). */
let decoy: Promise<string> | null = null;
const decoyHash = () => (decoy ??= hashPassword(randomBytes(24).toString("base64")));

export const sessionTokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

export class PgAuthStore {
  constructor(private readonly sql: Sql) {}

  /** The user when `password` matches an enabled account, else null. */
  async verifyLogin(id: string, password: string): Promise<AppUser | null> {
    const [row] = await this.sql<{ id: string; display_name: string; role: AppRole; password_hash: string; disabled: boolean }[]>`
      SELECT id, display_name, role, password_hash, disabled FROM app_users WHERE id = ${id}`;
    const ok = await verifyPassword(password, row?.password_hash ?? (await decoyHash()));
    if (!row || !ok || row.disabled) return null;
    return { id: row.id, displayName: row.display_name, role: row.role };
  }

  async upsertUser(u: AppUser & { password: string }): Promise<void> {
    if (!APP_ROLES.includes(u.role)) throw new Error(`Unknown role ${u.role}`);
    const hash = await hashPassword(u.password);
    await this.sql`
      INSERT INTO app_users (id, display_name, role, password_hash)
      VALUES (${u.id}, ${u.displayName}, ${u.role}, ${hash})
      ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, role = EXCLUDED.role,
        password_hash = EXCLUDED.password_hash, disabled = false, updated_at = now()`;
  }

  async countUsers(): Promise<number> {
    const [r] = await this.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM app_users`;
    return r?.n ?? 0;
  }

  /** Starts a session; returns the raw token for the cookie (only its hash is stored). */
  async createSession(userId: string, ttlMs: number): Promise<{ token: string; expiresAt: Date }> {
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + ttlMs);
    await this.sql`INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES (${sessionTokenHash(token)}, ${userId}, ${expiresAt})`;
    // Housekeeping: expired sessions are useless; drop them now and then.
    if (Math.random() < 0.05) await this.sql`DELETE FROM app_sessions WHERE expires_at < now()`;
    return { token, expiresAt };
  }

  /** The signed-in user for a session token: null when unknown, expired, or the account is disabled. */
  async sessionUser(token: string): Promise<AppUser | null> {
    if (typeof token !== "string" || token.length < 20 || token.length > 200) return null;
    const [row] = await this.sql<{ id: string; display_name: string; role: AppRole }[]>`
      UPDATE app_sessions s SET last_seen_at = now()
      FROM app_users u
      WHERE s.token_hash = ${sessionTokenHash(token)} AND s.expires_at > now() AND u.id = s.user_id AND NOT u.disabled
      RETURNING u.id, u.display_name, u.role`;
    return row ? { id: row.id, displayName: row.display_name, role: row.role } : null;
  }

  async deleteSession(token: string): Promise<void> {
    await this.sql`DELETE FROM app_sessions WHERE token_hash = ${sessionTokenHash(token)}`;
  }
}

/** The two local demo accounts (one per role). Passwords come from the environment; see seedDemoUsers. */
export const DEMO_USERS: readonly AppUser[] = [
  { id: "engineer", displayName: "Demo Engineer", role: "engineer" },
  { id: "admin", displayName: "Demo Admin", role: "admin" },
];

/** Local-development defaults, documented in the README. Never used when NODE_ENV=production. */
export const DEMO_DEFAULT_PASSWORDS: Readonly<Record<string, string>> = { engineer: "engineer-dev-pass", admin: "admin-dev-pass" };

/**
 * Creates (or, with `reset`, re-creates) the demo engineer and admin. Passwords: DEMO_ENGINEER_PASSWORD and
 * DEMO_ADMIN_PASSWORD when set, else the documented local-development defaults. Refuses in production: real
 * deployments create their people deliberately, with their own passwords.
 */
export async function seedDemoUsers(
  sql: Sql,
  env: Record<string, string | undefined>,
  opts: { reset?: boolean } = {},
): Promise<{ created: string[]; skipped: string; usedDefaults: string[] }> {
  if (env.NODE_ENV === "production") return { created: [], skipped: "NODE_ENV=production: demo users are never created in production", usedDefaults: [] };
  if (env.AUTH_DEMO_USERS === "off") return { created: [], skipped: "AUTH_DEMO_USERS=off", usedDefaults: [] };
  const store = new PgAuthStore(sql);
  if (!opts.reset && (await store.countUsers()) > 0) return { created: [], skipped: "users already exist", usedDefaults: [] };
  const created: string[] = [];
  const usedDefaults: string[] = [];
  for (const u of DEMO_USERS) {
    const fromEnv = env[u.role === "admin" ? "DEMO_ADMIN_PASSWORD" : "DEMO_ENGINEER_PASSWORD"];
    if (!fromEnv) usedDefaults.push(u.id);
    await store.upsertUser({ ...u, password: fromEnv || DEMO_DEFAULT_PASSWORDS[u.id] });
    created.push(u.id);
  }
  return { created, skipped: "", usedDefaults };
}
