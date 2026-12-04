import { connection } from "next/server";
import { getCtx } from "@/server/context";
import { handle } from "@/server/http";

export async function GET() {
  await connection();
  return handle(async () => {
    const ctx = await getCtx();
    const { version, config } = await ctx.config.current();
    return Response.json({
      configVersion: version,
      edgePath: "gateway-edge → payments-api → {ledger-service, kyc-service, fx-rates-service}",
      services: config.services.map((s) => ({ ...s, dependsOn: config.dependencies[s.id] ?? [] })),
    });
  });
}
