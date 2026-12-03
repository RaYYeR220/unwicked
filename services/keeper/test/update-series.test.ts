import { describe, expect, it, vi } from "vitest";
import { type Address, getAddressDecoder } from "@solana/kit";
import { MEASURED_CU, type Protocol, type Series, UNWICKED_PROGRAM_ID, updateSeriesCu } from "@unwicked/sdk";
import idl from "@unwicked/sdk/idl" with { type: "json" };
import { JobRunner, type Job, type JobContext, refreshNavJob, updateBatches, updateQueue, updateSeriesJob } from "../src/cranks.js";
import { EXTEND_CHUNK } from "../src/alt.js";
import { KEEPER_CU, KEEPER_MEASURED_CU } from "../src/ix.js";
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

describe("fixed-shape keeper transactions", () => {
  it("each compute limit keeps 30% over the units measured in LiteSVM", () => {
    expect(KEEPER_CU.createSeries).toBeGreaterThanOrEqual(KEEPER_MEASURED_CU.createSeries * 1.3);
    expect(KEEPER_CU.setRiskParams).toBeGreaterThanOrEqual(KEEPER_MEASURED_CU.setRiskParams * 1.3);
    expect(KEEPER_CU.lookupTableCreate).toBeGreaterThanOrEqual(KEEPER_MEASURED_CU.lookupTableCreate * 1.3);
    expect(KEEPER_CU.lookupTableExtend).toBeGreaterThanOrEqual(KEEPER_MEASURED_CU.lookupTableExtend20 * 1.3);
    // the extend was measured at the chunk size the keeper uses
    expect(EXTEND_CHUNK).toBe(20);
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
  it("batches keep every transaction under 1M CU and hold only series with positions", () => {
    const snap = snapshot([
      ...Array.from({ length: 16 }, () => ({ used: 0, qty: 0n })),
      { used: 16, qty: 5n },
      { used: 12, qty: 5n },
      { used: 4, qty: 5n },
      { used: 1, qty: 5n },
      { used: 2, qty: 5n },
    ]);
    const batches = updateBatches(updateQueue(snap));
    expect(batches.flat()).toHaveLength(5);
    for (const b of batches) {
      expect(b.length).toBeLessThanOrEqual(4);
      expect(b.reduce((a, s) => a + updateSeriesCu(s.usedSlots), 0)).toBeLessThanOrEqual(1_000_000);
    }
    expect(batches.flat().every((s) => s.hasPositions)).toBe(true);
  });
  it("emptiness is read from the quantities: used slots at zero quantity are empty", () => {
    const snap = snapshot([{ used: 3, qty: 0n }, { used: 1, qty: 1n }]);
    const q = updateQueue(snap);
    expect(q.map((x) => [x.series, x.hasPositions])).toEqual([
      [addr(11), true],
      [addr(10), false],
    ]);
    expect(updateBatches(q).flat().map((x) => x.series)).toEqual([addr(11)]);
  });
});

/** A fake job context: `simulate` answers per batch (by its instruction count), `send` records the limit. */
type Sim = { ok: boolean; errorName?: string; rpcError?: boolean; error?: string };
function jobCtx(snap: Snapshot, simulate: (n: number) => Sim = () => ({ ok: true })) {
  const sent: { limit: number; n: number }[] = [];
  const simulated: number[] = [];
  const limitOf = (ixs: { data?: Uint8Array }[]) => new DataView(ixs[0]!.data!.buffer, ixs[0]!.data!.byteOffset).getUint32(1, true);
  const ctx = {
    state: { refresh: async () => snap },
    keeper: { address: addr(99) },
    log: () => {},
    chain: {
      simulate: async (ixs: { data?: Uint8Array; accounts?: { address: Address }[] }[]) => {
        simulated.push(ixs.length - 1);
        return simulate(ixs.length - 1);
      },
      send: async (ixs: { data?: Uint8Array }[]) => {
        sent.push({ limit: limitOf(ixs), n: ixs.length - 1 });
        return { signature: "s" };
      },
    },
  } as unknown as JobContext;
  return { ctx, sent, simulated };
}

describe("update_series job", () => {
  it("sends each batch of series with positions with the sized compute limit, and never an empty one", async () => {
    const snap = snapshot([{ used: 16, qty: 5n }, { used: 0, qty: 0n }, { used: 2, qty: 0n }, { used: 1, qty: 3n }]);
    const { ctx, sent, simulated } = jobCtx(snap);
    const msg = await updateSeriesJob(10_000).run(ctx);
    expect(msg).toBe("updated 2/2 with positions, 2 empty left alone");
    const big = sent.find((s) => s.n === 1 && s.limit > 900_000);
    expect(big?.limit).toBe(updateSeriesCu(16));
    expect(sent.reduce((a, s) => a + s.n, 0)).toBe(2);
    expect(simulated).toHaveLength(sent.length);
  });
  it("only empty series: nothing simulated, nothing sent", async () => {
    const { ctx, sent, simulated } = jobCtx(snapshot([{ used: 0, qty: 0n }, { used: 4, qty: 0n }]));
    expect(await updateSeriesJob(10_000).run(ctx)).toBe("updated 0/0 with positions, 2 empty left alone");
    expect([sent, simulated]).toEqual([[], []]);
  });
  it("a failed simulation request is retried once, then counted as failed; never split into singles", async () => {
    const snap = snapshot([{ used: 1, qty: 5n }, { used: 1, qty: 5n }, { used: 1, qty: 5n }]);
    const { ctx, sent, simulated } = jobCtx(snap, () => ({ ok: false, rpcError: true, error: "simulation request failed: 429" }));
    const msg = await updateSeriesJob(10_000).run(ctx);
    expect(msg).toBe("updated 0/3 with positions, 0 empty left alone, 3 failed");
    expect(simulated).toEqual([3, 3]);
    expect(sent).toEqual([]);
    // a request that fails once and then answers goes through
    let n = 0;
    const second = jobCtx(snap, () => (n++ === 0 ? { ok: false, rpcError: true } : { ok: true }));
    expect(await updateSeriesJob(10_000).run(second.ctx)).toBe("updated 3/3 with positions, 0 empty left alone");
  });
  it("a batch that fails the simulation is retried one by one; the failing series is skipped unsent", async () => {
    const snap = snapshot([{ used: 1, qty: 5n }, { used: 1, qty: 5n }, { used: 1, qty: 5n }]);
    let singles = 0;
    // the batch of three fails; of the singles, the second fails
    const { ctx, sent } = jobCtx(snap, (n) => (n > 1 ? { ok: false } : { ok: ++singles !== 2, errorName: "MarkStale" }));
    const msg = await updateSeriesJob(10_000).run(ctx);
    expect(msg).toBe("updated 2/3 with positions, 0 empty left alone, 1 skipped (simulation)");
    expect(sent.map((s) => s.n)).toEqual([1, 1]);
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
    await vi.advanceTimersByTimeAsync(8_000);
    runner.stop();
    vi.useRealTimers();
    const gaps = starts.slice(1).map((t, i) => t - starts[i]!);
    expect(gaps.length).toBeGreaterThan(2);
    for (const g of gaps) expect(g).toBe(1_000);
  });
});

// ---------------------------------------------------------------- refresh_nav

const nameOf = (ix: { data?: Uint8Array | readonly number[] }) =>
  idl.instructions.find((i) => Buffer.from(ix.data!.slice(0, 8)).toString("hex") === Buffer.from(i.discriminator).toString("hex"))?.name;

/** A protocol whole enough for `refreshNavIx`: one market on the cross account. */
function navSnapshot(defs: { qty: bigint; cache: bigint }[]): Snapshot {
  const live = defs.map((_, i) => addr(10 + i));
  const market = { liveSeries: [...live, ...Array(4 - live.length).fill(ZERO)], isolatedSub: 0, phoenixMarket: addr(41) };
  const protocol = {
    config: { usdcMint: addr(40), cacheFreshSlots: 150n, markFreshSlots: 50n },
    markets: [{ address: addr(100), market }],
    phoenix: {
      program: addr(30), hawkeyeProgram: addr(31), globalConfig: addr(32), logAuthority: addr(33), perpAssetMap: addr(34),
      collateralMint: addr(35), globalVault: addr(36), withdrawQueue: addr(37), traderTail: [addr(38), addr(39)],
    },
  } as unknown as Protocol;
  return { at: Date.now(), protocol, series: defs.map((d, i) => ({ address: live[i]!, series: series(d.qty > 0n ? 1 : 0, d.qty, d.cache) })) };
}

function navCtx(snap: Snapshot, failFirstRefresh?: number) {
  const sent: string[][] = [];
  let refreshes = 0;
  const ctx = {
    state: { refresh: async () => snap },
    keeper: { address: addr(99) },
    log: () => {},
    lut: { ensure: async () => ({ table: addr(70), addresses: [], ready: true }) },
    chain: {
      rpc: { getSlot: () => ({ send: async () => 1_000n }) },
      simulate: async () => ({ ok: true }),
      send: vi.fn(async (ixs: { programAddress: string; data?: Uint8Array }[]) => {
        const names = ixs.filter((i) => i.programAddress === UNWICKED_PROGRAM_ID).map((i) => nameOf(i)!);
        sent.push(names);
        if (names.includes("refresh_nav") && refreshes++ === 0 && failFirstRefresh !== undefined) {
          throw Object.assign(new Error("simulation failed"), { context: { code: failFirstRefresh } });
        }
        return { signature: `sig-${sent.length}` };
      }),
    },
  } as unknown as JobContext;
  return { ctx, sent };
}

describe("refresh_nav job", () => {
  it("runs at a fixed rate", () => {
    expect(refreshNavJob(45_000).fixedRate).toBe(true);
  });
  it("carries update_series for a series with positions whose cache is too old, never for an empty one", async () => {
    // slot 1,000: the held series' cache lands 915 slots old; the empty one is older still
    const { ctx, sent } = navCtx(navSnapshot([{ qty: 5n, cache: 100n }, { qty: 0n, cache: 0n }, { qty: 5n, cache: 990n }]));
    expect(await refreshNavJob(45_000).run(ctx)).toMatch(/nav refreshed with 1 update_series in front/);
    expect(sent).toEqual([["update_series", "refresh_nav"]]);
  });
  it("fresh caches: refresh_nav alone", async () => {
    const { ctx, sent } = navCtx(navSnapshot([{ qty: 5n, cache: 990n }, { qty: 0n, cache: 0n }]));
    expect(await refreshNavJob(45_000).run(ctx)).toMatch(/^nav refreshed sig-1/);
    expect(sent).toEqual([["refresh_nav"]]);
  });
  it("on CacheStale it runs an update pass at once and tries again", async () => {
    const { ctx, sent } = navCtx(navSnapshot([{ qty: 5n, cache: 990n }, { qty: 0n, cache: 0n }]), 6012);
    expect(await refreshNavJob(45_000).run(ctx)).toMatch(/retried after an update pass/);
    expect(sent).toEqual([["refresh_nav"], ["update_series"], ["refresh_nav"]]);
  });
  it("any other refusal is not retried", async () => {
    const { ctx, sent } = navCtx(navSnapshot([{ qty: 5n, cache: 990n }]), 6001);
    await expect(refreshNavJob(45_000).run(ctx)).rejects.toThrow(/simulation failed/);
    expect(sent).toHaveLength(1);
  });
});
