/**
 * BigInt mirror of programs/unwicked/src/math/quote.rs (+ the vault share
 * formulas of ix/vault.rs): strike grid, leverage bounds, quote and payoff
 * math. USDC = 6 dp, qty = 1e-8 units, prices FP = 1e12.
 */
import { Side, callPrice, putPrice } from "./bs.js";
import { UnwickedError } from "./errors.js";
import { FP, U64_MAX, overflow, satU64, u128, u64 } from "./fixed.js";

export const QTY_PRICE_TO_USDC = 100_000_000_000_000n;
export const BPS = 10_000n;
export const PPM = 1_000_000n;
export const VIRTUAL_OFFSET = 1_000_000n;
export const MIN_NOTIONAL_USDC = 1_000_000n;
export const MIN_NEW_SLOT_NOTIONAL_USDC = 25_000_000n;
export const MAX_LEVERAGE_LONG_SERIES = 10;
export const KIND_DAILY = 0;
export const KIND_WEEKLY = 1;
export const KIND_EVENT = 2;
export const STRIKE_IDX_MAX = 200;
export const MAX_STRIKE_SLOTS = 16;

export type Rounding = "floor" | "ceil";

/** a * b / d with an unbounded intermediate; result must fit u128. d == 0 -> MathOverflow. */
export function mulDiv(a: bigint, b: bigint, d: bigint, r: Rounding): bigint {
  if (d <= 0n) throw overflow();
  const p = a * b;
  const q = p / d;
  return u128(r === "ceil" && p % d !== 0n ? q + 1n : q);
}

/** ref * (10_000 + idx * spacing_bps) / 10_000 (floor). */
export function strikeAt(refPrice: bigint, idx: number, spacingBps: number): bigint {
  const factor = 10_000 + idx * spacingBps;
  if (factor <= 0) throw new UnwickedError("StrikeOffGrid");
  return mulDiv(refPrice, BigInt(factor), BPS, "floor");
}

/** Long floor in [0.5 S, S (1 - 1/L)]; short ceiling in [S (1 + 1/L), 1.5 S]. */
export function checkLeverage(side: Side, s: bigint, k: bigint, maxLev: number): void {
  const bad = () => new UnwickedError("LeverageOutOfBounds");
  if (maxLev === 0 || s === 0n || k === 0n) throw bad();
  const l = BigInt(maxLev);
  let ok: boolean;
  if (side === Side.Long) {
    ok = u128(2n * k) >= s && u128(k * l) <= u128(s * (l - 1n));
  } else {
    ok = u128(k * l) >= u128(s * (l + 1n)) && u128(k * 2n) <= u128(s * 3n);
  }
  if (!ok) throw bad();
}

/** Leverage offered on a series: market cap on daily series, at most 10 on weekly/event. */
export function maxLeverage(seriesKind: number, marketMaxLev: number): number {
  return seriesKind === KIND_DAILY ? marketMaxLev : Math.min(marketMaxLev, MAX_LEVERAGE_LONG_SERIES);
}

/** floor(qty * option price / 1e14); long = call at K, short = put at K. */
export function modelValueUsdc(side: Side, s: bigint, k: bigint, w: bigint, qty: bigint): bigint {
  const price = side === Side.Long ? callPrice(s, k, w) : putPrice(s, k, w);
  return u64(mulDiv(qty, price, QTY_PRICE_TO_USDC, "floor"));
}

/** USDC value of qty at price_fp: qty * price / 1e14, rounded. */
export function notionalUsdc(qty: bigint, priceFp: bigint, r: Rounding): bigint {
  return u64(mulDiv(qty, priceFp, QTY_PRICE_TO_USDC, r));
}

