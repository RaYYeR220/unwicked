import { describe, expect, it } from "vitest";
import { Side, type Market, type Series } from "@unwicked/sdk";
import { DemoError, DemoLimiter, pickDemoQuote, strikeIdxForLeverage, utcDay } from "../src/demo.js";
import { MemoryStore, SqliteStore } from "../src/store.js";

describe("demo", () => {
  it("demo_rate_limits", () => {
    const store = new MemoryStore();
    let now = Date.parse("2026-12-03T10:00:00Z");
    const lim = new DemoLimiter(store, 3, 40, () => now);
    for (let i = 0; i < 3; i++) lim.reserve("1.1.1.1");
    expect(() => lim.reserve("1.1.1.1")).toThrowError(/demo limit reached/);
    try { lim.reserve("1.1.1.1"); } catch (e) { expect((e as DemoError).status).toBe(429); }
    // other IPs are unaffected until the global cap: 3 used so far, 37 left
    for (let i = 0; i < 37; i++) lim.reserve(`10.0.0.${i}`);
    expect(() => lim.reserve("9.9.9.9")).toThrowError(/demo limit reached/);
    // a request that never sent anything gives its slot back
    lim.release("1.1.1.1");
    expect(() => lim.reserve("1.1.1.1")).not.toThrow();
    // the counters reset on the next UTC day
    now = Date.parse("2026-12-04T00:00:01Z");
    expect(() => lim.reserve("1.1.1.1")).not.toThrow();
  });

  it("counts per UTC day", () => {
    expect(utcDay(Date.parse("2026-12-03T23:59:59Z"))).toBe("2026-12-03");
    expect(utcDay(Date.parse("2026-12-04T00:00:00Z"))).toBe("2026-12-04");
  });

  it("sqlite store keeps the same limits", () => {
    const store = new SqliteStore(":memory:");
    const lim = new DemoLimiter(store, 2, 3, () => Date.parse("2026-12-03T00:00:00Z"));
    lim.reserve("a"); lim.reserve("a");
    expect(() => lim.reserve("a")).toThrow();
    lim.reserve("b");
    expect(() => lim.reserve("c")).toThrow(); // global cap of 3
    lim.release("b");
    expect(() => lim.reserve("c")).not.toThrow();
    store.close();
  });
});

// A BTC-like daily series at ref $50,000 with one used slot, 50 bp grid.
const FP = 1_000_000_000_000n;
const series = (usedIdx: number[]): Series =>
  ({
    market: "m", expiryTs: 2_000_000_000n, kind: 0, label: new Uint8Array(24), eventTs: 0n, eventVarPpm: 0n,
    refPrice: 50_000n * FP, saleCutoffSecs: 600n, status: 0,
    slots: Array.from({ length: 16 }, (_, i) => ({ idx: usedIdx[i] ?? 0, used: i < usedIdx.length, longQty: 1n, shortQty: 1n })),
    netDeltaFp: 0n, liabilityUsdc: 0n, stressUpUsdc: 0n, stressDownUsdc: 0n, cacheSlot: 0n, samplesSum: 0n,
    sampleCount: 0, lastSampleTs: 0n, settlePrice: 0n, spacingBps: 50, bump: 0,
  }) as Series;
const market = {
  vol: { sigmaAtmPpm: 600_000n, skewPutPpm: 250_000n, skewCallPpm: 150_000n }, maxLev: 20, spreadBps: 2000, minFeeBps: 5,
  fundingPpmPerHour: 0n, paramsTs: 1_999_999_000n, spacingBps: 50,
} as unknown as Market;
const config = { paused: false, paramsStaleSecs: 10_800n };
const base = { config, market, mark: 50_000n * FP, now: 1_999_999_100n, side: Side.Long, marginUsdc: 2_000_000n };

describe("pickDemoQuote", () => {
  it("takes the requested strike when it clears the minimum", () => {
    // 2 USDC at 20x is $40 notional: clears even the $25 new-slot rule
    const p = pickDemoQuote({ ...base, series: series([]), leverage: 20 });
    expect(p.usedExistingSlot).toBe(false);
    expect(p.quote.belowMinimum).toBe(false);
  });

  it("falls back to an existing slot when $2 cannot open a new one", () => {
    // 5x on a $2 margin is $10 notional: below the $25 new-slot minimum. A used slot near 5x takes it.
    const probe = series([]);
    const idx = strikeIdxForLeverage(probe, base.mark, Side.Long, 5);
    const s = series([idx]);
    const p = pickDemoQuote({ ...base, series: s, leverage: 5 });
    expect(p.usedExistingSlot).toBe(false); // the target strike already is a used slot
    expect(p.quote.strikeIdx).toBe(idx);
    // ask for 6x: its strike is new, the used slot (5x) is the nearest existing one
    const q = pickDemoQuote({ ...base, series: s, leverage: 6 });
    expect(q.usedExistingSlot).toBe(true);
    expect(q.quote.strikeIdx).toBe(idx);
    expect(q.quote.belowMinimum).toBe(false);
  });

  it("reports 'demo needs an existing strike' when no slot is usable", () => {
    expect(() => pickDemoQuote({ ...base, series: series([]), leverage: 5 })).toThrowError(/existing strike/);
  });

  it("finds the strike index at a leverage (21x is a valid strike, the program refuses the leverage)", () => {
    const s = series([]);
    const idx = strikeIdxForLeverage(s, base.mark, Side.Long, 21);
    expect(idx).toBeLessThan(0);
  });
});
