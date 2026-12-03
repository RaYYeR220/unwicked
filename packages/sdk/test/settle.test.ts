import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Side, UnwickedError, quoteRedeem, settlementState } from "../src/index.js";
import { makeSeries } from "./fixtures.js";

const bs = JSON.parse(readFileSync(resolve(__dirname, "../../../programs/unwicked/tests/vectors/bs.json"), "utf8")) as Record<string, any[]>;
const E = 1_800_000_000n;

describe("quoteRedeem", () => {
  it("matches every payoff_usdc vector in bs.json", () => {
    expect(bs.payoff_usdc!.length).toBeGreaterThan(5);
    for (const r of bs.payoff_usdc!) {
      // strike_at(ref, 0, spacing) = ref, so ref = K puts the strike exactly at the vector's K
      const series = makeSeries(
        { status: 2, refPrice: BigInt(r.K), spacingBps: 50, settlePrice: BigInt(r.settle) },
        [{ idx: 0, long: BigInt(r.qty), short: BigInt(r.qty) }],
      );
      const side = Number(r.side) as Side;
      const run = () => quoteRedeem({ series, strikeIdx: 0, side, qty: BigInt(r.qty) });
      if (r.err !== undefined || r.error !== undefined) {
        expect(run).toThrow();
      } else {
        const out = r.out ?? r.expected ?? r.result ?? r.payoff;
        expect(run().payoutUsdc.toString(), JSON.stringify(r)).toBe(String(out));
      }
    }
  });
  it("floors, uses the slot's strike, and reports the settle price", () => {
    // long 100 floor 90 (idx -200 at 50 bps spacing = 90%): settle 100, 1 unit -> $10
    const series = makeSeries({ status: 2, settlePrice: 100n * 10n ** 12n }, [{ idx: -20, long: 100_000_000n, short: 50_000_000n }]);
    const q = quoteRedeem({ series, strikeIdx: -20, side: Side.Long, qty: 100_000_000n });
    expect(q).toEqual({ strike: 90n * 10n ** 12n, payoutUsdc: 10_000_000n, settlePrice: 100n * 10n ** 12n });
    expect(quoteRedeem({ series, strikeIdx: -20, side: Side.Short, qty: 50_000_000n }).payoutUsdc).toBe(0n);
    // 3 units of 1e-8 at a $10 gap floors 0.3 micro-USDC to 0
    expect(quoteRedeem({ series, strikeIdx: -20, side: Side.Long, qty: 3n }).payoutUsdc).toBe(0n);
  });
  it("refuses like the program: not settled, zero qty, no slot, too much, no liquidity", () => {
    const open = makeSeries({ status: 1 }, [{ idx: 0 }]);
    expect(() => quoteRedeem({ series: open, strikeIdx: 0, side: 0, qty: 1n })).toThrow(/SettlementNotReady/);
    const s = makeSeries({ status: 2, settlePrice: 200n * 10n ** 12n }, [{ idx: 0, long: 5n }]);
    expect(() => quoteRedeem({ series: s, strikeIdx: 0, side: 0, qty: 0n })).toThrow(/BelowMinNotional/);
    expect(() => quoteRedeem({ series: s, strikeIdx: 9, side: 0, qty: 1n })).toThrow(/MathOverflow/);
    expect(() => quoteRedeem({ series: s, strikeIdx: 0, side: 0, qty: 6n })).toThrow(/MathOverflow/);
    const rich = makeSeries({ status: 2, settlePrice: 200n * 10n ** 12n }, [{ idx: 0, long: 100_000_000n }]);
    expect(() => quoteRedeem({ series: rich, strikeIdx: 0, side: 0, qty: 100_000_000n, vaultUsdc: 1n })).toThrow(UnwickedError);
    expect(quoteRedeem({ series: rich, strikeIdx: 0, side: 0, qty: 100_000_000n, vaultUsdc: 100_000_000n }).payoutUsdc).toBe(100_000_000n);
  });
});

describe("settlementState", () => {
  const base = { status: 0, expiryTs: E, sampleCount: 0, lastSampleBucket: 0n, settlePrice: 0n };
  const at = (secs: number, over = {}) => settlementState({ ...base, ...over }, Number(E) + secs);
  it("open before expiry", () => {
    expect(settlementState(base, Number(E) - 61)).toEqual({ kind: "open", secsToExpiry: 61 });
  });
  it("settling: bucket timing in the 20 s grid with a 5 s accept window", () => {
    expect(at(0)).toMatchObject({ kind: "settling", bucket: 0, secsIntoBucket: 0, inAcceptWindow: true, nextBucketAt: Number(E) + 20, finalizeAt: Number(E) + 300 });
    expect(at(4)).toMatchObject({ bucket: 0, inAcceptWindow: true });
    expect(at(5)).toMatchObject({ bucket: 0, inAcceptWindow: false });
    expect(at(19)).toMatchObject({ bucket: 0, inAcceptWindow: false, nextBucketAt: Number(E) + 20 });
    expect(at(20)).toMatchObject({ bucket: 1, secsIntoBucket: 0, inAcceptWindow: true, nextBucketAt: Number(E) + 40 });
    expect(at(299)).toMatchObject({ bucket: 14, windowClosed: false, canFinalize: false });
  });
  it("tracks samples: bucket already sampled, finalizable, late recovery", () => {
    expect(at(41, { status: 1, sampleCount: 1, lastSampleBucket: 2n })).toMatchObject({ bucket: 2, bucketSampled: true });
    expect(at(60, { status: 1, sampleCount: 1, lastSampleBucket: 2n })).toMatchObject({ bucket: 3, bucketSampled: false });
    expect(at(300, { status: 1, sampleCount: 3, lastSampleBucket: 14n })).toMatchObject({ windowClosed: true, canFinalize: true, needsLateSamples: false });
    expect(at(301, { status: 1, sampleCount: 2, lastSampleBucket: 14n })).toMatchObject({ windowClosed: true, canFinalize: false, needsLateSamples: true });
    // an unsampled series is not "bucket 0 sampled"
    expect(at(0, { sampleCount: 0, lastSampleBucket: 0n })).toMatchObject({ bucketSampled: false });
  });
  it("settled wins over the clock", () => {
    expect(at(5000, { status: 2, settlePrice: 42n })).toEqual({ kind: "settled", settlePrice: 42n });
  });
});
