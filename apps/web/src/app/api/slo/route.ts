import { connection } from "next/server";
import { getCtx } from "@/server/context";
import { apiError, handle, readJson } from "@/server/http";
import { sloView, updateSlo } from "@/server/slo";

export async function GET() {
  await connection();
  return handle(async () => {
    const ctx = await getCtx();
    const { version, config } = await ctx.config.current();
    return Response.json(sloView(version, config));
  });
}

export async function PUT(req: Request) {
  return handle(async () => {
    const body = await readJson(req);
    if (body instanceof Response) return body;
    if (body === null) {
      return apiError(400, "EMPTY_BODY", "No changes were sent", "Send at least one of: objective, windowDays, exclusions, historyAssumption, burnLadder");
    }
    const result = await updateSlo(await getCtx(), body);
    if (!result.ok) {
      return apiError(
        422,
        "VALIDATION_FAILED",
        "The SLO configuration was not changed",
        result.problems.map((p) => `${p.field}: ${p.problem}`).join("; "),
        { problems: result.problems },
      );
    }
    return Response.json(result.view);
  });
}
