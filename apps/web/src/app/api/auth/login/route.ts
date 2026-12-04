import { connection } from "next/server";
import { authStore, SESSION_TTL_MS, setSessionCookie } from "@/server/auth/session";
import { clearFailures, recordFailure, retryAfterMs } from "@/server/auth/throttle";
import { apiError, assertKnownFields, handle, readJson } from "@/server/http";

/**
 * POST /api/auth/login { username, password } — signs a person in: sets the httpOnly session cookie and returns
 * { user: { id, displayName, role } }. A wrong username or password gets the same 401 (no account enumeration);
 * repeated failures for one username are refused with 429 for a while.
 */
export async function POST(req: Request) {
  await connection();
  return handle(
    async () => {
      const body = await readJson(req);
      if (body instanceof Response) return body;
      assertKnownFields(body, ["username", "password"]);
      const username = typeof body?.username === "string" ? body.username.trim().toLowerCase() : "";
      const password = typeof body?.password === "string" ? body.password : "";
      if (!username || !password || username.length > 100 || password.length > 200) {
        return apiError(422, "FIELD_REQUIRED", "username and password are required", 'Send {"username": "...", "password": "..."}');
      }
      // Keyed by username only: a client-supplied header (x-forwarded-for) could be rotated to dodge the limit.
      const key = `login|${username}`;
      const wait = retryAfterMs(key);
      if (wait > 0) {
        return apiError(429, "TOO_MANY_ATTEMPTS", "Too many failed sign-in attempts", `Try again in ${Math.ceil(wait / 60_000)} minute(s)`, { retryAfterS: Math.ceil(wait / 1000) });
      }
      const store = await authStore();
      const user = await store.verifyLogin(username, password);
      if (!user) {
        recordFailure(key);
        return apiError(401, "INVALID_CREDENTIALS", "Wrong username or password", "Check both and try again");
      }
      clearFailures(key);
      const { token, expiresAt } = await store.createSession(user.id, SESSION_TTL_MS);
      await setSessionCookie(token, expiresAt);
      return Response.json({ user, expiresAt: expiresAt.toISOString() });
    },
    { public: true },
  );
}
