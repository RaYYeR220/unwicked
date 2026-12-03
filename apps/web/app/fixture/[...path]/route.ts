/** Preview keeper API (fixture mode only): the same routes and shapes as the real keeper. */
import { FIXTURE } from "@/lib/config";
import { handleKeeper, jsonSafe } from "@/lib/fixture/keeperApi";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ path: string[] }> };

async function answer(method: string, request: Request, ctx: Ctx): Promise<Response> {
  if (!FIXTURE) return new Response("Not found", { status: 404 });
  const { path } = await ctx.params;
  const body = method === "POST" ? await request.json().catch(() => null) : null;
  const r = await handleKeeper(method, path, body, Math.floor(Date.now() / 1000), new URL(request.url).searchParams);
  return new Response(JSON.stringify(r.body, jsonSafe), {
    status: r.status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export const GET = (request: Request, ctx: Ctx) => answer("GET", request, ctx);
export const POST = (request: Request, ctx: Ctx) => answer("POST", request, ctx);
