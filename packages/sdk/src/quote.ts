/**
 * Quote engine: turns "margin M at leverage L" into the exact strike, qty and
 * price the program will charge, using the BigInt mirrors of the on-chain math.
 *
 * Modelled: paused, series open, sale cutoff, params freshness, strike grid,
 * leverage band, minimum notional (and the $25 new-slot rule).
 * Not modelled (they depend on live vault/oracle state, so the program decides):
 * the vault stress cap, the market open-notional cap, mark freshness (the
 * caller supplies the mark), NAV freshness, strike-slot races with other
 * buyers, and vault liquidity on close. Quote, then send; a refusal moves nothing.
 */
import type { Config, Market, Series } from "./accounts.js";
import { Side, strikeEval } from "./math/bs.js";
import { UnwickedError } from "./math/errors.js";
import { absBig, u64 } from "./math/fixed.js";
import {
  BPS,
  KIND_EVENT,
  MAX_STRIKE_SLOTS,
  MIN_NEW_SLOT_NOTIONAL_USDC,
  MIN_NOTIONAL_USDC,
  STRIKE_IDX_MAX,
  askUsdc,
  bidUsdc,
  checkLeverage,
  fundingAddonUsdc,
  maxLeverage,
  modelAndIntrinsic,
  mulDiv,
  notionalUsdc,
  strikeAt,
} from "./math/quote.js";

export { maxLeverage };

const STATUS_OPEN = 0;
const QTY_PER_UNIT = 100_000_000n;

type Secs = number | bigint;

export interface BuyQuoteParams {
  /** Needs `paused` and `paramsStaleSecs`. */
  config: Pick<Config, "paused" | "paramsStaleSecs">;
  market: Market;
  series: Series;
  /** Phoenix mark in FP (1e12 = $1). */
  mark: bigint;
  /** Unix seconds. */
  now: Secs;
  side: Side;
  /** Target leverage, valid range 2 <= L <= maxLeverage(series.kind, market.maxLev). */
  leverage: number;
  /** USDC (6 dp) at risk between the mark and the floor/ceiling. */
  marginUsdc: bigint;
  /** Default true: throw BelowMinNotional when the margin is under `minMarginUsdc`. false returns the quote with `belowMinimum: true`. */
  strict?: boolean;
}

export interface BuyQuote {
  strikeIdx: number;
  /** Strike (floor for long, ceiling for short) in FP. */
  floorPrice: bigint;
  /** Position size in 1e-8 underlying units. */
  qty: bigint;
  /** All-in price, exactly what `buy` will take (use as the slippage base). */
  costUsdc: bigint;
  /** Everything above fair value: spread + minimum fee + funding add-on. */
  feeUsdc: bigint;
  modelUsdc: bigint;
  fundingUsdc: bigint;
  intrinsicUsdc: bigint;
  /** qty at the mark, floored: what the minimum-size rules look at. */
  notionalUsdc: bigint;
  /** notional / cost. */
  effLeverage: number;
  /** The most the buyer can lose: the cost, if the settle price ends on the wrong side of the strike. */
  maxLossUsdc: bigint;
  /** Smallest margin that clears the minimum-size rule for this strike. */
  minMarginUsdc: bigint;
  /** True when `marginUsdc < minMarginUsdc`; the program would refuse with BelowMinNotional. */
  belowMinimum: boolean;
  /** True when this buy opens a new strike slot (needs $25 notional instead of $1). */
  opensNewSlot: boolean;
}

const toBig = (x: Secs) => BigInt(x);

function eventAhead(series: Series, now: bigint): boolean {
  return series.kind === KIND_EVENT && now < series.eventTs;
}

function valueOf(
  market: Market,
  series: Series,
  mark: bigint,
  now: bigint,
  strike: bigint,
  side: Side,
  qty: bigint,
) {
  const secs = series.expiryTs > now ? series.expiryTs - now : 0n;
  const e = strikeEval(market.vol, mark, strike, secs, series.eventVarPpm, eventAhead(series, now));
  const { model, intrinsic } = modelAndIntrinsic(side, mark, strike, e.w, qty);
  const delta = side === Side.Long ? e.pair.callDelta : e.pair.putDelta;
  return { model, intrinsic, deltaAbs: absBig(delta), secs };
}

function idxBounds(spacingBps: number): [number, number] {
  // factor = 10_000 + idx * spacing must stay positive
  const lo = Math.max(-STRIKE_IDX_MAX, Math.floor(-10_000 / spacingBps) + 1);
  return [lo, STRIKE_IDX_MAX];
}