/** (model, intrinsic) of qty at one strike: model at w, and the same at w = 0. */
export function modelAndIntrinsic(
  side: Side,
  s: bigint,
  k: bigint,
  w: bigint,
  qty: bigint,
): { model: bigint; intrinsic: bigint } {
  if (s === 0n) {
    const v = side === Side.Long ? 0n : notionalUsdc(qty, k, "floor");
    return { model: v, intrinsic: v };
  }
  return { model: modelValueUsdc(side, s, k, w, qty), intrinsic: modelValueUsdc(side, s, k, 0n, qty) };
}

const bpsCeil = (x: bigint, bps: bigint) => (x * bps + (BPS - 1n)) / BPS;
const spreadFee = (model: bigint, intrinsic: bigint, spreadBps: bigint) =>
  bpsCeil(model > intrinsic ? model - intrinsic : 0n, spreadBps);

/** ask = model + ceil(tv*spread/1e4) + ceil(notional*min_fee/1e4) + funding; saturates at u64::MAX. */
export function askUsdc(
  model: bigint,
  intrinsic: bigint,
  notional: bigint,
  spreadBps: number | bigint,
  minFeeBps: number | bigint,
  fundingAddon: bigint,
): bigint {
  const fee = spreadFee(model, intrinsic, BigInt(spreadBps)) + bpsCeil(notional, BigInt(minFeeBps));
  return satU64(model + fee + fundingAddon);
}

/** bid = model - ceil(tv*spread/1e4) - ceil(notional*min_fee/1e4), saturating at 0. */
export function bidUsdc(
  model: bigint,
  intrinsic: bigint,
  notional: bigint,
  spreadBps: number | bigint,
  minFeeBps: number | bigint,
): bigint {
  const fee = spreadFee(model, intrinsic, BigInt(spreadBps)) + bpsCeil(notional, BigInt(minFeeBps));
  return model > fee ? model - fee : 0n;
}

/** Two-stage ceil funding add-on; secs <= 0 -> 0; saturates at u64::MAX. */
export function fundingAddonUsdc(
  notional: bigint,
  deltaAbsFp: bigint,
  ratePpmPerHour: bigint,
  secs: bigint,
): bigint {
  if (secs <= 0n) return 0n;
  let exposure: bigint;
  try {
    exposure = mulDiv(notional, deltaAbsFp, FP, "ceil");
  } catch {
    return U64_MAX;
  }
  const n = exposure * ratePpmPerHour * secs;
  if (n > (1n << 128n) - 1n) return U64_MAX;
  const den = PPM * 3_600n;
  return satU64((n + den - 1n) / den);
}

/** floor(qty * max(0, intrinsic at settle) / 1e14). */
export function payoffUsdc(side: Side, k: bigint, settle: bigint, qty: bigint): bigint {
  const per = side === Side.Long ? (settle > k ? settle - k : 0n) : k > settle ? k - settle : 0n;
  try {
    return satU64(mulDiv(qty, per, QTY_PRICE_TO_USDC, "floor"));
  } catch {
    return U64_MAX;
  }
}

/** Shares for a deposit: floor(amount * (supply + V) / (nav + V)); first deposit is 1:1. */
export function depositShares(usdcAmount: bigint, supply: bigint, nav: bigint): bigint {
  const shares = mulDiv(usdcAmount, supply + VIRTUAL_OFFSET, nav + VIRTUAL_OFFSET, "floor");
  if (shares <= 0n) throw new UnwickedError("BelowMinNotional");
  return u64(shares);
}

/** USDC for burning shares: min(floor(s * (nav + V) / (supply + V)), nav). */
export function withdrawUsdc(shares: bigint, supply: bigint, nav: bigint): bigint {
  if (shares <= 0n || supply <= 0n) throw new UnwickedError("BelowMinNotional");
  if (shares > supply) throw overflow();
  let usdc = mulDiv(shares, nav + VIRTUAL_OFFSET, supply + VIRTUAL_OFFSET, "floor");
  if (usdc > nav) usdc = nav;
  if (usdc <= 0n) throw new UnwickedError("BelowMinNotional");
  return usdc;
}
