/**
 * Settlement and redeem helpers: what a series is doing after its expiry, and what a settled position pays.
 *
 * Bucketed sampling (programs/unwicked/src/ix/settle.rs): after the expiry, time is cut into 20 s buckets,
 * `bucket = (now - expiry) / 20`. A sample is accepted only in the first 5 s of a bucket, one per bucket, and
 * needs a Phoenix mark slot newer than the last sample's. The window is 300 s (15 buckets). `finalize_settlement`
 * needs `now >= expiry + 300` and 3 samples. After the window only the keeper or admin may sample, and only
 * while the series has fewer than 3.
 */
import type { Series } from "./accounts.js";
import {
  SETTLE_MIN_SAMPLES,
  SETTLE_MIN_SAMPLE_GAP_SECS,
  SETTLE_SAMPLE_ACCEPT_SECS,
  SETTLE_WINDOW_SECS,
  STATUS_SETTLED,
} from "./constants.js";
import { Side } from "./math/bs.js";
import { UnwickedError } from "./math/errors.js";
import { payoffUsdc, strikeAt } from "./math/quote.js";

type Secs = number | bigint;

/** Series phase at `now`. */
export type SettlementState =
  | { kind: "open"; secsToExpiry: number }
  | {
      kind: "settling";
      /** Seconds since expiry (whole seconds, as the program computes it). */
      sinceExpiry: number;
      /** `sinceExpiry / 20`. */
      bucket: number;
      /** Seconds into the current bucket. */
      secsIntoBucket: number;
      /** The current bucket is still inside its 5 s accept window. */
      inAcceptWindow: boolean;
      /** A sample has been recorded in the current bucket (or a later one). */
      bucketSampled: boolean;
      /** The 300 s window has closed: only keeper/admin may sample, only while short of 3 samples. */
      windowClosed: boolean;
      sampleCount: number;
      /** `finalize_settlement` would pass its time and sample checks now. */
      canFinalize: boolean;
      /** The window closed with fewer than 3 samples: the keeper has to sample on its own. */
      needsLateSamples: boolean;
      /** Unix seconds when the current bucket ends (the next one starts). */
      nextBucketAt: number;
      /** Unix seconds when `finalize_settlement` becomes possible (`expiry + 300`). */
      finalizeAt: number;
    }
  | { kind: "settled"; settlePrice: bigint };

/** Where a series is: open, settling (expired, with bucket timing) or settled. */
export function settlementState(series: Pick<Series, "status" | "expiryTs" | "sampleCount" | "lastSampleBucket" | "settlePrice">, now: Secs): SettlementState {
  if (series.status === STATUS_SETTLED) return { kind: "settled", settlePrice: series.settlePrice };
  const expiry = Number(series.expiryTs);
  const t = Math.floor(Number(now));
  if (t < expiry) return { kind: "open", secsToExpiry: expiry - t };
  const since = t - expiry;
  const bucket = Math.floor(since / SETTLE_MIN_SAMPLE_GAP_SECS);
  const into = since % SETTLE_MIN_SAMPLE_GAP_SECS;
  const windowClosed = since >= SETTLE_WINDOW_SECS;
  const count = series.sampleCount;
  return {
    kind: "settling",
    sinceExpiry: since,
    bucket,
    secsIntoBucket: into,
    inAcceptWindow: into < SETTLE_SAMPLE_ACCEPT_SECS,
    bucketSampled: count > 0 && Number(series.lastSampleBucket) >= bucket,
    windowClosed,
    sampleCount: count,
    canFinalize: windowClosed && count >= SETTLE_MIN_SAMPLES,
    needsLateSamples: windowClosed && count < SETTLE_MIN_SAMPLES,
    nextBucketAt: expiry + (bucket + 1) * SETTLE_MIN_SAMPLE_GAP_SECS,
    finalizeAt: expiry + SETTLE_WINDOW_SECS,
  };
}

export interface RedeemQuote {
  /** Strike of the position in FP. */
  strike: bigint;
  /** What `redeem` pays: floor(qty * intrinsic at the settle price / 1e14). */
  payoutUsdc: bigint;
  settlePrice: bigint;
}

export interface RedeemQuoteParams {
  series: Series;
  strikeIdx: number;
  side: Side;
  /** qty in 1e-8 underlying units. */
  qty: bigint;
  /** vault-usdc balance: when given, a payout above it is refused like the program does. */
  vaultUsdc?: bigint;
}

/** Quote `redeem` on a settled series, with the program's checks in its order. */
export function quoteRedeem(p: RedeemQuoteParams): RedeemQuote {
  const { series, side, qty } = p;
  if (series.status !== STATUS_SETTLED) throw new UnwickedError("SettlementNotReady");
  if (qty <= 0n) throw new UnwickedError("BelowMinNotional");
  const slot = series.slots.find((s) => s.used && s.idx === p.strikeIdx);
  if (!slot) throw new UnwickedError("MathOverflow", "no strike slot at this index");
  const held = side === Side.Long ? slot.longQty : slot.shortQty;
  if (held < qty) throw new UnwickedError("MathOverflow", "redeeming more than the series holds");
  const strike = strikeAt(series.refPrice, p.strikeIdx, series.spacingBps);
  const payoutUsdc = payoffUsdc(side, strike, series.settlePrice, qty);
  if (p.vaultUsdc !== undefined && p.vaultUsdc < payoutUsdc) throw new UnwickedError("InsufficientLiquidity");
  return { strike, payoutUsdc, settlePrice: series.settlePrice };
}
