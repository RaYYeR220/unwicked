/**
 * Position-mint metadata. The program bakes `<web origin>/api/meta/<mint>` into every position mint's
 * Token-2022 metadata, but the JSON is built by the keeper (it knows the live series). This route makes the
 * web origin serve it: a cached proxy to `${KEEPER_API}/api/meta/<mint>`, 404 passed through.
 */
import { FIXTURE, KEEPER_API } from "@/lib/config";

const BASE58_MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CACHE = "public, max-age=60, s-maxage=60, stale-while-revalidate=300";

type Ctx = { params: Promise<{ mint: string }> };

const json = (body: unknown, status: number, cache = "no-store") =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": cache } });

export async function GET(_request: Request, ctx: Ctx): Promise<Response> {
  const { mint } = await ctx.params;
  if (!BASE58_MINT.test(mint)) return json({ error: "bad_mint" }, 400);
  // the server-side variable wins; the public one is what a live build is configured with
  const base = (process.env.KEEPER_API || KEEPER_API).replace(/\/+$/, "");
  if (FIXTURE || !/^https?:\/\//.test(base)) return json({ error: "not_configured" }, 404);
  let res: Response;
  try {
    res = await fetch(`${base}/api/meta/${mint}`, { headers: { accept: "application/json" }, next: { revalidate: 60 } });
  } catch {
    return json({ error: "keeper_unreachable" }, 502);
  }
  if (res.status === 404) return json({ error: "unknown_mint" }, 404, "public, max-age=15, s-maxage=15");
  if (!res.ok) return json({ error: "keeper_error", status: res.status }, 502);
  const body = await res.text();
  return new Response(body, { status: 200, headers: { "content-type": "application/json", "cache-control": CACHE } });
}
