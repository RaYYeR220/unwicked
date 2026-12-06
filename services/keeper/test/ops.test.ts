import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Address, getAddressDecoder } from "@solana/kit";
import { UNWICKED_PROGRAM_ID, type Protocol, type Series } from "@unwicked/sdk";
import idl from "@unwicked/sdk/idl" with { type: "json" };
import type { JobContext } from "../src/cranks.js";
import { MemoryStore } from "../src/store.js";
import { mirrorData } from "./mirror-fixture.js";
import { HedgeGate, collateralJob, hedgeJob, hedgeMarket, isBandRefusal, needsHedge, settleJob, sweepJob, syncHedgeJob } from "../src/ops-jobs.js";
import { ClockSkew, SettleTracker } from "../src/settlement.js";

const dec = getAddressDecoder();
const addr = (n: number): Address => {
  const b = new Uint8Array(32);
  b[0] = n;
  b[31] = 9;
  return dec.decode(b);
};
const ZERO = "11111111111111111111111111111111" as Address;
const disc = (name: string) => Buffer.from(idl.instructions.find((i) => i.name === name)!.discriminator).toString("hex");
const nameOf = (ix: { data?: Uint8Array | readonly number[] }) =>
  idl.instructions.find((i) => Buffer.from(ix.data!.slice(0, 8)).toString("hex") === Buffer.from(i.discriminator).toString("hex"))?.name;

const E = 1_800_000_000;
const MARKET = addr(2);
const SERIES = addr(60);
const config = { paused: false, markFreshSlots: 50n, cacheFreshSlots: 150n, usdcMint: addr(13), totalLiveSeries: 1, paramsStaleSecs: 10_800n } as unknown as Protocol["config"];
const market = (live: Address[], hedgeBaseLots = 0n) =>
  ({ symbol: new Uint8Array(16), phoenixMarket: addr(1), assetIndex: 0, isolatedSub: 0, hedgeBaseLots, liveSeries: [...live, ...Array(4 - live.length).fill(ZERO)] }) as unknown as Protocol["markets"][number]["market"];
const phoenix = {
  program: addr(30), hawkeyeProgram: addr(31), globalConfig: addr(32), logAuthority: addr(33), perpAssetMap: addr(34), collateralMint: addr(35),
  globalVault: addr(36), withdrawQueue: addr(37), traderTail: [addr(38), addr(39)],
};
const protocol = (live: Address[], hedgeBaseLots = 0n, pendingWithdraw = 0n): Protocol => ({
  config: { ...config }, vault: { usdc: addr(20), pendingPayouts: 0n, pendingPhoenixWithdrawUsdc: pendingWithdraw } as unknown as Protocol["vault"],
  markets: [{ address: MARKET, market: market(live, hedgeBaseLots) }], phoenix,
});
const bandError = () => Object.assign(new Error("simulation failed"), { context: { code: 6023 } });

const seriesAt = (over: Partial<Series> = {}): Series =>
  ({
    market: MARKET, expiryTs: BigInt(E), status: 0, sampleCount: 0, lastSampleBucket: 0n, lastSampleMarkSlot: 0n, cacheSlot: 2_000n, slots: [{ idx: 0, used: true, longQty: 1n, shortQty: 0n }], ...over,
  }) as unknown as Series;

interface Fake {
  ctx: JobContext;
  sent: { name: string | undefined; opts: unknown }[];
  send: ReturnType<typeof vi.fn>;
  /** Simulations by instruction name; succeeds unless a test says otherwise. */
  simulate: ReturnType<typeof vi.fn>;
  simulated: (string | undefined)[];
  state: { protocol: Protocol; series: { address: Address; series: Series }[] };
}

