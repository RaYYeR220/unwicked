import { describe, expect, it } from "vitest";
import { Side, UnwickedError, maxLeverage, mulDiv, notionalUsdc, strikeAt } from "../src/math/index.js";
import { maxCostWithSlippage, minProceedsWithSlippage, quoteBuy, quoteClose } from "../src/quote.js";
import { NOW, makeMarket, makeSeries, px, usd } from "./fixtures.js";

const base = { market: makeMarket(), now: NOW };

function err(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof UnwickedError) return e.errorName;
    throw e;
  }
  return "none";
}

describe("quote_picks_highest_grid_strike_below_floor", () => {
  const series = makeSeries();
  it("long at 10x, mark on the reference price", () => {
    const q = quoteBuy({ ...base, series, mark: px(100), side: Side.Long, leverage: 10, marginUsdc: usd(100) });
    expect(q.strikeIdx).toBe(-20);
    expect(q.floorPrice).toBe(px(90));
    // idx -19 would be 90.5 > 90: the next strike up is over the floor
    expect(strikeAt(series.refPrice, -19, 50)).toBeGreaterThan(px(90));
    expect(q.qty).toBe(mulDiv(usd(100), 100_000_000_000_000n, px(10), "floor"));
    expect(q.qty).toBe(1_000_000_000n); // 10 units
  });
  it("long when the mark has drifted off the reference", () => {
    const q = quoteBuy({ ...base, series, mark: px(103), side: Side.Long, leverage: 10, marginUsdc: usd(100) });
    expect(q.strikeIdx).toBe(-15); // 92.5 <= 92.7 < 93.0
    expect(q.floorPrice).toBe(px(100) * 9250n / 10000n);
    expect(q.floorPrice * 10n).toBeLessThanOrEqual(px(103) * 9n);
  });
  it("short picks the lowest strike at or above S(1 + 1/L)", () => {
    const q = quoteBuy({ ...base, series, mark: px(103), side: Side.Short, leverage: 10, marginUsdc: usd(100) });
    expect(q.strikeIdx).toBe(27); // 113.5 >= 113.3 > 113.0
    expect(q.floorPrice * 10n).toBeGreaterThanOrEqual(px(103) * 11n);
  });
  it("prices to at least margin plus fees and reports max loss = cost", () => {
    const q = quoteBuy({ ...base, series, mark: px(100), side: Side.Long, leverage: 10, marginUsdc: usd(100) });
    expect(q.costUsdc).toBeGreaterThanOrEqual(usd(100));
    expect(q.maxLossUsdc).toBe(q.costUsdc);
    expect(q.costUsdc - q.modelUsdc).toBe(q.feeUsdc);
    expect(q.effLeverage).toBeGreaterThan(0);
    expect(q.effLeverage).toBeLessThan(10);
  });
  it("refuses a closed series or the sale cutoff", () => {
    const p = { ...base, mark: px(100), side: Side.Long as Side, leverage: 5, marginUsdc: usd(100) };
    expect(err(() => quoteBuy({ ...p, series: makeSeries({ status: 1 }) }))).toBe("SeriesNotOpen");
    expect(err(() => quoteBuy({ ...p, series, now: series.expiryTs - 600n }))).toBe("InsideSaleCutoff");
  });
});

describe("quote_prefers_existing_slot_when_full", () => {
  const far = Array.from({ length: 14 }, (_, i) => ({ idx: -80 + i }));
  const p = { ...base, mark: px(100), side: Side.Long as Side, leverage: 10, marginUsdc: usd(100) };
  it("moves to a used neighbour, the more protective one on a tie", () => {
    const series = makeSeries({}, [...far, { idx: -19 }, { idx: -21 }]);
    expect(quoteBuy({ ...p, series }).strikeIdx).toBe(-21);
  });
  it("takes the only used neighbour", () => {
    const series = makeSeries({}, [...far, { idx: -19 }, { idx: -90 }]);
    const q = quoteBuy({ ...p, series });
    expect(q.strikeIdx).toBe(-19);
    expect(q.opensNewSlot).toBe(false);
  });
  it("keeps the exact strike when its slot exists", () => {
    const series = makeSeries({}, [...far, { idx: -20 }, { idx: -21 }]);
    expect(quoteBuy({ ...p, series }).strikeIdx).toBe(-20);
  });
  it("fails with StrikeSlotsFull when no neighbour is used", () => {
    const series = makeSeries({}, [...far, { idx: -90 }, { idx: -91 }]);
    expect(err(() => quoteBuy({ ...p, series }))).toBe("StrikeSlotsFull");
  });
  it("does not move when a slot is still free", () => {
    const series = makeSeries({}, [...far.slice(0, 10), { idx: -19 }]);
    expect(quoteBuy({ ...p, series }).strikeIdx).toBe(-20);
  });
});

