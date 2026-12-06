"use client";
import { useMemo } from "react";
import { IframeTicket, createKeeperSource } from "@unwicked/widget";
import { fpFromUsd } from "@/lib/adapt";
import { chain } from "@/lib/chain";
import { CHAIN_ID, FIXTURE, KEEPER_API, PHOENIX_API } from "@/lib/config";
import { fetchMark } from "@/lib/marks";
import { SITE } from "@/lib/site";

/**
 * The framed ticket. It speaks this build's words ("test USDC" on devnet) and prices from the same mark as the trade ticket:
 * on devnet the MarkMirror the program reads (lib/marks.ts), on mainnet Phoenix's REST.
 */
const DEVNET = process.env.NEXT_PUBLIC_NETWORK !== "mainnet";

export function WidgetFrame({ market, side, leverage, origins }: { market: string; side: "long" | "short"; leverage: number; origins: string | null }) {
  const source = useMemo(
    () =>
      createKeeperSource({
        keeperUrl: KEEPER_API,
        phoenixUrl: PHOENIX_API,
        chain,
        preview: FIXTURE,
        ...(DEVNET ? { mark: async (symbol: string) => fpFromUsd((await fetchMark(symbol)).price) } : {}),
      }),
    [],
  );
  return <IframeTicket source={source} market={market} side={side} defaultLeverage={leverage} origins={origins} currencyLabel={SITE.usdc} chain={CHAIN_ID} />;
}
