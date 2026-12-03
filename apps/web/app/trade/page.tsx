import type { Metadata } from "next";
import { TradeView } from "@/components/trade/TradeView";

export const metadata: Metadata = { title: "Trade" };

type Search = Promise<Record<string, string | string[] | undefined>>;

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function TradePage({ searchParams }: { searchParams: Search }) {
  const sp = await searchParams;
  const market = (one(sp.market) ?? "BTC").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16) || "BTC";
  const side = one(sp.side) === "short" ? "short" : "long";
  return <TradeView initialMarket={market} initialSide={side} />;
}
