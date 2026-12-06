/**
 * The demo signer end to end with a fake chain: what a visitor sees when a buy is refused before it lands
 * (stale marks, an empty wallet) and whether their daily try is given back.
 */
import { describe, expect, it, vi } from "vitest";
import {
  type Address,
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_FEE,
  SolanaError,
  generateKeyPairSigner,
  getAddressDecoder,
} from "@solana/kit";
import { MARK_MIRROR_ADDRESS, UNWICKED_PROGRAM_ID, devnetPhoenixContext } from "@unwicked/sdk";
import { createApp } from "../src/api.js";
import { type KeeperConfig, loadConfig } from "../src/config.js";
import { DemoError, DemoLimiter, DemoService, PRICES_REFRESHING, demoFailure, isPreflightFailure } from "../src/demo.js";
import { MemoryStore } from "../src/store.js";
import { mirrorData } from "./mirror-fixture.js";

const dec = getAddressDecoder();
const addr = (n: number): Address => {
  const b = new Uint8Array(32);
  b[0] = n;
  b[31] = 7;
  return dec.decode(b);
};
const sym = (s: string) => {
  const b = new Uint8Array(16);
  b.set(new TextEncoder().encode(s));
  return b;
};
const FP = 1_000_000_000_000n;
const NOW_SECS = 1_999_999_100;
const MARKET = addr(10);
const SERIES = addr(11);
const MINT = addr(12);
const PHOENIX_MARKET = addr(13);

/** A preflight refusal exactly as Kit throws it: the node simulated the transaction and refused it with `code`. */
const preflight = (code: number) =>
  new SolanaError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE, {
    accounts: null, logs: [`Program log: refused`], returnData: null, unitsConsumed: 1n,
    cause: new SolanaError(SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, { code, index: 2 }),
  } as never);

const market = {
  symbol: sym("BTC"), phoenixMarket: PHOENIX_MARKET, assetIndex: 1, tickSize: 10n, baseLotsDecimals: 4, maxLev: 20, spacingBps: 50,
  vol: { sigmaAtmPpm: 600_000n, skewPutPpm: 250_000n, skewCallPpm: 150_000n }, spreadBps: 2000, minFeeBps: 5,
  fundingPpmPerHour: 0n, paramsTs: BigInt(NOW_SECS - 100), liveSeries: [SERIES, addr(0), addr(0), addr(0)],
};
const series = {
  market: MARKET, expiryTs: 2_000_000_000n, kind: 0, label: new Uint8Array(24), eventTs: 0n, eventVarPpm: 0n,
  refPrice: 50_000n * FP, saleCutoffSecs: 600n, status: 0,
  slots: Array.from({ length: 16 }, () => ({ idx: 0, used: false, longQty: 0n, shortQty: 0n })),
  netDeltaFp: 0n, liabilityUsdc: 0n, stressUpUsdc: 0n, stressDownUsdc: 0n, cacheSlot: 0n, samplesSum: 0n,
  sampleCount: 0, lastSampleTs: 0n, settlePrice: 0n, spacingBps: 50, bump: 0,
};
const snapshot = {
  at: 0,
  protocol: {
    config: { paused: false, paramsStaleSecs: 10_800n, usdcMint: MINT, markFreshSlots: 50n },
    markets: [{ address: MARKET, market }],
    phoenix: devnetPhoenixContext(MINT),
  },
  series: [{ address: SERIES, series }],
};

