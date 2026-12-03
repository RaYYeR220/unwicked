/** Quote -> printed figures -> event payload. Pure, so the same rule runs in the component and in the tests. */
import { type BuyQuote, PARAMS_STALE_SECS, Side, UnwickedError, maxCostWithSlippage, quoteBuy } from "@unwicked/sdk";
import { decimalCents, decimalFp, toCents } from "./format";
import { type TicketFigures, effectiveLeverage, ticketFigures } from "./ticket";
import type { MarketData, SeriesChoice } from "./types";

/** The most the wallet is asked to sign above the quote. */
export const BUY_SLIPPAGE_BPS = 50;

export type SideName = "long" | "short";

export interface QuoteInputs {
  data: MarketData;
  series: SeriesChoice;
  /** FP */
  mark: bigint;
  /** unix seconds */
  now: number;
  side: SideName;
  leverage: number;
  marginUsdc: bigint;
}

export const sideEnum = (s: SideName) => (s === "long" ? Side.Long : Side.Short);

export const buyConfig = (paused: boolean) => ({ paused, paramsStaleSecs: BigInt(PARAMS_STALE_SECS) });

/** The leverage the quote runs at: the chosen one if this series offers it, else the highest it offers. */
export const leverageFor = (chosen: number, i: Pick<QuoteInputs, "data" | "series">) =>
  effectiveLeverage(chosen, i.series.series.kind, i.data.market.maxLev);

/** Quote one buy. Never throws: a refusal comes back as `err`. */
export function computeQuote(i: QuoteInputs): { q?: BuyQuote; err?: unknown } {
  if (i.marginUsdc <= 0n) return { err: new UnwickedError("BelowMinNotional") };
  try {
    return {
      q: quoteBuy({
        config: buyConfig(i.data.paused),
        market: i.data.market,
        series: i.series.series,
        mark: i.mark,
        now: i.now,
        side: sideEnum(i.side),
        leverage: leverageFor(i.leverage, i),
        marginUsdc: i.marginUsdc,
        strict: false,
      }),
    };
  } catch (e) {
    return { err: e };
  }
}

/** `unwicked:quote` payload. Prices and dollars are decimal strings, never floats. */
export interface QuoteEvent {
  market: string;
  side: SideName;
  leverage: number;
  /** Series account address. */
  series: string;
  /** Floor (long) or ceiling (short) price in USD. */
  floor: string;
  /** Margin plus fee, USD, rounded up to the cent: the most the position can lose. */
  maxLoss: string;
  /** Protection fee, USD (max loss minus margin). */
  fee: string;
  /** Most the wallet signs for, USD: the quote plus 0.5%. */
  ceiling: string;
  /** Unix seconds the series settles. */
  settlesAt: number;
}

export function quoteEvent(i: Pick<QuoteInputs, "side" | "leverage" | "marginUsdc" | "series"> & { symbol: string; q: BuyQuote }): QuoteEvent {
  const fig: TicketFigures = ticketFigures(i.q, i.marginUsdc);
  return {
    market: i.symbol,
    side: i.side,
    leverage: i.leverage,
    series: i.series.address,
    floor: decimalFp(i.q.floorPrice),
    maxLoss: decimalCents(fig.maxLossCents),
    fee: decimalCents(fig.feeCents),
    ceiling: decimalCents(ceilingCents(i.q)),
    settlesAt: i.series.expiryTs,
  };
}

export const ceilingOf = (q: Pick<BuyQuote, "costUsdc">) => maxCostWithSlippage(q.costUsdc, BUY_SLIPPAGE_BPS);
const ceilingCents = (q: Pick<BuyQuote, "costUsdc">) => toCents(ceilingOf(q), "ceil");
