/** A TicketSource over the app's own preview world: the keeper routes and the chain reads, no network. */
import { createKeeperSource } from "../src/keeperSource";
import { fixtureChain } from "../../../apps/web/lib/chain/fixture";
import { handleKeeper, jsonSafe } from "../../../apps/web/lib/fixture/keeperApi";
import { PREVIEW_OWNER, markAt } from "../../../apps/web/lib/fixture/world";

export const OWNER: string = PREVIEW_OWNER;

export const fixtureFetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input), "http://fixture.test");
  const now = Math.floor(Date.now() / 1000);
  const ph = /^\/phoenix\/v1\/market\/([A-Z0-9]+)\/mark-price$/.exec(url.pathname);
  if (ph) return Response.json({ markPrice: { price: markAt(ph[1]!, now), slot: 1 } });
  const r = await handleKeeper("GET", url.pathname.replace(/^\/keeper\//, "").split("/").filter(Boolean), null, now, url.searchParams);
  return new Response(JSON.stringify(r.body, jsonSafe), { status: r.status, headers: { "content-type": "application/json" } });
}) as typeof fetch;

export const fixtureSource = () =>
  createKeeperSource({ keeperUrl: "/keeper", phoenixUrl: "/phoenix", chain: fixtureChain, preview: true, fetch: fixtureFetch });