/** Highest idx whose strike <= S(1 - 1/L) (long), or lowest >= S(1 + 1/L) (short). */
function targetIdx(series: Series, mark: bigint, side: Side, leverage: number): number {
  const lden = 1000n;
  const lnum = BigInt(Math.round(leverage * 1000));
  const [lo0, hi0] = idxBounds(series.spacingBps);
  const ok = (idx: number) => {
    const k = strikeAt(series.refPrice, idx, series.spacingBps);
    return side === Side.Long ? k * lnum <= mark * (lnum - lden) : k * lnum >= mark * (lnum + lden);
  };
  if (side === Side.Long) {
    if (!ok(lo0)) throw new UnwickedError("LeverageOutOfBounds", "no strike low enough on the grid");
    let lo = lo0;
    let hi = hi0;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (ok(mid)) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
  if (!ok(hi0)) throw new UnwickedError("LeverageOutOfBounds", "no strike high enough on the grid");
  let lo = lo0;
  let hi = hi0;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (ok(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * The program also requires 2K >= S (long) / 2K <= 3S (short). If the target
 * strike fell outside that band (e.g. S/2 is not on the grid at 2x), clamp to
 * the band edge: the nearest grid strike inside the band.
 */
function snapIntoBand(series: Series, mark: bigint, side: Side, idx: number): number {
  const k = (i: number) => strikeAt(series.refPrice, i, series.spacingBps);
  const [lo0, hi0] = idxBounds(series.spacingBps);
  if (side === Side.Long) {
    if (2n * k(idx) >= mark) return idx;
    let lo = idx;
    let hi = hi0; // smallest idx with 2K >= S
    if (2n * k(hi) < mark) throw new UnwickedError("LeverageOutOfBounds", "no strike inside the band");
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (2n * k(mid) >= mark) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }
  if (2n * k(idx) <= 3n * mark) return idx;
  let lo = lo0; // largest idx with 2K <= 3S
  let hi = idx;
  if (2n * k(lo) > 3n * mark) throw new UnwickedError("LeverageOutOfBounds", "no strike inside the band");
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (2n * k(mid) <= 3n * mark) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Quote a protected position. Picks the strike, sizes qty = margin / |S - K|
 * (floored to 8 dp) and prices it exactly as `buy` does.
 *
 * Strike choice: highest grid strike <= S(1 - 1/L) for a long, lowest >=
 * S(1 + 1/L) for a short. When the series already uses all 16 strike slots
 * and that strike has none, the quote moves to an already-used slot within
 * one grid step (nearest first, the more protective one on a tie), else
 * throws StrikeSlotsFull.
 */
export function quoteBuy(p: BuyQuoteParams): BuyQuote {
  const { market, series, mark, side, marginUsdc } = p;
  const now = toBig(p.now);
  if (p.config.paused) throw new UnwickedError("Paused");
  if (series.status !== STATUS_OPEN) throw new UnwickedError("SeriesNotOpen");
  if (now >= series.expiryTs - series.saleCutoffSecs) throw new UnwickedError("InsideSaleCutoff");
  if (now - market.paramsTs > p.config.paramsStaleSecs) throw new UnwickedError("ParamsStale");
  const cap = maxLeverage(series.kind, market.maxLev);
  if (!(p.leverage >= 2) || p.leverage > cap) {
    throw new UnwickedError("LeverageOutOfBounds", `valid leverage is 2 <= L <= ${cap}, got ${p.leverage}`);
  }
  if (marginUsdc < 0n) throw new UnwickedError("BelowMinNotional");

  let idx = targetIdx(series, mark, side, p.leverage);
  idx = snapIntoBand(series, mark, side, idx);
  const used = series.slots.filter((s) => s.used);
  const hasSlot = (i: number) => used.some((s) => s.idx === i);
  const boundsOk = (i: number) => {
    try {
      checkLeverage(side, mark, strikeAt(series.refPrice, i, series.spacingBps), cap);
      return true;
    } catch {
      return false;
    }
  };
  if (used.length >= MAX_STRIKE_SLOTS && !hasSlot(idx)) {
    const cands = used
      .map((s) => s.idx)
      .filter((i) => Math.abs(i - idx) <= 1 && boundsOk(i))
      .sort((a, b) => Math.abs(a - idx) - Math.abs(b - idx) || (side === Side.Long ? a - b : b - a));
    if (cands.length === 0) throw new UnwickedError("StrikeSlotsFull");
    idx = cands[0]!;
  }
  const strike = strikeAt(series.refPrice, idx, series.spacingBps);
  checkLeverage(side, mark, strike, cap);
  const gap = side === Side.Long ? mark - strike : strike - mark;
  if (gap <= 0n) throw new UnwickedError("LeverageOutOfBounds");

  const opensNewSlot = !hasSlot(idx);
  const minNotional = opensNewSlot ? MIN_NEW_SLOT_NOTIONAL_USDC : MIN_NOTIONAL_USDC;
  const qtyFor = (m: bigint) => u64(mulDiv(m, 100_000_000_000_000n, gap, "floor"));
  const notionalFor = (m: bigint) => notionalUsdc(qtyFor(m), mark, "floor");

  // smallest margin whose floored qty clears the minimum notional
  let lo = 0n;
  let hi = minNotional + 16n; // notional >= margin (S/gap > 1), up to rounding
  while (notionalFor(hi) < minNotional) hi *= 2n;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (notionalFor(mid) >= minNotional) hi = mid;
    else lo = mid + 1n;
  }
  const minMarginUsdc = lo;
  if (p.strict !== false && marginUsdc < minMarginUsdc) {
    throw new UnwickedError("BelowMinNotional", `margin ${marginUsdc} < minimum ${minMarginUsdc}`);
  }

  const qty = qtyFor(marginUsdc);
  const v = valueOf(market, series, mark, now, strike, side, qty);
  const notional = notionalUsdc(qty, mark, "floor");
  const feeNotional = notionalUsdc(qty, mark, "ceil");
  const funding = fundingAddonUsdc(feeNotional, v.deltaAbs, market.fundingPpmPerHour, v.secs);
  const cost = askUsdc(v.model, v.intrinsic, feeNotional, market.spreadBps, market.minFeeBps, funding);
  return {
    strikeIdx: idx,
    floorPrice: strike,
    qty,
    costUsdc: cost,
    feeUsdc: cost - v.model,
    modelUsdc: v.model,
    fundingUsdc: funding,
    intrinsicUsdc: v.intrinsic,
    notionalUsdc: notional,
    effLeverage: cost === 0n ? 0 : Number((notional * 10_000n) / cost) / 10_000,
    maxLossUsdc: cost,
    minMarginUsdc,
    belowMinimum: marginUsdc < minMarginUsdc,
    opensNewSlot,
  };
}

export interface CloseQuoteParams {
  /** Needs `paramsStaleSecs` (stale params double the close spread). */
  config: Pick<Config, "paramsStaleSecs">;
  market: Market;
  series: Series;
  mark: bigint;
  now: Secs;
  strikeIdx: number;
  side: Side;
  /** qty (1e-8 units) to sell back. */
  qty: bigint;
}

export interface CloseQuote {
  strike: bigint;
  /** What `close` pays out, exactly. */
  proceedsUsdc: bigint;
  modelUsdc: bigint;
  intrinsicUsdc: bigint;
  /** Spread actually applied (doubled while risk params are stale). */
  spreadBps: number;
  notionalUsdc: bigint;
  /** qty * |delta| in underlying units (FP), for hedging displays. */
  deltaQty: bigint;
}

/** Quote selling `qty` of an open position back to the vault (exactly as `close`). */
export function quoteClose(p: CloseQuoteParams): CloseQuote {
  const { market, series, mark, side, qty } = p;
  const now = toBig(p.now);
  if (series.status !== STATUS_OPEN || now >= series.expiryTs) throw new UnwickedError("SeriesNotOpen");
  if (qty <= 0n) throw new UnwickedError("BelowMinNotional");
  const slot = series.slots.find((s) => s.used && s.idx === p.strikeIdx);
  if (!slot) throw new UnwickedError("MathOverflow", "no strike slot at this index");
  const held = side === Side.Long ? slot.longQty : slot.shortQty;
  if (held < qty) throw new UnwickedError("MathOverflow", "closing more than the series holds");
  const strike = strikeAt(series.refPrice, p.strikeIdx, series.spacingBps);
  const v = valueOf(market, series, mark, now, strike, side, qty);
  const feeNotional = notionalUsdc(qty, mark, "ceil");
  const fresh = now - market.paramsTs <= p.config.paramsStaleSecs;
  const spread = fresh ? BigInt(market.spreadBps) : (BigInt(market.spreadBps) * 2n < BPS ? BigInt(market.spreadBps) * 2n : BPS);
  const proceeds = bidUsdc(v.model, v.intrinsic, feeNotional, spread, market.minFeeBps);
  return {
    strike,
    proceedsUsdc: proceeds,
    modelUsdc: v.model,
    intrinsicUsdc: v.intrinsic,
    spreadBps: Number(spread),
    notionalUsdc: notionalUsdc(qty, mark, "floor"),
    deltaQty: (qty * v.deltaAbs) / QTY_PER_UNIT,
  };
}

/** Slippage helpers: cost ceiling / proceeds floor for a given tolerance in bps. */
export const maxCostWithSlippage = (cost: bigint, slippageBps: number): bigint =>
  (cost * (BPS + BigInt(slippageBps)) + BPS - 1n) / BPS;
export const minProceedsWithSlippage = (proceeds: bigint, slippageBps: number): bigint =>
  (proceeds * (BPS - BigInt(slippageBps))) / BPS;
