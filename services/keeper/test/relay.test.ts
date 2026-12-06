import { describe, expect, it, vi } from "vitest";
import { type Address, getAddressDecoder, getAddressEncoder } from "@solana/kit";
import { devnetIdl, ERROR_NAMES, MAP_ENTRY_LEN, MAP_HEADER_LEN, MARK_MIRROR_ADDRESS, MARK_MIRROR_SIZE, MIRROR_ENTRY_LEN, PHOENIX_PROD, RELAY_INTERVAL_MS, UNWICKED_PROGRAM_ID } from "@unwicked/sdk";
import { type MirrorRow, mirrorData as encodeMirror } from "./mirror-fixture.js";
import { BACKOFF_MAX_MS, BACKOFF_MIN_MS, MAX_READ_LAG_SLOTS, MarkRelay, isRateLimited } from "../src/relay.js";

const dec = getAddressDecoder();
const enc = getAddressEncoder();
const addr = (n: number): Address => {
  const b = new Uint8Array(32);
  b[0] = n;
  b[31] = 9;
  return dec.decode(b);
};
const sym = (s: string) => {
  const b = new Uint8Array(16);
  b.set(new TextEncoder().encode(s));
  return b;
};

const SYMBOLS = ["BTC", "ETH", "SOL"];
const MAP = addr(200);
const KEEPER = { address: addr(1) };

/** Registered markets: map slots 1..3, tick sizes 10, 4 lot decimals. */
const markets = SYMBOLS.map((s, i) => ({
  address: addr(50 + i),
  market: { symbol: sym(s), phoenixMarket: addr(60 + i), assetIndex: i + 1, tickSize: 10n, baseLotsDecimals: 4 },
}));

interface MapRow { markSlot: bigint; ticks: bigint; symbol?: string; market?: Address; tick?: bigint }
function mapData(rows: MapRow[]): Uint8Array {
  const data = new Uint8Array(MAP_HEADER_LEN + (rows.length + 2) * MAP_ENTRY_LEN);
  rows.forEach((r, i) => {
    const slot = i + 1;
    const e = data.subarray(MAP_HEADER_LEN + slot * MAP_ENTRY_LEN, MAP_HEADER_LEN + (slot + 1) * MAP_ENTRY_LEN);
    const dv = new DataView(e.buffer, e.byteOffset, e.byteLength);
    e.set(sym(r.symbol ?? SYMBOLS[i]!));
    dv.setBigUint64(32, r.markSlot, true);
    dv.setBigUint64(40, r.ticks, true);
    e.set(enc.encode(r.market ?? addr(60 + i)), 920);
    dv.setBigUint64(952, r.tick ?? 10n, true);
    dv.setUint16(960, 100 + i, true);
    e[962] = 4;
  });
  return data;
}

const mirrorRow = (i: number, over: Partial<MirrorRow> = {}): MirrorRow => ({
  assetIndex: i + 1, symbol: SYMBOLS[i]!, market: addr(60 + i), ticks: 1_000n, source: 1_000n, posted: 5_000n, ...over,
});

const b64 = (b: Uint8Array) => [Buffer.from(b).toString("base64"), "base64"] as const;

function setup(o: {
  map?: MapRow[];
  mirror?: MirrorRow[];
  mainnetSlot?: bigint;
  contextSlot?: bigint;
  devnetSlot?: bigint;
} = {}) {
  const w = {
    map: o.map ?? [{ markSlot: 9_990n, ticks: 1_010n }, { markSlot: 9_990n, ticks: 1_010n }, { markSlot: 9_990n, ticks: 1_010n }],
    mirror: o.mirror ?? [mirrorRow(0), mirrorRow(1), mirrorRow(2)],
    mainnetSlot: o.mainnetSlot ?? 10_000n,
    contextSlot: o.contextSlot as bigint | undefined,
    devnetSlot: o.devnetSlot ?? 5_100n,
    mainnetFail: undefined as unknown,
  };
  const mainnetCalls: string[] = [];
  const mainnetRpc = {
    getAccountInfo: (a: Address, cfg: { dataSlice?: { offset: number; length: number } }) => ({
      send: async () => {
        mainnetCalls.push(a === PHOENIX_PROD.globalConfig ? "globalConfig" : "map");
        if (w.mainnetFail) throw w.mainnetFail;
        const ctx = { slot: w.contextSlot ?? w.mainnetSlot };
        if (a === PHOENIX_PROD.globalConfig) {
          const d = new Uint8Array(1120);
          d.set(enc.encode(MAP), 360);
          return { context: ctx, value: { data: b64(d) } };
        }
        const full = mapData(w.map);
        const d = cfg.dataSlice ? full.subarray(cfg.dataSlice.offset, cfg.dataSlice.offset + cfg.dataSlice.length) : full;
        return { context: ctx, value: { data: b64(d) } };
      },
    }),
    getSlot: () => ({ send: async () => w.mainnetSlot }),
  };
  const simulate = vi.fn(async (_ixs: unknown[], _payer: Address): Promise<{ ok: boolean; errorName?: string; error?: string; rpcError?: boolean }> => ({ ok: true }));
  const sent: unknown[][] = [];
  const send = vi.fn(async (ixs: unknown[]) => {
    sent.push(ixs);
    return { signature: `sig${sent.length}`, ok: true };
  });
  const devnet = {
    rpc: {
      getSlot: () => ({ send: async () => w.devnetSlot }),
      getAccountInfo: (a: Address) => ({
        send: async () => {
          expect(a).toBe(MARK_MIRROR_ADDRESS);
          return { context: { slot: w.devnetSlot }, value: { data: b64(encodeMirror(w.mirror, KEEPER.address)), owner: UNWICKED_PROGRAM_ID, lamports: 1n, executable: false } };
        },
      }),
    },
    simulate,
    send,
  };
  let t = 1_000_000;
  const relay = new MarkRelay({ devnet: devnet as never, mainnetRpc: mainnetRpc as never, keeper: KEEPER as never, maxAgeSlots: 150n, log: () => {}, now: () => t });
  return { w, relay, simulate, send, sent, mainnetCalls, advance: (ms: number) => { t += ms; } };
}

