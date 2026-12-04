import { connection } from "next/server";
import { getCtx } from "@/server/context";
import { handle } from "@/server/http";
import { readFixtureIndex } from "@/server/scenarios";

export async function GET() {
  await connection();
  return handle(async () => {
    const ctx = await getCtx();
    const index = readFixtureIndex();
    const runs = await ctx.scenarios.listRuns(50);
    return Response.json({
      fixturesAvailable: index.available,
      fixtureSeed: index.seed,
      scenarios: index.scenarios,
      runs: runs.map(({ context: _context, ...r }) => r),
      ...(index.available ? {} : { hint: "Generate fixtures with: pnpm fixtures" }),
    });
  });
}