function fake(init: { protocol: Protocol; series?: Series[]; markSlot?: bigint; slot?: bigint; sendImpl?: (name: string | undefined) => void }): Fake {
  const state = { protocol: init.protocol, series: (init.series ?? []).map((s) => ({ address: SERIES, series: s })) };
  const sent: Fake["sent"] = [];
  const send = vi.fn(async (ixs: { programAddress: string; data?: Uint8Array }[], _payer: unknown, opts: unknown) => {
    const ix = ixs.find((i) => i.programAddress === UNWICKED_PROGRAM_ID)!;
    const name = nameOf(ix);
    sent.push({ name, opts });
    init.sendImpl?.(name);
    return { signature: `sig-${sent.length}`, ok: true };
  });
  const simulated: (string | undefined)[] = [];
  const simulate = vi.fn(async (ixs: { programAddress: string; data?: Uint8Array }[]) => {
    // our instructions in order, joined: "hedge", or "update_series+hedge" with a prefix
    simulated.push(ixs.filter((i) => i.programAddress === UNWICKED_PROGRAM_ID).map(nameOf).join("+"));
    return { ok: true } as { ok: boolean; errorName?: string; error?: string };
  });
  const markSlot = init.markSlot ?? 2_000n;
  const chain = {
    send,
    simulate,
    loadSeries: async () => state.series,
    rpc: {
      getSlot: () => ({ send: async () => init.slot ?? 2_010n }),
      getBlockTime: () => ({ send: async () => null }),
      getAccountInfo: () => ({ send: async () => ({ value: { data: [Buffer.from(new BigUint64Array([markSlot]).buffer).toString("base64"), "base64"] } }) }),
      getTokenAccountBalance: () => ({ send: async () => ({ value: { amount: "0" } }) }),
    },
  };
  const ctx = {
    cfg: { network: "mainnet" },
    chain,
    state: { refresh: async () => ({ at: Date.now(), protocol: state.protocol, series: state.series }), oracle: new Map() },
    lut: { ensure: async () => ({ table: addr(70), addresses: [], ready: false }) },
    keeper: { address: addr(12) },
    hedgeGate: new HedgeGate(1_500),
    clock: new ClockSkew(),
    settle: new SettleTracker(),
    log: () => {},
  } as unknown as JobContext;
  return { ctx, sent, send, simulate, simulated, state };
}

const bandSim = { ok: false, errorCode: 6023, errorName: "HedgeBandNotExceeded" };
const emptySeries = (over: Partial<Series> = {}) => seriesAt({ slots: [{ idx: 0, used: false, longQty: 0n, shortQty: 0n }], ...over } as Partial<Series>);

describe("HedgeGate", () => {
  it("never allows two sends for a market within a slot, or concurrently", () => {
    let t = 10_000;
    const g = new HedgeGate(1_500, () => t);
    expect(g.tryAcquire("m")).toBe(true);
    expect(g.tryAcquire("m")).toBe(false); // in flight
    g.release("m");
    t += 400; // one slot later
    expect(g.tryAcquire("m")).toBe(false);
    t += 1_200;
    expect(g.tryAcquire("m")).toBe(true);
    expect(g.tryAcquire("other")).toBe(true); // other markets are independent
  });
});

