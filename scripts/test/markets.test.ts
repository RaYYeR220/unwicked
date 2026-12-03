import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULTS,
  LAUNCH_MARKETS,
  buildAddMarketValues,
  crossCheckPhoenix,
  isolatedSubsOf,
  parsePhoenixMarkets,
  stepLots,
  validateAddMarket,
  validateTable,
} from "../lib/markets.ts";

const saved = parsePhoenixMarkets((JSON.parse(readFileSync(join(__dirname, "../data/phoenix-launch-markets.json"), "utf8")) as { markets: unknown[] }).markets);

describe("launch table", () => {
  it("has the ten agreed markets with the agreed numbers", () => {
    const t = Object.fromEntries(LAUNCH_MARKETS.map((m) => [m.symbol, [m.maxLev, m.spacingBps, m.gapBps, m.isolatedSub]]));
    expect(t).toEqual({
      BTC: [20, 50, 1500, 0],
      ETH: [20, 50, 1500, 0],
      SOL: [20, 50, 1500, 0],
      NVDA: [10, 50, 1200, 0],
      TSLA: [10, 50, 1200, 0],
      SPY: [10, 25, 800, 0],
      QQQ: [10, 25, 800, 0],
      GOLD: [10, 25, 800, 1],
      WTIOIL: [10, 50, 1200, 2],
      EURUSD: [20, 10, 400, 0],
    });
  });

  it("passes its own sanity checks and uses distinct isolated subaccounts", () => {
    expect(validateTable(LAUNCH_MARKETS)).toEqual([]);
    expect(isolatedSubsOf(LAUNCH_MARKETS)).toEqual([
      { sub: 1, symbol: "GOLD" },
      { sub: 2, symbol: "WTIOIL" },
    ]);
  });

  it("keeps launch caps small and sigma starting values inside their bounds", () => {
    for (const m of LAUNCH_MARKETS) {
      expect(m.maxOpenNotionalUsd).toBe(5_000);
      expect(m.hedgeBandUsd).toBe(25);
      expect(m.sigmaInitPpm >= m.sigmaMinPpm && m.sigmaInitPpm <= m.sigmaMaxPpm).toBe(true);
    }
  });

  it("detects duplicate symbols and a reused subaccount", () => {
    const dup = [LAUNCH_MARKETS[0]!, LAUNCH_MARKETS[0]!];
    expect(validateTable(dup).join()).toMatch(/duplicate symbol BTC/);
    const sub = [{ ...LAUNCH_MARKETS[7]! }, { ...LAUNCH_MARKETS[8]!, isolatedSub: 1 }];
    expect(validateTable(sub).join()).toMatch(/isolated subaccount 1 used twice/);
  });
});

describe("Phoenix cross-check", () => {
  it("accepts the launch table against the saved snapshot", () => {
    expect(crossCheckPhoenix(LAUNCH_MARKETS, saved, saved)).toEqual([]);
  });

  it("flags drift between live and saved, an inactive market and a missing one", () => {
    const live = saved.map((m) => (m.symbol === "SOL" ? { ...m, marketPubkey: "11111111111111111111111111111112" } : m));
    const problems = crossCheckPhoenix(LAUNCH_MARKETS, live, saved).join("\n");
    expect(problems).toMatch(/SOL: market .* live vs .* saved/);
    const paused = saved.map((m) => (m.symbol === "BTC" ? { ...m, marketStatus: "paused" } : m));
    expect(crossCheckPhoenix(LAUNCH_MARKETS, paused, saved).join()).toMatch(/BTC: Phoenix status is paused/);
    expect(crossCheckPhoenix(LAUNCH_MARKETS, saved.filter((m) => m.symbol !== "EURUSD"), saved).join()).toMatch(/EURUSD: not listed/);
  });

  it("requires isolated subaccounts exactly where Phoenix says isolatedOnly", () => {
    const flipped = saved.map((m) => (m.symbol === "ETH" ? { ...m, isolatedOnly: true } : m));
    expect(crossCheckPhoenix(LAUNCH_MARKETS, flipped).join()).toMatch(/ETH: Phoenix isolatedOnly but table uses the cross account/);
    const cross = saved.map((m) => (m.symbol === "GOLD" ? { ...m, isolatedOnly: false } : m));
    expect(crossCheckPhoenix(LAUNCH_MARKETS, cross).join()).toMatch(/GOLD: table uses isolated sub 1 but Phoenix allows cross/);
  });

  it("refuses an offered leverage above Phoenix's max", () => {
    const low = saved.map((m) => (m.symbol === "NVDA" ? { ...m, maxLeverage: 5 } : m));
    expect(crossCheckPhoenix(LAUNCH_MARKETS, low).join()).toMatch(/NVDA: offered 10x exceeds Phoenix max 5x/);
  });

  it("matches the identities recorded in the recon snapshot", () => {
    const g = Object.fromEntries(saved.map((m) => [m.symbol, m]));
    expect(g.BTC).toMatchObject({ assetId: 1, marketPubkey: "AXFz1MuzMUBHi5UKJuK3FDCQ73o3rSzubGU2mPr4LLU7", tickSize: 100n, baseLotsDecimals: 4 });
    expect(g.GOLD).toMatchObject({ assetId: 65556, isolatedOnly: true });
    expect(g.WTIOIL).toMatchObject({ assetId: 21, isolatedOnly: true });
    expect(g.EURUSD).toMatchObject({ assetId: 65641, tickSize: 1n, baseLotsDecimals: 1 });
  });
});

