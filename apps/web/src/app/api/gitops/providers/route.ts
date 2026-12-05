import { connection } from "next/server";
import { handle } from "@/server/http";
import { listProviders } from "@/server/gitops/connections";

/** GET /api/gitops/providers — which Git providers this platform can use (local bare repo, GitHub) and how. */
export async function GET() {
  await connection();
  return handle(async () => Response.json({ providers: await listProviders() }));
}
