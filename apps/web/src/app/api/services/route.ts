import { connection } from "next/server";
import { getCtx } from "@/server/context";
import { handle } from "@/server/http";
import { edgePathLabel } from "@ops/core";

export async function GET() {
  await connection();
  return handle(async () => {
    const ctx = await getCtx();
    const { version, config } = await ctx.config.current();
    return Response.json({
      configVersion: version,
      edgePath: edgePathLabel(config),
      services: config.services.map((s) => ({ ...s, dependsOn: config.dependencies[s.id] ?? [] })),
    });
  });
}
