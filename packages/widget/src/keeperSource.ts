/** A TicketSource that reads the keeper's HTTP API and Phoenix's public REST, with the chain reads the host supplies. */
import { fpFromUsd } from "./format";
import { type KeeperMarket, type KeeperSeries, toMarket, toSeries } from "./adapt";
import { horizonTitle } from "./horizon";
import type { ChainReads, MarketData, TicketSource } from "./types";

export interface KeeperSourceOptions {
  /** Keeper base URL, no trailing slash. */
  keeperUrl: string;
  /** Phoenix REST base URL, no trailing slash. */
  phoenixUrl: string;
  chain: ChainReads | (() => Promise<ChainReads>);
  /** Where the mark comes from, in FP (1e12 = $1). Default: Phoenix REST at `phoenixUrl`. A devnet host reads the program's own mark source (the MarkMirror) here, so quotes match what the program prices from. */
  mark?: (symbol: string) => Promise<bigint>;
  /** Skip the transaction size check (a preview chain has no lookup table). */
  preview?: boolean;
  fetch?: typeof fetch;
  /** Clock in unix seconds, for labels. */
  now?: () => number;
}

export function createKeeperSource(opts: KeeperSourceOptions): TicketSource {
  const f = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const getJson = async <T>(url: string): Promise<T> => {
    const res = await f(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return (await res.json()) as T;
  };
  const chain = async () => (typeof opts.chain === "function" ? await opts.chain() : opts.chain);
  const via = <K extends keyof ChainReads>(k: K) =>
    (async (...a: unknown[]) => {
      const c = await chain();
      const fn = c[k] as unknown as ((...x: unknown[]) => unknown) | undefined;
      if (!fn) throw new Error(`chain source has no ${String(k)}`);
      return fn.apply(c, a);
    }) as NonNullable<ChainReads[K]>;

  return {
    preview: opts.preview ?? false,
    buyContext: via("buyContext"),
    positionMintExists: via("positionMintExists"),
    latestBlockhash: via("latestBlockhash"),
    simulate: via("simulate"),
    confirm: via("confirm"),
    async feePayerOf(signature) {
      const c = await chain();
      return c.feePayerOf ? c.feePayerOf(signature) : undefined;
    },
    async mark(symbol) {
      if (opts.mark) return opts.mark(symbol);
      const j = await getJson<{ markPrice: { price: number | string } }>(`${opts.phoenixUrl}/v1/market/${encodeURIComponent(symbol)}/mark-price`);
      return fpFromUsd(Number(j.markPrice.price));
    },
    async load(symbol): Promise<MarketData> {
      const [markets, all, vault] = await Promise.all([
        getJson<KeeperMarket[]>(`${opts.keeperUrl}/markets`),
        getJson<KeeperSeries[]>(`${opts.keeperUrl}/series`),
        getJson<{ paused: boolean }>(`${opts.keeperUrl}/vault`).catch(() => ({ paused: false })),
      ]);
      const km = markets.find((m) => m.symbol === symbol);
      if (!km) throw new Error(`${symbol} is not a market here.`);
      const t = now();
      const series = all
        .filter((s) => s.symbol === symbol && s.status === "open")
        .sort((a, b) => a.expiryTs - b.expiryTs)
        .map((s) => ({
          address: s.address,
          series: toSeries(s),
          label: horizonTitle(s, t),
          expiryTs: s.expiryTs,
          saleCutoffSecs: s.saleCutoffSecs,
        }));
      return { symbol, address: km.address, market: toMarket(km), series, paused: vault.paused };
    },
  };
}