/** The post_marks entries in a sent transaction's second instruction: u32 count, 81 bytes each. */
const postedCount = (ixs: unknown[]) => new DataView((ixs[1] as { data: Uint8Array }).data.buffer, (ixs[1] as { data: Uint8Array }).data.byteOffset + 8).getUint32(0, true);

describe("mark relay", () => {
  it("posts every entry that advanced in ONE transaction", async () => {
    const s = setup();
    const msg = await s.relay.tick(markets);
    expect(msg).toMatch(/^posted 3\/3 sig1/);
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(postedCount(s.sent[0]!)).toBe(3);
    expect(s.relay.status.markets.map((m) => m.result)).toEqual(["posted", "posted", "posted"]);
    expect(s.relay.status.markets[0]).toMatchObject({ mirrorLagSlots: 10n, mirrorAgeDevnetSlots: 0n, mainnetAgeSlots: 10n });
    expect(s.relay.status.lastPost?.symbols).toEqual(SYMBOLS);
  });

  it("reads the map in one sliced call (plus GlobalConfig once, then pinned)", async () => {
    const s = setup();
    await s.relay.tick(markets);
    await s.relay.tick(markets);
    expect(s.mainnetCalls).toEqual(["globalConfig", "map", "map"]);
  });

  it("leaves a mark older than 150 mainnet slots out and posts the rest", async () => {
    const s = setup({ map: [{ markSlot: 9_990n, ticks: 1_010n }, { markSlot: 9_700n, ticks: 1_010n }, { markSlot: 9_990n, ticks: 1_010n }] });
    expect(await s.relay.tick(markets)).toMatch(/^posted 2\/3/);
    expect(postedCount(s.sent[0]!)).toBe(2);
    expect(s.relay.status.markets[1]).toMatchObject({ symbol: "ETH", result: "skipped" });
    expect(s.relay.status.markets[1]!.reason).toMatch(/300 slots old/);
  });

  it("posts nothing, simulates nothing, when no mark advanced", async () => {
    // mirror already holds source slot 9,990 for all three
    const s = setup({ mirror: [0, 1, 2].map((i) => mirrorRow(i, { source: 9_990n })) });
    const msg = await s.relay.tick(markets);
    expect(msg).toMatch(/nothing to post/);
    expect(s.simulate).not.toHaveBeenCalled();
    expect(s.send).not.toHaveBeenCalled();
    expect(s.relay.status.idleTicks).toBe(1);
    expect(s.relay.status.markets.every((m) => m.result === "skipped" && /not advanced/.test(m.reason!))).toBe(true);
  });

  it("an entry already written in this devnet slot is not posted again", async () => {
    const s = setup({ mirror: [mirrorRow(0, { posted: 5_100n }), mirrorRow(1), mirrorRow(2)] });
    await s.relay.tick(markets);
    expect(postedCount(s.sent[0]!)).toBe(2);
    expect(s.relay.status.markets[0]!.reason).toMatch(/already written in this devnet slot/);
  });

  it("drops an entry whose move is over the 10% step bound instead of letting it revert the whole call", async () => {
    const s = setup({ map: [{ markSlot: 9_990n, ticks: 1_500n }, { markSlot: 9_990n, ticks: 1_010n }, { markSlot: 9_990n, ticks: 1_010n }] });
    await s.relay.tick(markets);
    expect(postedCount(s.sent[0]!)).toBe(2);
    expect(s.relay.status.markets[0]!.reason).toMatch(/step bound/);
  });

  it("never posts a map slot that now holds another market (symbol or market account changed)", async () => {
    const s = setup({ map: [{ markSlot: 9_990n, ticks: 1_010n, symbol: "DOGE" }, { markSlot: 9_990n, ticks: 1_010n, market: addr(99) }, { markSlot: 9_990n, ticks: 1_010n }] });
    await s.relay.tick(markets);
    expect(postedCount(s.sent[0]!)).toBe(1);
    expect(s.relay.status.markets[0]!.reason).toMatch(/not the registered market/);
    expect(s.relay.status.markets[1]!.reason).toMatch(/not the registered market/);
    expect(s.relay.status.markets[2]!.result).toBe("posted");
  });

  it("a node whose read lags its own getSlot posts nothing", async () => {
    const s = setup({ contextSlot: 10_000n - MAX_READ_LAG_SLOTS - 1n });
    expect(await s.relay.tick(markets)).toMatch(/not posting/);
    expect(s.send).not.toHaveBeenCalled();
    expect(s.relay.status.markets.every((m) => m.result === "unread")).toBe(true);
  });

  it("a node that goes backwards posts nothing", async () => {
    const s = setup();
    await s.relay.tick(markets);
    s.w.mainnetSlot = 9_000n;
    s.w.contextSlot = 9_000n;
    expect(await s.relay.tick(markets)).toMatch(/behind 10000 seen before/);
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("a 429 backs off without calling mainnet again, then recovers", async () => {
    const s = setup();
    s.w.mainnetFail = Object.assign(new Error("HTTP error (429): Too Many Requests"), { context: { statusCode: 429 } });
    expect(await s.relay.tick(markets)).toMatch(/^mainnet rpc answered 429, backing off 4 s/);
    expect(s.relay.status.rateLimited).toBe(1);
    expect(s.relay.status.rateLimitedBy).toBe("mainnet");
    const calls = s.mainnetCalls.length;
    s.advance(2_000);
    expect(await s.relay.tick(markets)).toMatch(/^mainnet rpc rate limited, waiting 2 s/);
    expect(s.mainnetCalls.length).toBe(calls); // no hammering inside the backoff
    s.advance(3_000);
    expect(await s.relay.tick(markets)).toMatch(/429, backing off 8 s/); // still limited: backoff doubles
    s.w.mainnetFail = undefined;
    s.advance(9_000);
    expect(await s.relay.tick(markets)).toMatch(/^posted 3\/3/);
    expect(s.relay.status.backoffUntil).toBeUndefined();
    expect(s.relay.status.rateLimitedBy).toBeUndefined();
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("the first backoff is shorter than one relay interval and the longest stays near the 50-slot mark window", async () => {
    // one 429 must not cost more than the next tick (8 s), or a single 429 lets every mark lapse (~20 s)
    expect(BACKOFF_MIN_MS).toBeLessThan(RELAY_INTERVAL_MS);
    expect(BACKOFF_MAX_MS).toBeLessThanOrEqual(30_000);
    const s = setup();
    s.w.mainnetFail = Object.assign(new Error("429 Too Many Requests"), { context: { statusCode: 429 } });
    const waits: string[] = [];
    for (let i = 0; i < 8; i++) {
      waits.push((await s.relay.tick(markets)).replace(/^.*backing off (\d+) s.*$/, "$1"));
      s.advance(31_000);
    }
    expect(waits).toEqual(["4", "8", "16", "30", "30", "30", "30", "30"]);
  });

  it("any other mainnet failure is an error for the job, and nothing is posted", async () => {
    const s = setup();
    s.w.mainnetFail = new Error("connection reset");
    await expect(s.relay.tick(markets)).rejects.toThrow(/mainnet read: connection reset/);
    expect(s.send).not.toHaveBeenCalled();
  });

  it("if the program refuses the batch, entries are tried alone and only the accepted ones are posted", async () => {
    const s = setup();
    const symbolOf = (ixs: unknown[]) => Buffer.from((ixs[1] as { data: Uint8Array }).data.subarray(8 + 4 + 4, 8 + 4 + 4 + 3)).toString();
    s.simulate.mockImplementation(async (ixs: unknown[]) => {
      if (postedCount(ixs) === 3) return { ok: false, errorName: "ParamStepTooLarge" };
      return postedCount(ixs) === 1 && symbolOf(ixs) === "ETH" ? { ok: false, errorName: "ParamStepTooLarge" } : { ok: true };
    });
    const msg = await s.relay.tick(markets);
    expect(msg).toMatch(/^posted 2\/3/);
    expect(postedCount(s.sent[0]!)).toBe(2);
    expect(s.relay.status.markets[1]).toMatchObject({ symbol: "ETH", result: "skipped" });
    expect(s.relay.status.markets[0]!.result).toBe("posted");
  });

  it("ParamStepTooLarge on every entry is 'already posted this slot', not a failure", async () => {
    const s = setup();
    s.simulate.mockResolvedValue({ ok: false, errorName: "ParamStepTooLarge" });
    const msg = await s.relay.tick(markets);
    expect(msg).toMatch(/already posted this devnet slot/);
    expect(s.send).not.toHaveBeenCalled();
  });

  it("an RPC failure of the simulation is retried once, then thrown (never sent blind)", async () => {
    const s = setup();
    s.simulate.mockResolvedValue({ ok: false, rpcError: true, error: "simulation request failed: 503" });
    await expect(s.relay.tick(markets)).rejects.toThrow(/simulation/);
    expect(s.simulate).toHaveBeenCalledTimes(2);
    expect(s.send).not.toHaveBeenCalled();
  });

  it("a send refused with ParamStepTooLarge (a race with another post) is benign", async () => {
    const s = setup();
    const code = 6000 + ERROR_NAMES.indexOf("ParamStepTooLarge");
    s.send.mockRejectedValueOnce(Object.assign(new Error("failed"), { context: { code } }));
    expect(await s.relay.tick(markets)).toMatch(/already posted this devnet slot/);
    s.send.mockRejectedValueOnce(new Error("blockhash expired"));
    await expect(s.relay.tick(markets)).rejects.toThrow(/blockhash/);
  });

  it("isRateLimited recognises the HTTP status and the message", () => {
    expect(isRateLimited({ context: { statusCode: 429 } })).toBe(true);
    expect(isRateLimited(new Error("429 Too Many Requests"))).toBe(true);
    expect(isRateLimited(new Error("500"))).toBe(false);
  });
});

describe("relay hardening", () => {
  it("a 429 from the devnet rpc backs off too, with no calls inside the backoff", async () => {
    const s = setup();
    const rl = Object.assign(new Error("HTTP error (429): Too Many Requests"), { context: { statusCode: 429 } });
    s.simulate.mockRejectedValueOnce(rl);
    expect(await s.relay.tick(markets)).toMatch(/^devnet rpc answered 429, backing off 4 s/);
    expect(s.relay.status.rateLimited).toBe(1);
    expect(s.relay.status.lastError).toBe("devnet rpc answered 429");
    const calls = s.mainnetCalls.length;
    s.advance(2_000);
    // the wait names the rpc that answered 429, not the other one
    expect(await s.relay.tick(markets)).toMatch(/^devnet rpc rate limited, waiting 2 s/);
    expect(s.mainnetCalls.length).toBe(calls);
    s.advance(3_000);
    expect(await s.relay.tick(markets)).toMatch(/^posted 3\/3/);
    expect(s.relay.status.rateLimitedBy).toBeUndefined();
  });

  it("an entry the program keeps refusing sits out a cool-down instead of costing simulations every tick", async () => {
    const s = setup();
    const symbolOf = (ixs: unknown[]) => Buffer.from((ixs[1] as { data: Uint8Array }).data.subarray(8 + 4 + 4, 8 + 4 + 4 + 3)).toString();
    s.simulate.mockImplementation(async (ixs: unknown[]) => {
      const refused = postedCount(ixs) === 1 ? symbolOf(ixs) === "ETH" : postedCount(ixs) === 3;
      return refused ? { ok: false, errorName: "MathOverflow" } : { ok: true };
    });
    expect(await s.relay.tick(markets)).toMatch(/^posted 2\/3/); // 1 batch + 3 singles + 1 re-simulation
    expect(s.simulate.mock.calls.length).toBe(5);
    s.advance(8_000);
    s.simulate.mockClear();
    s.w.mirror = [0, 1, 2].map((i) => mirrorRow(i, { source: 5n })); // marks advanced again
    expect(await s.relay.tick(markets)).toMatch(/^posted 2\/3/);
    expect(s.simulate).toHaveBeenCalledTimes(1); // ETH is cooling down: no singles
    expect(s.relay.status.markets[1]!.reason).toMatch(/refused it recently/);
    s.advance(60_000);
    s.simulate.mockClear();
    await s.relay.tick(markets);
    expect(s.simulate.mock.calls.length).toBeGreaterThan(1); // cool-down over: tried again
  });

  it("keeps URLs and keys out of the error text it exposes", async () => {
    const s = setup();
    s.w.mainnetFail = new Error("fetch failed for https://rpc.example.com/v2/abc123?api-key=SECRET and wss://x.example/?token=T");
    await expect(s.relay.tick(markets)).rejects.toThrow(/^mainnet read: fetch failed for <url> and <url>$/);
    expect(s.relay.status.lastError).not.toMatch(/example|SECRET|abc123/);
  });
});
