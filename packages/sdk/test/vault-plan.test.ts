import { describe, expect, it } from "vitest";
import {
  MEASURED_CU, BUDGET_CU, MAX_TX_CU, VaultBusyError, isVaultBusy, packUpdateBatches, planVaultRefresh, refreshNavCu,
  updateSeriesCu, cacheInfoOf, type SeriesCacheInfo, VAULT_IX_CU, ATA_CREATE_CU,
} from "../src/index.js";
import { ZERO, addr, makeMarket } from "./fixtures.js";

const SLOT = 1_000_000n;
const WINDOW = { mark: 50n, cache: 150n };
/** `n` live series spread 4 per market. */
function world(n: number) {
  const markets = Array.from({ length: Math.ceil(n / 4) }, (_, m) => ({
    address: addr(100 + m),
    market: makeMarket({ liveSeries: Array.from({ length: 4 }, (_, i) => (m * 4 + i < n ? addr(200 + m * 4 + i) : ZERO)) }),
  }));
  return { markets, series: Array.from({ length: n }, (_, i) => addr(200 + i)) };
}
const cache = (series: string, age: number, usedSlots: number): SeriesCacheInfo => ({ series: series as never, cacheSlot: SLOT - BigInt(age), usedSlots });

describe("compute budgets", () => {
  it("update_series for 16 used slots covers 711k with 30% headroom", () => {
    expect(updateSeriesCu(16)).toBeGreaterThanOrEqual(MEASURED_CU.updateSeries16 * 1.3);
    expect(updateSeriesCu(16)).toBeLessThanOrEqual(MAX_TX_CU);
  });
  it("update_series with one used slot keeps 30% headroom over the devnet measurement", () => {
    expect(updateSeriesCu(1)).toBeGreaterThanOrEqual(MEASURED_CU.updateSeries1 * 1.3);
  });
  it("scales with used slots and never exceeds the tx maximum", () => {
    expect(updateSeriesCu(0)).toBeLessThan(updateSeriesCu(1));
    expect(updateSeriesCu(8)).toBeLessThan(updateSeriesCu(16));
    expect(updateSeriesCu(1000)).toBeLessThanOrEqual(MAX_TX_CU);
  });
  it("every budget keeps 30% over its measured number", () => {
    expect(refreshNavCu(24)).toBeGreaterThanOrEqual(MEASURED_CU.refreshNav24 * 1.3);
    expect(refreshNavCu(0)).toBeGreaterThanOrEqual(MEASURED_CU.refreshNav0 * 1.3);
    // linear in between: every count keeps the headroom of its interpolated measurement
    for (let n = 0; n <= 24; n++) {
      const measured = MEASURED_CU.refreshNav0 + ((MEASURED_CU.refreshNav24 - MEASURED_CU.refreshNav0) * n) / 24;
      expect(refreshNavCu(n)).toBeGreaterThanOrEqual(measured * 1.3);
    }
    expect(BUDGET_CU.trade).toBeGreaterThanOrEqual(MEASURED_CU.buy * 1.3);
    expect(BUDGET_CU.trade).toBeGreaterThanOrEqual(MEASURED_CU.close * 1.3);
    expect(BUDGET_CU.hedge).toBeGreaterThanOrEqual(MEASURED_CU.hedge * 1.3);
    expect(BUDGET_CU.finalize).toBeGreaterThanOrEqual(MEASURED_CU.finalize16 * 1.3);
    expect(BUDGET_CU.refreshNav).toBeGreaterThanOrEqual(MEASURED_CU.refreshNav24 * 1.3);
  });
});

