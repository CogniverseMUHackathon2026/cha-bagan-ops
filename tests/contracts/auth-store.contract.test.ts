// Contract for PgAuthStore (console sign-in): a correct password signs in, a wrong one or a disabled account does
// not; a session token resolves to its person until it expires or is deleted; only the token's SHA-256 is stored;
// demo users are never created in production. Skips when Postgres is not reachable.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgAuthStore, seedDemoUsers, sessionTokenHash } from "@ops/adapters/src/db/authStore";
import { PG_SKIP_REASON, openTestDb, pgAvailable, type TestDb } from "./pg";

const PG = await pgAvailable();

if (!PG) {
  describe("PgAuthStore", () => {
    it.skip(`skipped: ${PG_SKIP_REASON}`, () => {});
  });
} else {
  let db: TestDb;
  const tag = Math.random().toString(36).slice(2, 8);
  const eng = { id: `eng-${tag}`, displayName: "Contract Engineer", role: "engineer" as const, password: "contract-pass-1" };

  beforeAll(async () => {
    db = await openTestDb();
  });
  afterAll(async () => {
    if (db) await db.sql`DELETE FROM app_users WHERE id = ${eng.id}`;
    await db?.close();
  });

  describe("PgAuthStore", () => {
    it("signs in with the right password only", async () => {
      const store = new PgAuthStore(db.sql);
      await store.upsertUser(eng);
      expect(await store.verifyLogin(eng.id, eng.password)).toEqual({ id: eng.id, displayName: eng.displayName, role: "engineer" });
      expect(await store.verifyLogin(eng.id, "wrong-password")).toBeNull();
      expect(await store.verifyLogin(`nobody-${tag}`, eng.password)).toBeNull();
      const [row] = await db.sql`SELECT password_hash FROM app_users WHERE id = ${eng.id}`;
      expect(String(row.password_hash)).not.toContain(eng.password);
    });

    it("a session resolves to its person; only the token's hash is stored; sign-out and expiry end it", async () => {
      const store = new PgAuthStore(db.sql);
      const { token } = await store.createSession(eng.id, 60_000);
      expect(await store.sessionUser(token)).toMatchObject({ id: eng.id, role: "engineer" });
      const stored = await db.sql`SELECT token_hash FROM app_sessions WHERE user_id = ${eng.id}`;
      expect(stored.map((r) => r.token_hash)).toContain(sessionTokenHash(token));
      expect(stored.map((r) => r.token_hash)).not.toContain(token);
      await store.deleteSession(token);
      expect(await store.sessionUser(token)).toBeNull();

      const old = await store.createSession(eng.id, 60_000);
      await db.sql`UPDATE app_sessions SET expires_at = now() - interval '1 second' WHERE token_hash = ${sessionTokenHash(old.token)}`;
      expect(await store.sessionUser(old.token)).toBeNull();
    });

    it("a disabled account can neither sign in nor use an existing session", async () => {
      const store = new PgAuthStore(db.sql);
      const { token } = await store.createSession(eng.id, 60_000);
      await db.sql`UPDATE app_users SET disabled = true WHERE id = ${eng.id}`;
      expect(await store.sessionUser(token)).toBeNull();
      expect(await store.verifyLogin(eng.id, eng.password)).toBeNull();
      await db.sql`UPDATE app_users SET disabled = false WHERE id = ${eng.id}`;
    });

    it("demo users are never created in production", async () => {
      const r = await seedDemoUsers(db.sql, { NODE_ENV: "production" }, { reset: true });
      expect(r.created).toEqual([]);
      expect(r.skipped).toMatch(/production/);
    });
  });
}
