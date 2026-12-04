// /api/gitops/* — see server/gitops/router.ts for the route table and docs/gitops.md for the API.
import { connection } from "next/server";
import { dispatch } from "@/server/gitops/router";

type Ctx = { params: Promise<{ path: string[] }> };
const run = async (req: Request, ctx: Ctx) => {
  await connection();
  return dispatch(req, (await ctx.params).path);
};
export const GET = run;
export const POST = run;
export const PATCH = run;
export const DELETE = run;
