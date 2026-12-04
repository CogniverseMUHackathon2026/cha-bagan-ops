import { connection } from "next/server";
import { authStore, clearSessionCookie, sessionToken } from "@/server/auth/session";
import { handle } from "@/server/http";

/** POST /api/auth/logout — ends the session on the server and clears the cookie (safe to call when signed out). */
export async function POST() {
  await connection();
  return handle(
    async () => {
      const token = await sessionToken();
      if (token) await (await authStore()).deleteSession(token);
      await clearSessionCookie();
      return Response.json({ ok: true });
    },
    { public: true },
  );
}
