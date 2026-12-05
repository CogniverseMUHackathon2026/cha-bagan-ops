import { connection } from "next/server";
import { getIncidentCtx } from "@/server/incidents/context";
import { respond } from "@/server/incidents/errors";
import { listControllers } from "@/server/gitops/controllers";

/** GET /api/gitops/controllers — each controller's last reported status, with a stale flag (no report for 3 intervals). */
export async function GET() {
  await connection();
  return respond(async () => listControllers(await getIncidentCtx()));
}