async function harness(o: { network?: "devnet" | "mainnet"; devnetSlot?: bigint; perIp?: number } = {}) {
  const cfg: KeeperConfig = loadConfig({ NETWORK: o.network ?? "devnet" });
  const store = new MemoryStore();
  const now = () => NOW_SECS * 1000;
  const limiter = new DemoLimiter(store, o.perIp ?? 1, 40, now);
  // a BTC mark of $50,000 in the mirror: ticks x tick size 10 x 1e6 x 10^4 lot decimals
  const mirror = mirrorData([{ assetIndex: 1, symbol: "BTC", market: PHOENIX_MARKET, ticks: 500_000n, source: 9_000n, posted: 1_000n }], addr(1));
  const rpc = {
    getSlot: () => ({ send: async () => o.devnetSlot ?? 1_010n }),
    getAccountInfo: (a: Address) => ({
      send: async () =>
        a === MARK_MIRROR_ADDRESS
          ? { context: { slot: 1n }, value: { data: [Buffer.from(mirror).toString("base64"), "base64"], owner: UNWICKED_PROGRAM_ID, lamports: 1n, executable: false, space: BigInt(mirror.length) } }
          : { context: { slot: 1n }, value: null },
    }),
  };
  const send = vi.fn(async (_ixs: unknown[], _payer: unknown, opts?: { onSigned?: (s: string, h: bigint) => void }) => {
    opts?.onSigned?.("sig1", 100n);
    return { signature: "sig1", ok: true };
  });
  const source = { markPrice: vi.fn(async () => 50_000) };
  const demo = new DemoService(cfg, { rpc, send } as never, { refresh: async () => snapshot } as never, store, source, await generateKeyPairSigner(), limiter, now);
  return { demo, send, source, limiter, store };
}

const req = { market: "BTC", side: "long" as const, leverage: 10, ip: "1.2.3.4" };

describe("demo service: refusals before landing", () => {
  it("a buy refused by preflight with MarkStale is 'prices are refreshing' (503) and gives the try back", async () => {
    const h = await harness();
    h.send.mockImplementationOnce(async (_i, _p, opts) => {
      opts?.onSigned?.("sig-refused", 100n); // signed, then the node's simulation refused it: never broadcast
      throw preflight(6001);
    });
    const e = (await h.demo.try(req).catch((x) => x)) as DemoError;
    expect(e).toBeInstanceOf(DemoError);
    expect({ status: e.status, code: e.code, message: e.message }).toEqual({ status: 503, code: "PricesRefreshing", message: PRICES_REFRESHING });
    // the per-IP cap is 1 here: the refused try was given back, so the next one runs
    expect(await h.demo.try(req)).toMatchObject({ signatures: ["sig1"], marginUsdc: "15000000" });
  });

  it("CacheStale and NavStale read the same way; another program refusal is named with its message", async () => {
    for (const [code, want] of [[6012, "PricesRefreshing"], [6013, "PricesRefreshing"], [6010, "StressCapExceeded"]] as const) {
      const h = await harness();
      h.send.mockRejectedValueOnce(preflight(code));
      const e = (await h.demo.try(req).catch((x) => x)) as DemoError;
      expect(e.code, String(code)).toBe(want);
      expect(e.message).not.toMatch(/simulation failed/i);
      expect(() => h.limiter.reserve(req.ip)).not.toThrow(); // released every time
    }
  });

  it("an empty demo wallet says so, instead of a raw simulation error", async () => {
    const h = await harness();
    h.send.mockRejectedValueOnce(preflight(1)); // SPL Token: insufficient funds
    const e = (await h.demo.try(req).catch((x) => x)) as DemoError;
    expect({ status: e.status, code: e.code }).toEqual({ status: 503, code: "DemoWalletEmpty" });
    expect(() => h.limiter.reserve(req.ip)).not.toThrow();
    const noSol = new SolanaError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE, {
      accounts: null, logs: [], returnData: null, unitsConsumed: 0n, cause: new SolanaError(SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_FEE),
    } as never);
    expect(demoFailure(noSol)?.code).toBe("DemoWalletEmpty");
  });

  it("a failure after the transaction was broadcast keeps the try counted (it may have landed)", async () => {
    const h = await harness();
    h.send.mockImplementationOnce(async (_i, _p, opts) => {
      opts?.onSigned?.("sig-maybe", 100n);
      throw new Error("block height exceeded");
    });
    await expect(h.demo.try(req)).rejects.toThrow(/block height exceeded/);
    expect(() => h.limiter.reserve(req.ip)).toThrow(/demo limit reached/);
  });

  it("devnet: prices from the MarkMirror, not Phoenix REST; a mirror mark about to leave the window is refused before sending", async () => {
    const fresh = await harness();
    const r = await fresh.demo.try(req);
    expect(fresh.source.markPrice).not.toHaveBeenCalled();
    // a 10x long at a $50,000 mark: the floor sits about 10% under it
    const floor = Number(BigInt(r.floorPrice) / FP);
    expect(floor).toBeGreaterThan(44_000);
    expect(floor).toBeLessThan(46_000);

    const stale = await harness({ devnetSlot: 1_047n }); // posted at 1,000, window 50: lands past it
    const e = (await stale.demo.try(req).catch((x) => x)) as DemoError;
    expect(e.code).toBe("PricesRefreshing");
    expect(stale.send).not.toHaveBeenCalled();
    expect(() => stale.limiter.reserve(req.ip)).not.toThrow();
  });

  it("mainnet: prices from Phoenix's mark", async () => {
    const h = await harness({ network: "mainnet" });
    await h.demo.try(req);
    expect(h.source.markPrice).toHaveBeenCalledWith("BTC");
  });

  it("recognises a preflight refusal through its cause chain", () => {
    expect(isPreflightFailure(preflight(6001))).toBe(true);
    expect(isPreflightFailure(new Error("Transaction simulation failed"))).toBe(false);
  });
});

