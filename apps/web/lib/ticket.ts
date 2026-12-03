/** What the ticket prints, derived from one SDK quote. Shared with the tests so both read the same rule. */
import { type BuyQuote, maxLeverage } from "@unwicked/sdk";
import { toCents } from "./format";

export const LEVERAGES = [2, 3, 5, 10, 20] as const;

export interface TicketFigures {
  /** Margin as typed, whole cents. */
  marginCents: bigint;
  /** What the buy takes, rounded up to the cent: the most the position can lose. */
  maxLossCents: bigint;
  /** Protection fee = max loss - margin (so the three printed figures always add up). */
  feeCents: bigint;
  /** Fee as a percentage of margin. */
  feePct: number;
}

export function ticketFigures(q: Pick<BuyQuote, "maxLossUsdc">, marginUsdc: bigint): TicketFigures {
  const marginCents = toCents(marginUsdc, "round");
  const maxLossCents = toCents(q.maxLossUsdc, "ceil");
  const feeCents = maxLossCents - marginCents;
  return { marginCents, maxLossCents, feeCents, feePct: marginCents > 0n ? (Number(feeCents) / Number(marginCents)) * 100 : 0 };
}

/** Leverage chips offered on a series: the market's cap on daily series, at most 10x on weekly and event series. */
export function offeredLeverages(seriesKind: number, marketMaxLev: number): { lev: number; offered: boolean }[] {
  const cap = maxLeverage(seriesKind, marketMaxLev);
  return LEVERAGES.map((lev) => ({ lev, offered: lev <= cap }));
}

/** The leverage actually used: the chosen one if offered, else the highest offered. */
export function effectiveLeverage(chosen: number, seriesKind: number, marketMaxLev: number): number {
  const cap = maxLeverage(seriesKind, marketMaxLev);
  if (chosen <= cap) return chosen;
  return Math.max(...LEVERAGES.filter((l) => l <= cap));
}
