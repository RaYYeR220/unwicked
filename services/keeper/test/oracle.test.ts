import { describe, expect, it } from "vitest";
import {
  blendVol,
  decideRiskParams,
  deribitAtmIv,
  fundingPpmFromRates,
  realisedVolAnnualised,
  stepClamp,
  toPpm,
} from "../src/oracle.js";

const market = (over: Partial<Parameters<typeof decideRiskParams>[0]["market"]> = {}) => ({
  vol: { sigmaAtmPpm: 600_000n, skewPutPpm: 250_000n, skewCallPpm: 150_000n },
  sigmaMinPpm: 100_000n,
  sigmaMaxPpm: 3_000_000n,
  spreadBps: 2000,
  minFeeBps: 5,
  fundingPpmPerHour: 10n,
  paramsTs: 0n,
  ...over,
});

describe("oracle", () => {
  it("realised_vol_annualises_hourly", () => {
    // hourly log returns alternating +-1%: mean 0, sample stdev = 0.01 * sqrt(n/(n-1)), annualised by sqrt(24*365)
    const n = 720;
    const closes = [100];
    for (let i = 0; i < n; i++) closes.push(closes[i]! * Math.exp(i % 2 === 0 ? 0.01 : -0.01));
    const expected = 0.01 * Math.sqrt(n / (n - 1)) * Math.sqrt(24 * 365);
    expect(realisedVolAnnualised(closes)).toBeCloseTo(expected, 9);
    expect(realisedVolAnnualised(closes)).toBeGreaterThan(0.93); // ~0.936: 1% hourly is ~94% annualised
    expect(realisedVolAnnualised(closes)).toBeLessThan(0.95);
    expect(realisedVolAnnualised([100])).toBeNaN();
  });

  it("step_clamp", () => {
    // +-25% around the stored value; floor keeps the bound exact
    expect(stepClamp(600_000n, 1_000_000n)).toBe(750_000n);
    expect(stepClamp(600_000n, 100_000n)).toBe(450_000n);
    expect(stepClamp(600_000n, 650_000n)).toBe(650_000n);
    expect(stepClamp(0n, 5_000_000n)).toBe(5_000_000n); // first set is free
    // never violates the program's check: diff * 10_000 <= old * 2_500
    for (const old of [1n, 3n, 7n, 333_333n, 999_999n]) {
      for (const t of [0n, 1n, 10n, 10_000_000n]) {
        const r = stepClamp(old, t);
        const diff = r > old ? r - old : old - r;
        expect(diff * 10_000n <= old * 2_500n).toBe(true);
      }
    }
  });

  it("blends realised and implied 50/50, realised alone without IV", () => {
    expect(blendVol(0.6, 0.8)).toBeCloseTo(0.7);
    expect(blendVol(0.6, undefined)).toBe(0.6);
    expect(blendVol(0.6, NaN)).toBe(0.6);
    expect(toPpm(0.7)).toBe(700_000n);
  });

  it("maps Phoenix funding percent per hour to ppm, floored at 0 and capped at 500", () => {
    expect(fundingPpmFromRates([{ fundingRatePercentage: "0.001" }, { fundingRatePercentage: "0.003" }])).toBe(20n);
    expect(fundingPpmFromRates([{ fundingRatePercentage: "-0.01" }])).toBe(0n);
    expect(fundingPpmFromRates([{ fundingRatePercentage: "0.5" }])).toBe(500n);
    expect(fundingPpmFromRates([])).toBe(0n);
  });

  it("takes Deribit ATM IV from the expiry nearest 30 days (>= 7d) and the strike nearest spot", () => {
    const now = Date.UTC(2026, 11, 3);
    const rows = [
      { instrument_name: "BTC-4DEC26-55000-C", mark_iv: 99, underlying_price: 55_000 }, // < 7 days out
      { instrument_name: "BTC-1JAN27-50000-C", mark_iv: 70, underlying_price: 55_100 },
      { instrument_name: "BTC-1JAN27-55000-C", mark_iv: 60, underlying_price: 55_100 },
      { instrument_name: "BTC-1JAN27-55000-P", mark_iv: 62, underlying_price: 55_100 },
      { instrument_name: "BTC-26MAR27-55000-C", mark_iv: 80, underlying_price: 55_300 },
      { instrument_name: "ETH-1JAN27-3000-C", mark_iv: 50, underlying_price: 3_000 },
    ];
    expect(deribitAtmIv(rows, now, "BTC")).toBeCloseTo(0.61);
    expect(deribitAtmIv(rows, now, "SOL_USDC")).toBeUndefined();
  });

  it("pushes sigma clamped to the step, skews from the class table", () => {
    const d = decideRiskParams({ symbol: "BTC", market: market(), nowSecs: 1_000_000, realised: 1.5, iv: 1.5 });
    expect("push" in d && d.push.sigmaAtmPpm).toBe(750_000n); // 1.5 wanted, +25% allowed
    expect("push" in d && d.push.skewPutPpm).toBe(250_000n);
    const eq = decideRiskParams({ symbol: "NVDA", market: market({ vol: { sigmaAtmPpm: 0n, skewPutPpm: 0n, skewCallPpm: 0n } }), nowSecs: 1, realised: 0.5 });
    expect("push" in eq && [eq.push.skewPutPpm, eq.push.skewCallPpm]).toEqual([200_000n, 120_000n]);
    expect("push" in eq && eq.push.sigmaAtmPpm).toBe(500_000n);
  });

  it("clamps sigma into the market's bounds", () => {
    const d = decideRiskParams({ symbol: "SOL", market: market({ sigmaMaxPpm: 650_000n }), nowSecs: 1, realised: 3, iv: 3 });
    expect("push" in d && d.push.sigmaAtmPpm).toBe(650_000n);
  });

  it("skips markets whose params are fresh and unchanged within 1%", () => {
    const now = 1_000_000;
    const fresh = market({ paramsTs: BigInt(now - 600) });
    expect(decideRiskParams({ symbol: "BTC", market: fresh, nowSecs: now, realised: 0.603, iv: 0.603, fundingPpm: 10n })).toHaveProperty("skip");
    // changed by more than 1%: push
    expect(decideRiskParams({ symbol: "BTC", market: fresh, nowSecs: now, realised: 0.65, iv: 0.65, fundingPpm: 10n })).toHaveProperty("push");
    // unchanged but stale: push to refresh the timestamp
    const old = market({ paramsTs: BigInt(now - 7_200) });
    expect(decideRiskParams({ symbol: "BTC", market: old, nowSecs: now, realised: 0.6, iv: 0.6, fundingPpm: 10n })).toHaveProperty("push");
    // no candles: nothing to push
    expect(decideRiskParams({ symbol: "BTC", market: old, nowSecs: now })).toHaveProperty("skip");
  });

  it("skips BTC/ETH/SOL when Deribit IV is missing instead of degrading to realised-only", () => {
    for (const symbol of ["BTC", "ETH", "SOL"]) {
      const d = decideRiskParams({ symbol, market: market(), nowSecs: 1, realised: 0.9 });
      expect(d).toEqual({ skip: expect.stringContaining("Deribit IV unavailable") });
    }
    // equities have no IV source: realised alone is the design
    expect(decideRiskParams({ symbol: "NVDA", market: market(), nowSecs: 1, realised: 0.9 })).toHaveProperty("push");
  });

  it("needs at least 500 hourly candles", () => {
    expect(decideRiskParams({ symbol: "NVDA", market: market(), nowSecs: 1, realised: 0.9, candles: 499 })).toEqual({ skip: expect.stringContaining("499 hourly candles") });
    expect(decideRiskParams({ symbol: "NVDA", market: market(), nowSecs: 1, realised: 0.9, candles: 500 })).toHaveProperty("push");
  });
});