describe("quote_respects_new_slot_minimum", () => {
  const p = { ...base, mark: px(100), side: Side.Long as Side, leverage: 10 };
  it("a new slot needs $25 notional, reported as minMarginUsdc", () => {
    const series = makeSeries();
    const q = quoteBuy({ ...p, series, marginUsdc: usd(1) });
    expect(q.opensNewSlot).toBe(true);
    expect(q.belowMinimum).toBe(true);
    // K = 90: margin/(S-K) units, notional = qty * S -> need margin >= 25 * 10/100 = 2.5 USDC
    expect(q.minMarginUsdc).toBe(2_500_000n);
    const at = quoteBuy({ ...p, series, marginUsdc: q.minMarginUsdc });
    expect(at.belowMinimum).toBe(false);
    expect(at.notionalUsdc).toBeGreaterThanOrEqual(usd(25));
    const below = quoteBuy({ ...p, series, marginUsdc: q.minMarginUsdc - 1n });
    expect(below.belowMinimum).toBe(true);
    expect(notionalUsdc(below.qty, px(100), "floor")).toBeLessThan(usd(25));
  });
  it("an existing slot only needs $1", () => {
    const series = makeSeries({}, [{ idx: -20 }]);
    const q = quoteBuy({ ...p, series, marginUsdc: usd(1) });
    expect(q.opensNewSlot).toBe(false);
    expect(q.belowMinimum).toBe(false);
    expect(q.minMarginUsdc).toBeLessThan(usd(1));
    expect(q.notionalUsdc).toBeGreaterThanOrEqual(usd(1));
  });
});

describe("weekly_caps_leverage_at_10x", () => {
  const market = makeMarket({ maxLev: 20 });
  const p = { market, now: NOW, mark: px(100), side: Side.Long as Side, marginUsdc: usd(100) };
  it("maxLeverage by kind", () => {
    expect(maxLeverage(0, 20)).toBe(20);
    expect(maxLeverage(1, 20)).toBe(10);
    expect(maxLeverage(2, 20)).toBe(10);
    expect(maxLeverage(1, 5)).toBe(5);
  });
  it("daily allows 20x, weekly and event refuse above 10x", () => {
    expect(quoteBuy({ ...p, series: makeSeries({ kind: 0 }), leverage: 20 }).strikeIdx).toBe(-10);
    for (const kind of [1, 2]) {
      const series = makeSeries({ kind, eventTs: 0n });
      expect(quoteBuy({ ...p, series, leverage: 10 }).strikeIdx).toBe(-20);
      expect(err(() => quoteBuy({ ...p, series, leverage: 10.5 }))).toBe("LeverageOutOfBounds");
      expect(err(() => quoteBuy({ ...p, series, leverage: 20 }))).toBe("LeverageOutOfBounds");
    }
  });
  it("leverage <= 1 is refused", () => {
    expect(err(() => quoteBuy({ ...p, series: makeSeries(), leverage: 1 }))).toBe("LeverageOutOfBounds");
  });
});

describe("quoteClose", () => {
  it("pays less than the buy cost and doubles the spread on stale params", () => {
    const series0 = makeSeries();
    const buy = quoteBuy({ ...base, series: series0, mark: px(100), side: Side.Long, leverage: 10, marginUsdc: usd(100) });
    const series = makeSeries({}, [{ idx: buy.strikeIdx, long: buy.qty }]);
    const c = quoteClose({ ...base, series, mark: px(100), strikeIdx: buy.strikeIdx, side: Side.Long, qty: buy.qty });
    expect(c.strike).toBe(buy.floorPrice);
    expect(c.proceedsUsdc).toBeLessThan(buy.costUsdc);
    expect(c.spreadBps).toBe(2000);
    const stale = quoteClose({
      ...base, series, mark: px(100), strikeIdx: buy.strikeIdx, side: Side.Long, qty: buy.qty, now: NOW + 20_000n,
    });
    expect(stale.spreadBps).toBe(4000);
  });
  it("refuses closing more than the series holds", () => {
    const series = makeSeries({}, [{ idx: -20, long: 5n }]);
    expect(err(() => quoteClose({ ...base, series, mark: px(100), strikeIdx: -20, side: Side.Long, qty: 6n }))).toBe("MathOverflow");
  });
});

describe("slippage helpers", () => {
  it("round against the trader", () => {
    expect(maxCostWithSlippage(1_000_001n, 50)).toBe(1_005_002n);
    expect(minProceedsWithSlippage(1_000_001n, 50)).toBe(995_000n);
  });
});
