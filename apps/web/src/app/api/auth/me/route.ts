import { connection } from "next/server";
import { currentPrincipal } from "@/server/auth/principal";
import { handle } from "@/server/http";

/** GET /api/auth/me — the signed-in person ({ user: { id, displayName, role } }); 401 when signed out. */
export async function GET() {
  await connection();
  return handle(async () => Response.json({ user: currentPrincipal() }));
}
