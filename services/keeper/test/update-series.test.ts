import { describe, expect, it, vi } from "vitest";
import { type Address, getAddressDecoder } from "@solana/kit";
import { MEASURED_CU, type Protocol, type Series, updateSeriesCu } from "@unwicked/sdk";
import { JobRunner, type Job, type JobContext, updateBatches, updateQueue, updateSeriesJob } from "../src/cranks.js";
import type { Snapshot } from "../src/state.js";

const dec = getAddressDecoder();
const addr = (n: number): Address => {
  const b = new Uint8Array(32);
  b[0] = n;
  b[31] = 7;
  return dec.decode(b);
};
const ZERO = "11111111111111111111111111111111" as Address;

const slots = (used: number, qty = 0n) =>
  Array.from({ length: 16 }, (_, i) => ({ idx: i, used: i < used, longQty: i < used ? qty : 0n, shortQty: 0n }));
const series = (used: number, qty: bigint, cacheSlot: bigint) => ({ slots: slots(used, qty), cacheSlot }) as unknown as Series;

function snapshot(defs: { used: number; qty: bigint; cache?: bigint }[]): Snapshot {
  const markets = Array.from({ length: Math.ceil(defs.length / 4) }, (_, m) => ({
    address: addr(100 + m),
    market: { liveSeries: Array.from({ length: 4 }, (_, i) => (defs[m * 4 + i] ? addr(10 + m * 4 + i) : ZERO)) },
  }));
  return {
    at: Date.now(),
    protocol: { markets, phoenix: { perpAssetMap: addr(1), globalConfig: addr(2) } } as unknown as Protocol,
    series: defs.map((d, i) => ({ address: addr(10 + i), series: series(d.used, d.qty, d.cache ?? 0n) })),
  };
}

describe("update_series compute limit", () => {
  it("the budget for 16 used slots is at least 711k x 1.3", () => {
    expect(updateSeriesCu(16)).toBeGreaterThanOrEqual(MEASURED_CU.updateSeries16 * 1.3);
    expect(updateSeriesCu(16)).toBeLessThanOrEqual(1_400_000);
  });
  it("is nowhere near the old flat 400k at 16 slots, and still cheap for an empty series", () => {
    expect(updateSeriesCu(16)).toBeGreaterThan(400_000);
    expect(updateSeriesCu(0)).toBeLessThan(100_000);
  });
});

describe("update queue", () => {
  it("series with positions come first, then more slots, then older cache", () => {
    const snap = snapshot([
      { used: 0, qty: 0n },
      { used: 3, qty: 0n, cache: 5n },
      { used: 2, qty: 10n, cache: 9n },
      { used: 16, qty: 10n },
    ]);
    expect(updateQueue(snap).map((q) => q.series)).toEqual([addr(13), addr(12), addr(11), addr(10)]);
  });
  it("a series missing from the snapshot is assumed to have every slot used", () => {
    const snap = snapshot([{ used: 1, qty: 1n }]);
    snap.series = [];
    expect(updateQueue(snap)[0]).toMatchObject({ usedSlots: 16, hasPositions: true });
  });
  it("batches keep every transaction under 1M CU and put positions first", () => {
    const snap = snapshot([
      ...Array.from({ length: 16 }, () => ({ used: 0, qty: 0n })),
      { used: 16, qty: 5n },
      { used: 12, qty: 5n },
      { used: 4, qty: 5n },
    ]);
    const batches = updateBatches(updateQueue(snap));
    expect(batches.flat()).toHaveLength(19);
    for (const b of batches) {
      expect(b.length).toBeLessThanOrEqual(4);
      expect(b.reduce((a, s) => a + updateSeriesCu(s.usedSlots), 0)).toBeLessThanOrEqual(1_000_000);
    }
    expect(batches[0]!.every((s) => s.hasPositions)).toBe(true);
  });
});

describe("update_series job", () => {
  it("sends each batch with the sized compute limit", async () => {
    const snap = snapshot([{ used: 16, qty: 5n }, { used: 0, qty: 0n }, { used: 0, qty: 0n }]);
    const sent: { limit: number; n: number }[] = [];
    const ctx = {
      state: { refresh: async () => snap },
      keeper: {},
      log: () => {},
      chain: {
        send: async (ixs: { data?: Uint8Array }[]) => {
          const limit = new DataView(ixs[0]!.data!.buffer, ixs[0]!.data!.byteOffset).getUint32(1, true);
          sent.push({ limit, n: ixs.length - 1 });
          return { signature: "s" };
        },
      },
    } as unknown as JobContext;
    const msg = await updateSeriesJob(10_000).run(ctx);
    expect(msg).toBe("updated 3/3");
    const big = sent.find((s) => s.n === 1 && s.limit > 900_000);
    expect(big?.limit).toBe(updateSeriesCu(16));
    expect(sent.reduce((a, s) => a + s.n, 0)).toBe(3);
  });
});

describe("fixed rate scheduling", () => {
  it("starts the next run intervalMs after the previous one started", async () => {
    vi.useFakeTimers();
    const starts: number[] = [];
    const job: Job = {
      name: "j", intervalMs: 1_000, enabled: true, fixedRate: true,
      async run() { starts.push(Date.now()); await new Promise((r) => setTimeout(r, 400)); },
    };
    const runner = new JobRunner([job], { log: () => {} } as unknown as JobContext);
    runner.start();
    await vi.advanceTimersByTimeAsync(5_000);
    runner.stop();
    vi.useRealTimers();
    const gaps = starts.slice(1).map((t, i) => t - starts[i]!);
    expect(gaps.length).toBeGreaterThan(2);
    for (const g of gaps) expect(g).toBe(1_000);
  });
});