describe("planVaultRefresh", () => {
  const plan = (n: number, caches: SeriesCacheInfo[], extra = {}) => {
    const w = world(n);
    return { w, run: () => planVaultRefresh({ markets: w.markets, freshSlots: WINDOW, fresh: { currentSlot: SLOT, caches }, ...extra }) };
  };
  it("selects only caches that would be older than the window when the tx lands", () => {
    const w = world(4);
    const caches = [cache(w.series[0]!, 5, 4), cache(w.series[1]!, 36, 4), cache(w.series[2]!, 34, 4), cache(w.series[3]!, 60, 0)];
    const { run } = plan(4, caches);
    // landing margin 15: age + 15 > 50 is stale -> 36 (51) and 60 (75); 34 (49) is fresh
    expect(run().updates.map((u) => u.series)).toEqual([w.series[3], w.series[1]]); // oldest first
  });
  it("honours the landing margin", () => {
    const w = world(1);
    const caches = [cache(w.series[0]!, 30, 3)];
    expect(plan(1, caches).run().updates).toHaveLength(0);
    expect(plan(1, caches, { landingSlots: 25 }).run().updates).toHaveLength(1);
  });
  it("treats a series with no cache info as stale with all slots used", () => {
    const { run } = plan(1, []);
    const r = run();
    expect(r.updates).toEqual([{ market: addr(100), series: addr(200), usedSlots: 16 }]);
  });
  it("zero-used stale series cost little and many of them fit", () => {
    const w = world(24);
    const { run } = plan(24, w.series.map((s) => cache(s, 100, 0)));
    const r = run();
    expect(r.updates).toHaveLength(24);
    expect(r.computeUnits).toBeLessThan(MAX_TX_CU);
  });
  it("total limit covers update_series + refresh_nav + deposit and stays under 1.4M", () => {
    const w = world(24);
    const caches = w.series.map((s, i) => cache(s, i === 0 ? 100 : 1, 16));
    const r = plan(24, caches).run();
    expect(r.updates).toHaveLength(1);
    expect(r.computeUnits).toBeGreaterThan(updateSeriesCu(16) + refreshNavCu(24));
    expect(r.computeUnits).toBeLessThanOrEqual(MAX_TX_CU);
  });
  it("returns VaultBusy when the stale ones do not fit", () => {
    const w = world(24);
    const caches = w.series.map((s) => cache(s, 100, 16));
    const { run } = plan(24, caches);
    expect(run).toThrow(VaultBusyError);
    try { run(); } catch (e) {
      expect(isVaultBusy(e)).toBe(true);
      expect((e as Error).message).toMatch(/VaultBusy: caches refreshing, retry in a few seconds/);
      expect((e as VaultBusyError).stale).toBe(24);
    }
  });
  it("two full series are one too many for one transaction", () => {
    const w = world(24);
    const caches = w.series.map((s, i) => cache(s, i < 2 ? 100 : 1, 16));
    expect(plan(24, caches).run).toThrow(VaultBusyError);
  });
  it("a caller-set limit is the cap", () => {
    const w = world(2);
    const caches = w.series.map((s) => cache(s, 100, 10));
    expect(plan(2, caches, { maxCu: 300_000 }).run).toThrow(VaultBusyError);
  });
  it("cacheInfoOf counts used slots and reads emptiness from the quantities", () => {
    const slot = (used: boolean, longQty: bigint, shortQty: bigint) => ({ idx: 0, used, longQty, shortQty });
    const held = { cacheSlot: 7n, slots: [slot(true, 0n, 0n), slot(false, 0n, 0n), slot(true, 0n, 5n)] } as never;
    // a used slot at zero quantity does not count as a position
    const empty = { cacheSlot: 3n, slots: [slot(true, 0n, 0n), slot(false, 0n, 0n)] } as never;
    expect(cacheInfoOf(new Map([["x", held], ["y", empty]]))).toEqual([
      { series: "x", cacheSlot: 7n, usedSlots: 2, empty: false },
      { series: "y", cacheSlot: 3n, usedSlots: 1, empty: true },
    ]);
  });
  it("never updates an empty series, however stale; the series with positions still are", () => {
    const w = world(4);
    const caches = [
      { ...cache(w.series[0]!, 10_000, 0), empty: true },
      { ...cache(w.series[1]!, 10_000, 3), empty: true }, // used slots at zero quantity
      { ...cache(w.series[2]!, 100, 2), empty: false },
      cache(w.series[3]!, 100, 1), // no flag: treated as holding positions
    ];
    const r = plan(4, caches).run();
    expect(r.updates.map((u) => u.series)).toEqual([w.series[2], w.series[3]]);
    // only empty ones: no update prefix at all, whatever their age
    const idle = plan(4, w.series.map((s) => ({ ...cache(s, 1_000_000, 0), empty: true }))).run();
    expect(idle.updates).toEqual([]);
    expect(idle.computeUnits).toBe(refreshNavCu(4) + VAULT_IX_CU + ATA_CREATE_CU);
  });
});

describe("packUpdateBatches", () => {
  it("packs cheap series together and keeps expensive ones apart", () => {
    const items = [{ usedSlots: 16 }, { usedSlots: 0 }, { usedSlots: 0 }, { usedSlots: 0 }, { usedSlots: 0 }, { usedSlots: 0 }];
    const b = packUpdateBatches(items);
    expect(b.flat()).toHaveLength(6);
    for (const batch of b) {
      expect(batch.length).toBeLessThanOrEqual(4);
      expect(batch.reduce((a, x) => a + updateSeriesCu(x.usedSlots), 0)).toBeLessThanOrEqual(1_000_000);
    }
    expect(b[0]![0]!.usedSlots).toBe(16);
  });
});
