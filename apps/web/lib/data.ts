"use client";
/** Client data hooks: keeper API, Phoenix marks, chain reads, and a ticking clock. */
import { useEffect, useState } from "react";
import useSWR from "swr";
import type { Address } from "@solana/kit";
import { chain } from "./chain";
import {
  type ActivityType,
  type KActivity,
  type KConfig,
  type KFaucetInfo,
  type KHealth,
  type KMarket,
  type KOracle,
  type KPosition,
  type KSeries,
  type KVault,
  keeperGet,
} from "./keeper";
import { fetchCloses } from "./phoenix";
import { fetchMark, type Mark } from "./marks";

const opts = (ms: number) => ({ refreshInterval: ms, keepPreviousData: true, revalidateOnFocus: true, dedupingInterval: 1_500 });

export const useMarkets = () => useSWR<KMarket[]>(["k", "/markets"], () => keeperGet<KMarket[]>("/markets"), opts(30_000));
export const useSeriesList = () => useSWR<KSeries[]>(["k", "/series"], () => keeperGet<KSeries[]>("/series"), opts(15_000));
export const useVault = () => useSWR<KVault>(["k", "/vault"], () => keeperGet<KVault>("/vault"), opts(15_000));
export const useHealth = () => useSWR<KHealth>(["k", "/health"], () => keeperGet<KHealth>("/health"), opts(20_000));
/** The keeper's config rarely changes: read it once, refresh every five minutes, not on every focus. */
export const useConfig = () => useSWR<KConfig>(["k", "/config"], () => keeperGet<KConfig>("/config"), { ...opts(300_000), revalidateOnFocus: false });
/** The program's mark window in slots (`Config.mark_fresh_slots`), devnet builds only. */
export const useMarkWindow = () =>
  useSWR<number>(process.env.NEXT_PUBLIC_NETWORK === "mainnet" ? null : ["chain", "mark-window"], async () => Number(await (await chain()).markFreshSlots()), { ...opts(300_000), revalidateOnFocus: false });
export const useFaucetInfo = () => useSWR<KFaucetInfo>(["k", "/faucet"], () => keeperGet<KFaucetInfo>("/faucet"), opts(60_000));
export const useOracle = () => useSWR<KOracle[]>(["k", "/oracle"], () => keeperGet<KOracle[]>("/oracle"), opts(60_000));
export const useActivity = (type: ActivityType, limit = 100, enabled = true) =>
  useSWR<KActivity[]>(enabled ? ["k", `/activity?type=${type}&limit=${limit}`] : null, () => keeperGet<KActivity[]>(`/activity?type=${type}&limit=${limit}`), opts(20_000));
export const usePositions = (owner: string | undefined) =>
  useSWR<KPosition[]>(owner ? ["k", `/positions/${owner}`] : null, () => keeperGet<KPosition[]>(`/positions/${owner}`), opts(15_000));

/** Live marks for a set of symbols. */
export function useMarks(symbols: string[], ms = 10_000) {
  const key = symbols.join(",");
  return useSWR<Record<string, Mark>>(
    symbols.length ? ["marks", key] : null,
    async () => {
      const rows = await Promise.allSettled(symbols.map((s) => fetchMark(s)));
      const out: Record<string, Mark> = {};
      rows.forEach((r, i) => {
        if (r.status === "fulfilled") out[symbols[i]!] = r.value;
      });
      return out;
    },
    opts(ms),
  );
}

/** The selected market's mark, polled faster. */
export const useMark = (symbol: string | undefined, ms = 3_000) =>
  useSWR<Mark>(symbol ? ["mark", symbol] : null, () => fetchMark(symbol!), opts(ms));

export const useCloses = (symbol: string | undefined) =>
  useSWR(symbol ? ["closes", symbol] : null, () => fetchCloses(symbol!, 48), opts(300_000));

/** Several markets' 48 h closes at once (position cards). */
export function useClosesMany(symbols: string[]) {
  const key = [...new Set(symbols)].sort().join(",");
  return useSWR<Record<string, number[]>>(
    key ? ["closes-many", key] : null,
    async () => {
      const list = key.split(",");
      const rows = await Promise.allSettled(list.map((s) => fetchCloses(s, 48)));
      const out: Record<string, number[]> = {};
      rows.forEach((r, i) => {
        if (r.status === "fulfilled") out[list[i]!] = r.value.map((x) => x.close);
      });
      return out;
    },
    opts(300_000),
  );
}

/** Chain reads through the configured source (RPC, or the preview world). */
export function useChain<T>(key: unknown[] | null, fn: (c: Awaited<ReturnType<typeof chain>>) => Promise<T>, ms = 20_000) {
  return useSWR<T>(key ? ["chain", ...key] : null, async () => fn(await chain()), opts(ms));
}

/** Unix seconds, ticking; null until mounted (keeps server and first client render identical). */
export function useNow(ms = 1_000): number | null {
  const [t, setT] = useState<number | null>(null);
  useEffect(() => {
    setT(Math.floor(Date.now() / 1000));
    const id = setInterval(() => setT(Math.floor(Date.now() / 1000)), ms);
    return () => clearInterval(id);
  }, [ms]);
  return t;
}

export type { Address };