describe("hedge step sizing", () => {
  it("converts notional to lots at the mark", () => {
    // BTC: 4 decimals -> 1 lot = 0.0001 BTC; at $90,000 a lot is $9, so $1,000 is 111 lots
    expect(stepLots(1000, 90_000, 4)).toBe(111n);
    // SOL: 2 decimals -> 1 lot = 0.01 SOL; at $67.28 a lot is $0.6728
    expect(stepLots(1000, 67.28, 2)).toBe(1486n);
  });
  it("never returns zero lots", () => {
    expect(stepLots(1, 1_000_000, 0)).toBe(1n);
  });
  it("rejects a bad mark", () => {
    expect(() => stepLots(1000, 0, 2)).toThrow();
    expect(() => stepLots(1000, Number.NaN, 2)).toThrow();
  });
});

describe("add_market values", () => {
  const btc = saved.find((m) => m.symbol === "BTC")!;
  const row = LAUNCH_MARKETS[0]!;

  it("builds values the program accepts", () => {
    const v = buildAddMarketValues(row, btc, 111n, 1);
    expect(validateAddMarket(v)).toEqual([]);
    expect(v).toMatchObject({
      symbol: "BTC",
      assetIndex: 1,
      tickSize: 100n,
      baseLotsDecimals: 4,
      hedgeBandUsdc: 25_000_000n,
      maxOpenNotionalUsdc: 5_000_000_000n,
      slippageBps: DEFAULTS.slippageBps,
      spreadBps: 2000,
      minFeeBps: 5,
      maxHedgeStepLots: 111n,
    });
  });

  it("mirrors the on-chain bounds", () => {
    const base = buildAddMarketValues(row, btc, 111n, 1);
    expect(validateAddMarket({ ...base, slippageBps: 101 }).join()).toMatch(/slippage/);
    expect(validateAddMarket({ ...base, maxLev: 51 }).join()).toMatch(/max leverage/);
    expect(validateAddMarket({ ...base, spreadBps: 5001 }).join()).toMatch(/spread/);
    expect(validateAddMarket({ ...base, minFeeBps: 101 }).join()).toMatch(/min fee/);
    expect(validateAddMarket({ ...base, sigmaAtmPpm: base.sigmaMaxPpm + 1n }).join()).toMatch(/sigma outside/);
    expect(validateAddMarket({ ...base, maxHedgeStepLots: 0n }).join()).toMatch(/step/);
    expect(validateAddMarket({ ...base, symbol: "btc" }).join()).toMatch(/symbol/);
    expect(validateAddMarket({ ...base, tickSize: 0n }).join()).toMatch(/tick/);
  });

  it("every launch market builds a valid add_market against the snapshot", () => {
    for (const r of LAUNCH_MARKETS) {
      const p = saved.find((m) => m.symbol === r.symbol)!;
      expect(validateAddMarket(buildAddMarketValues(r, p, 10n, 1)), r.symbol).toEqual([]);
    }
  });
});