describe("hedge job", () => {
  it("band refusal is recognised only for HedgeBandNotExceeded", () => {
    expect(isBandRefusal(bandError())).toBe(true);
    expect(isBandRefusal(Object.assign(new Error("x"), { context: { code: 6013 } }))).toBe(false);
    expect(isBandRefusal(new Error("boom"))).toBe(false);
  });

  it("simulates first: a gap inside the band is quiet and sends nothing", async () => {
    const f = fake({ protocol: protocol([SERIES]) });
    f.simulate.mockResolvedValueOnce(bandSim);
    const logs: string[] = [];
    (f.ctx as { log: (m: string) => void }).log = (m) => logs.push(m);
    const msg = await hedgeJob(20_000).run(f.ctx);
    expect(msg).toMatch(/in band 1/);
    expect(msg).toMatch(/failed 0/);
    expect(logs).toEqual([]);
    expect(f.simulate).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("sends only when the simulation succeeds", async () => {
    const f = fake({ protocol: protocol([SERIES]) });
    expect(await hedgeJob(20_000).run(f.ctx)).toMatch(/sent 1/);
    expect(f.simulated).toEqual(["hedge"]);
    expect(f.sent.map((s) => s.name)).toEqual(["hedge"]);
  });

  it("a simulation failing for another reason is counted and nothing is sent", async () => {
    const f = fake({ protocol: protocol([SERIES]) });
    f.simulate.mockResolvedValueOnce({ ok: false, errorCode: 6012, errorName: "CacheStale" });
    const logs: string[] = [];
    (f.ctx as { log: (m: string) => void }).log = (m) => logs.push(m);
    expect(await hedgeJob(20_000).run(f.ctx)).toMatch(/failed 1/);
    expect(logs[0]).toMatch(/CacheStale/);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("a send that is refused for the band after a passing simulation is still quiet", async () => {
    const f = fake({ protocol: protocol([SERIES]) });
    f.send.mockRejectedValueOnce(bandError());
    expect(await hedgeJob(20_000).run(f.ctx)).toMatch(/in band 1/);
  });

  it("only empty live series and no hedge: idle, not even simulated", async () => {
    const f = fake({ protocol: protocol([SERIES]), series: [emptySeries()] });
    expect(needsHedge(f.state.protocol.markets[0]!, f.state)).toBe(false);
    expect(await hedgeMarket(f.ctx, MARKET)).toBe("idle");
    expect(f.simulate).not.toHaveBeenCalled();
    // a hedge left over from closed positions is still steered (to 0)
    const g = fake({ protocol: protocol([SERIES], 40n), series: [emptySeries()] });
    expect(await hedgeMarket(g.ctx, MARKET)).toBe("sent");
    // one unit in the series and it needs hedging
    const h = fake({ protocol: protocol([SERIES]), series: [emptySeries({ slots: [{ idx: 3, used: true, longQty: 0n, shortQty: 1n }] } as Partial<Series>)] });
    expect(needsHedge(h.state.protocol.markets[0]!, h.state)).toBe(true);
  });

  it("other errors are logged and counted, and a second pass inside the same slot is gated", async () => {
    const f = fake({ protocol: protocol([SERIES]) });
    f.send.mockRejectedValueOnce(new Error("rpc down"));
    const logs: string[] = [];
    (f.ctx as { log: (m: string) => void }).log = (m) => logs.push(m);
    expect(await hedgeJob(20_000).run(f.ctx)).toMatch(/failed 1/);
    expect(logs[0]).toMatch(/rpc down/);
    expect(await hedgeMarket(f.ctx, MARKET)).toBe("gated"); // released just now: still inside the gap
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("a market with no live series and no hedge is left alone", async () => {
    const f = fake({ protocol: protocol([], 0n) });
    expect(await hedgeMarket(f.ctx, MARKET)).toBe("idle");
    expect(f.send).not.toHaveBeenCalled();
    const g = fake({ protocol: protocol([], 5n) }); // a position left over: still hedged (unwound)
    expect(await hedgeMarket(g.ctx, MARKET)).toBe("sent");
  });
});

describe("hedge update prefix", () => {
  it("puts update_series in front for the market's series with positions whose cache is too old, never an empty one", async () => {
    const held = addr(61);
    const idle = addr(62);
    const f = fake({ protocol: protocol([held, idle]), slot: 2_010n });
    f.state.series = [
      { address: held, series: seriesAt({ cacheSlot: 1_000n }) }, // 1,025 slots old when it lands
      { address: idle, series: emptySeries({ cacheSlot: 0n }) }, // older still, but empty
    ];
    expect(await hedgeMarket(f.ctx, MARKET)).toBe("sent");
    expect(f.simulated).toEqual(["update_series+hedge"]);
    const [ixs] = f.send.mock.calls[0] as unknown as [{ programAddress: string; data?: Uint8Array; accounts?: { address: string }[] }[]];
    const ours = ixs.filter((i) => i.programAddress === UNWICKED_PROGRAM_ID);
    expect(ours.map(nameOf)).toEqual(["update_series", "hedge"]);
    expect(ours[0]!.accounts!.some((a) => a.address === held)).toBe(true);
    // fresh caches: the hedge alone
    const g = fake({ protocol: protocol([held]), slot: 2_010n, series: [] });
    g.state.series = [{ address: held, series: seriesAt({ cacheSlot: 2_000n }) }];
    expect(await hedgeMarket(g.ctx, MARKET)).toBe("sent");
    expect(g.simulated).toEqual(["hedge"]);
  });
});

describe("sync_hedge job", () => {
  it("syncs only markets with a recorded hedge", async () => {
    const f = fake({ protocol: protocol([SERIES], 0n) });
    expect(await syncHedgeJob(300_000).run(f.ctx)).toBe("no recorded hedge, 1 flat markets skipped");
    expect(f.send).not.toHaveBeenCalled();
    const g = fake({ protocol: protocol([SERIES], -12n) });
    expect(await syncHedgeJob(300_000).run(g.ctx)).toBe("synced 1/1");
    expect(g.sent.map((s) => s.name)).toEqual(["sync_hedge"]);
  });
});

describe("sweep job", () => {
  it("sweeps only when the hedger holds something", async () => {
    const f = fake({ protocol: protocol([]) });
    expect(await sweepJob(300_000).run(f.ctx)).toBe("nothing to sweep");
    (f.ctx.chain as any).rpc.getTokenAccountBalance = () => ({ send: async () => ({ value: { amount: "1500000" } }) });
    expect(await sweepJob(300_000).run(f.ctx)).toMatch(/swept collateral 1500000/);
    expect(f.sent.map((s) => s.name)).toEqual(["sweep_collateral"]);
  });
});

describe("settle job", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const setNow = (secsAfterExpiry: number) => vi.setSystemTime((E + secsAfterExpiry) * 1000);

  it("is idle before any series is close to expiry", async () => {
    setNow(-600);
    const f = fake({ protocol: protocol([SERIES]), series: [seriesAt()] });
    expect(await settleJob(1_000).run(f.ctx)).toBe("idle");
    expect(f.send).not.toHaveBeenCalled();
  });

  it("records a sample at the start of a bucket, once per bucket, and never twice for the same one", async () => {
    setNow(20.6); // bucket 1, 0.6 s in
    const f = fake({ protocol: protocol([SERIES]), series: [seriesAt({ status: 1, sampleCount: 1, lastSampleBucket: 0n, lastSampleMarkSlot: 1_500n })] });
    await settleJob(1_000).run(f.ctx);
    await f.ctx.settle.drain();
    expect(f.sent.map((s) => s.name)).toEqual(["record_sample"]);
    // the chain now shows bucket 1 as sampled: the next tick in the same bucket sends nothing
    f.state.series = [{ address: SERIES, series: seriesAt({ status: 1, sampleCount: 2, lastSampleBucket: 1n, lastSampleMarkSlot: 2_000n }) }];
    setNow(21.6);
    await settleJob(1_000).run(f.ctx);
    await f.ctx.settle.drain();
    expect(f.sent).toHaveLength(1);
  });

  it("does not send while the mark slot has not advanced, and retries when it has", async () => {
    setNow(20.6);
    const s = seriesAt({ status: 1, sampleCount: 1, lastSampleBucket: 0n, lastSampleMarkSlot: 2_000n });
    const f = fake({ protocol: protocol([SERIES]), series: [s], markSlot: 2_000n });
    expect(await settleJob(1_000).run(f.ctx)).toMatch(/mark not-advanced/);
    await f.ctx.settle.drain();
    expect(f.send).not.toHaveBeenCalled();
    (f.ctx.chain as any).rpc.getAccountInfo = () => ({ send: async () => ({ value: { data: [Buffer.from(new BigUint64Array([2_005n]).buffer).toString("base64"), "base64"] } }) });
    setNow(22.6);
    await settleJob(1_000).run(f.ctx);
    await f.ctx.settle.drain();
    expect(f.sent.map((x) => x.name)).toEqual(["record_sample"]);
  });

  it("finalizes after +300 s with enough samples, then rebuilds the live sets and hedges the market", async () => {
    setNow(302);
    const f = fake({ protocol: protocol([SERIES]), series: [seriesAt({ status: 1, sampleCount: 15, lastSampleBucket: 14n, lastSampleMarkSlot: 1_900n })] });
    f.send.mockImplementation(async (ixs: any[]) => {
      const name = nameOf(ixs.find((i) => i.programAddress === UNWICKED_PROGRAM_ID));
      f.sent.push({ name, opts: undefined });
      if (name === "finalize_settlement") {
        // the finalize empties the market's live set; the refreshed snapshot shows it
        f.state.protocol = protocol([], 7n);
        f.state.series = [];
      }
      return { signature: `sig-${f.sent.length}`, ok: true };
    });
    await settleJob(1_000).run(f.ctx);
    await f.ctx.settle.drain();
    expect(f.sent.map((s) => s.name)).toEqual(["finalize_settlement", "hedge"]);
    // housekeeping ran once: the next tick (series gone from the live set) sends nothing more
    setNow(303);
    await settleJob(1_000).run(f.ctx);
    await f.ctx.settle.drain();
    expect(f.sent).toHaveLength(2);
  });

  it("an already-settled error from the finalize still triggers the rebuild + hedge", async () => {
    setNow(302);
    const f = fake({ protocol: protocol([SERIES]), series: [seriesAt({ status: 1, sampleCount: 15, lastSampleBucket: 14n })] });
    f.send.mockImplementation(async (ixs: any[]) => {
      const name = nameOf(ixs.find((i) => i.programAddress === UNWICKED_PROGRAM_ID));
      f.sent.push({ name, opts: undefined });
      if (name === "finalize_settlement") throw Object.assign(new Error("simulation failed"), { context: { code: 6019 } });
      return { signature: "s", ok: true };
    });
    await settleJob(1_000).run(f.ctx);
    await f.ctx.settle.drain();
    expect(f.sent.map((s) => s.name)).toEqual(["finalize_settlement", "hedge"]);
  });

  it("finalizes an empty series right after the expiry, without a single sample", async () => {
    setNow(0.5); // the chain clock is past the expiry, but inside the margin
    const f = fake({ protocol: protocol([SERIES]), series: [emptySeries()] });
    f.send.mockImplementation(async (ixs: any[]) => {
      const name = nameOf(ixs.find((i) => i.programAddress === UNWICKED_PROGRAM_ID));
      f.sent.push({ name, opts: undefined });
      if (name === "finalize_settlement") {
        f.state.protocol = protocol([]);
        f.state.series = [];
      }
      return { signature: `sig-${f.sent.length}`, ok: true };
    });
    await settleJob(1_000).run(f.ctx);
    await f.ctx.settle.drain();
    expect(f.send).not.toHaveBeenCalled();
    setNow(1.6);
    expect(await settleJob(1_000).run(f.ctx)).toMatch(/finalized/);
    await f.ctx.settle.drain();
    // no sample, no keep-warm update; the market is left with nothing to hedge
    expect(f.sent.map((s) => s.name)).toEqual(["finalize_settlement"]);
  });

  it("an empty series is finalized while paused; a series with positions waits", async () => {
    setNow(30);
    const p = protocol([SERIES]);
    (p.config as { paused: boolean }).paused = true;
    const f = fake({ protocol: p, series: [emptySeries()] });
    expect(await settleJob(1_000).run(f.ctx)).toMatch(/finalized/);
    expect(f.sent.map((s) => s.name)).toEqual(["finalize_settlement"]);
    const g = fake({ protocol: p, series: [seriesAt({ status: 1, sampleCount: 1 })] });
    expect(await settleJob(1_000).run(g.ctx)).toMatch(/paused/);
    expect(g.send).not.toHaveBeenCalled();
    // a series with positions waits even when its samples are complete
    setNow(302);
    const h = fake({ protocol: p, series: [seriesAt({ status: 1, sampleCount: 15, lastSampleBucket: 14n, lastSampleMarkSlot: 1_900n })] });
    expect(await settleJob(1_000).run(h.ctx)).toMatch(/paused/);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("does nothing while the protocol is paused", async () => {
    setNow(20.6);
    const p = protocol([SERIES]);
    (p.config as { paused: boolean }).paused = true;
    const f = fake({ protocol: p, series: [seriesAt({ status: 1, sampleCount: 1 })] });
    expect(await settleJob(1_000).run(f.ctx)).toMatch(/paused/);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("keeps an expired series' cache warm with update_series, after the sample", async () => {
    setNow(20.6);
    const f = fake({ protocol: protocol([SERIES]), slot: 2_030n, series: [seriesAt({ status: 1, sampleCount: 1, lastSampleBucket: 0n, lastSampleMarkSlot: 1_500n, cacheSlot: 1_000n })] });
    const msg = await settleJob(1_000).run(f.ctx);
    await f.ctx.settle.drain();
    expect(f.sent.map((s) => s.name), String(msg)).toEqual(["record_sample", "update_series"]);
    void disc;
  });

  it("a series that leaves the live set (finalized by someone else) triggers the rebuild + hedge once", async () => {
    setNow(250);
    const f = fake({ protocol: protocol([SERIES]), series: [seriesAt({ status: 1, sampleCount: 12, lastSampleBucket: 11n, lastSampleMarkSlot: 1_900n })] });
    await settleJob(1_000).run(f.ctx);
    await f.ctx.settle.drain();
    f.sent.length = 0;
    // another keeper finalizes: the market's live set is empty on the next snapshot
    f.state.protocol = protocol([], 7n);
    f.state.series = [];
    setNow(251);
    expect(await settleJob(1_000).run(f.ctx)).toBe("idle");
    expect(f.sent.map((s) => s.name)).toEqual(["hedge"]);
    setNow(252);
    await settleJob(1_000).run(f.ctx);
    expect(f.sent).toHaveLength(1);
  });

  it("SampleTooSoon does not use up a bucket attempt, and the sample send does not block the tick", async () => {
    setNow(20.6);
    const f = fake({ protocol: protocol([SERIES]), series: [seriesAt({ status: 1, sampleCount: 1, lastSampleBucket: 0n, lastSampleMarkSlot: 1_500n })] });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    f.send.mockImplementation(async () => {
      await gate;
      throw Object.assign(new Error("simulation failed"), { context: { code: 6017 } });
    });
    const t0 = await settleJob(1_000).run(f.ctx); // returns while the send is still pending
    expect(String(t0)).toMatch(/sampling bucket 1/);
    // the next tick sees it in flight and does not send again
    setNow(21.6);
    expect(await settleJob(1_000).run(f.ctx)).toMatch(/still in flight/);
    release();
    await f.ctx.settle.drain();
    // four attempts per bucket are allowed; the refused one was given back, so all four are still available
    for (let k = 0; k < 4; k++) {
      setNow(22 + k * 0.1);
      const m = await settleJob(1_000).run(f.ctx);
      await f.ctx.settle.drain();
      expect(String(m), `try ${k}`).toMatch(/sampling bucket 1/);
    }
  });
});

describe("collateral job wiring", () => {
  it("top-up lands at target, a later liquidity shortfall is a warning in the job status and moves nothing", async () => {
    const f = fake({ protocol: protocol([]) });
    const ctx = f.ctx as any;
    ctx.store = new MemoryStore();
    ctx.store.setKv("collateral.topups", "[{\"sub\":0,\"atMs\":1,\"amount\":\"5\"}]"); // an old record is ignored
    let states = [{ sub: 0, equityUsdc: 1_000_000_000n, marginUsedUsdc: 700_000_000n }];
    ctx.rest = { traderStates: async () => ({ states, errors: [] }), markFp: async () => 0n };
    let vault = 700_000_000n;
    ctx.chain.rpc.getTokenAccountBalance = () => ({ send: async () => ({ value: { amount: vault.toString() } }) });
    await collateralJob(60_000).run(ctx);
    expect(f.sent.map((s) => s.name)).toEqual(["move_collateral"]);

    // next cycle: idle 100 < need (pending 90 + 20), the sub sits at target: nothing sent, warning surfaced
    vault = 100_000_000n;
    (f.state.protocol.vault as { pendingPayouts: bigint }).pendingPayouts = 90_000_000n;
    states = [{ sub: 0, equityUsdc: 1_555_555_556n, marginUsedUsdc: 700_000_000n }];
    f.sent.length = 0;
    const logs: string[] = [];
    ctx.log = (m: string) => logs.push(m);
    const msg = await collateralJob(60_000).run(ctx);
    expect(f.sent).toEqual([]);
    expect(String(msg)).toMatch(/WARNING liquidity shortfall: keeper cannot free funds without breaching margin target/);
    expect(logs.join("\n")).toMatch(/WARNING liquidity shortfall/);
  });
});

describe("background sample failures", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const E2 = 1_800_000_000;
  it("counts a non-SampleTooSoon failure in the job health, but not a timing refusal", async () => {
    vi.setSystemTime((E2 + 20.6) * 1000);
    const f = fake({ protocol: protocol([SERIES]), series: [seriesAt({ status: 1, sampleCount: 1, lastSampleBucket: 0n, lastSampleMarkSlot: 1_500n })] });
    const noted: string[] = [];
    (f.ctx as any).noteFailure = (job: string, msg: string) => noted.push(`${job}: ${msg}`);
    f.send.mockRejectedValueOnce(new Error("rpc exploded"));
    await settleJob(1_000).run(f.ctx);
    await f.ctx.settle.drain();
    expect(noted).toHaveLength(1);
    expect(noted[0]).toMatch(/^settle: .*rpc exploded/);
    f.send.mockRejectedValueOnce(Object.assign(new Error("too soon"), { context: { code: 6017 } }));
    vi.setSystemTime((E2 + 21.6) * 1000);
    await settleJob(1_000).run(f.ctx);
    await f.ctx.settle.drain();
    expect(noted).toHaveLength(1);
  });
});

describe("settle job on devnet", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const setNow = (secsAfterExpiry: number) => vi.setSystemTime((E + secsAfterExpiry) * 1000);
  const devnetCtx = (f: Fake, postedSlot: bigint) => {
    (f.ctx as { cfg: unknown }).cfg = { network: "devnet" };
    const row = { assetIndex: 0, symbol: "BTC", market: addr(1), ticks: 1_000n, source: 5n, posted: postedSlot };
    (f.ctx.chain as any).rpc.getAccountInfo = () => ({
      send: async () => ({ context: { slot: 1n }, value: { data: [Buffer.from(mirrorData([row], addr(12))).toString("base64"), "base64"] } }),
    });
  };

  it("takes the sample's mark slot from the mirror entry's devnet posted slot", async () => {
    setNow(20.6);
    const s = seriesAt({ status: 1, sampleCount: 1, lastSampleBucket: 0n, lastSampleMarkSlot: 2_000n });
    const f = fake({ protocol: protocol([SERIES]), series: [s] });
    devnetCtx(f, 2_000n); // not newer than the last sample's
    expect(await settleJob(1_000).run(f.ctx)).toMatch(/mark not-advanced/);
    await f.ctx.settle.drain();
    expect(f.send).not.toHaveBeenCalled();
    devnetCtx(f, 2_005n); // the relay posted again
    setNow(22.6);
    await settleJob(1_000).run(f.ctx);
    await f.ctx.settle.drain();
    expect(f.sent.map((x) => x.name)).toEqual(["record_sample"]);
  });

  it("an asset with no mirror entry has mark slot 0: no sample is sent", async () => {
    setNow(20.6);
    const f = fake({ protocol: protocol([SERIES]), series: [seriesAt({ status: 1, sampleCount: 1, lastSampleBucket: 0n, lastSampleMarkSlot: 1_500n })] });
    (f.ctx as { cfg: unknown }).cfg = { network: "devnet" };
    (f.ctx.chain as any).rpc.getAccountInfo = () => ({
      send: async () => ({ context: { slot: 1n }, value: { data: [Buffer.from(mirrorData([], addr(12))).toString("base64"), "base64"] } }),
    });
    await settleJob(1_000).run(f.ctx);
    await f.ctx.settle.drain();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("finalizes and rebuilds the live sets but never hedges (the devnet vault is not hedged)", async () => {
    setNow(302);
    const f = fake({ protocol: protocol([SERIES]), series: [seriesAt({ status: 1, sampleCount: 15, lastSampleBucket: 14n, lastSampleMarkSlot: 1_900n })] });
    (f.ctx as { cfg: unknown }).cfg = { network: "devnet" };
    f.send.mockImplementation(async (ixs: any[]) => {
      const name = nameOf(ixs.find((i) => i.programAddress === UNWICKED_PROGRAM_ID));
      f.sent.push({ name, opts: undefined });
      if (name === "finalize_settlement") {
        f.state.protocol = protocol([], 7n); // a recorded hedge would make the mainnet path hedge here
        f.state.series = [];
      }
      return { signature: `sig-${f.sent.length}`, ok: true };
    });
    await settleJob(1_000).run(f.ctx);
    await f.ctx.settle.drain();
    expect(f.sent.map((s) => s.name)).toEqual(["finalize_settlement"]);
  });
});
