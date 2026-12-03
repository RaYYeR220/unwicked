"use client";
import { useMemo } from "react";
import { IframeTicket, createKeeperSource } from "@unwicked/widget";
import { chain } from "@/lib/chain";
import { FIXTURE, KEEPER_API, PHOENIX_API } from "@/lib/config";

export function WidgetFrame({ market, side, leverage, origins }: { market: string; side: "long" | "short"; leverage: number; origins: string | null }) {
  const source = useMemo(() => createKeeperSource({ keeperUrl: KEEPER_API, phoenixUrl: PHOENIX_API, chain, preview: FIXTURE }), []);
  return <IframeTicket source={source} market={market} side={side} defaultLeverage={leverage} origins={origins} />;
}