describe("demo API", () => {
  const post = async (a: ReturnType<typeof createApp>, body: unknown) => {
    const r = await a.request("/demo/try", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", "x-ip": "1.2.3.4" } });
    return { status: r.status, body: (await r.json()) as { error: string; message: string } };
  };
  const app = (demo: unknown) =>
    createApp({ cfg: { corsOrigins: ["*"], trustProxy: false, trustedIpHeader: "x-ip", metaImageBase: "x" }, store: new MemoryStore(), getSnapshot: () => undefined, oracle: new Map(), jobs: () => [], demo: demo as never });

  it("send refused with custom 6001 → 503 PricesRefreshing, and the visitor's try is released", async () => {
    const h = await harness({ perIp: 1 });
    h.send.mockRejectedValueOnce(preflight(6001));
    const a = app(h.demo);
    expect(await post(a, { market: "btc", side: "long", leverage: 10 })).toEqual({
      status: 503, body: { error: "PricesRefreshing", message: PRICES_REFRESHING },
    });
    // one try per IP: the second request is served, not 429
    expect((await post(a, { market: "btc", side: "long", leverage: 10 })).status).toBe(200);
  });

  it("an unrecognised failure is sanitised: no rpc URL or key reaches the visitor", async () => {
    const demo = { try: async () => { throw new Error("fetch failed: https://rpc.example/v2/SECRETKEY?api-key=abc\nlogs: ..."); }, tryRefused: async () => ({}) };
    const r = await post(app(demo), { market: "BTC", side: "long", leverage: 10 });
    expect(r.status).toBe(500);
    expect(r.body.error).toBe("demo_failed");
    expect(JSON.stringify(r.body)).not.toMatch(/SECRETKEY|api-key=abc|rpc\.example|logs:/);
  });

  it("an error thrown outside a handler's own catch is sanitised too", async () => {
    const a = createApp({
      cfg: { corsOrigins: ["*"], trustProxy: false, metaImageBase: "x" }, store: new MemoryStore(), oracle: new Map(),
      getSnapshot: () => { throw new Error("rpc https://rpc.example/?api-key=SEC down"); }, jobs: () => [],
    });
    const r = await a.request("/vault");
    expect(r.status).toBe(500);
    expect(await r.text()).not.toMatch(/rpc\.example|SEC\b/);
  });
});
