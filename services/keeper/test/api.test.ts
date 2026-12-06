import { describe, expect, it, vi } from "vitest";
import type { Address } from "@solana/kit";
import { positionMintPda } from "@unwicked/sdk";
import { createApp, formatExpiry, formatStrike, normaliseIp, positionName, type ApiDeps } from "../src/api.js";
import { DemoError } from "../src/demo.js";
import type { Snapshot } from "../src/state.js";
import { MemoryStore } from "../src/store.js";

const sym = (s: string) => {
  const b = new Uint8Array(16);
  b.set(new TextEncoder().encode(s));
  return b;
};
const ZERO = "11111111111111111111111111111111" as Address;
const snapshot = {
  at: Date.now(),
  protocol: {
    config: { paused: false, totalLiveSeries: 0, marketCount: 1 },
    vault: { navUsdc: 1_000_000_000n, navSlot: 5n, pendingPayouts: 0n, stressLossUsdc: 12n, shareMint: "sm", usdc: "u" },
    markets: [{
      address: "MarketBTC",
      market: {
        symbol: sym("BTC"), maxLev: 20, spacingBps: 50, vol: { sigmaAtmPpm: 600_000n, skewPutPpm: 1n, skewCallPpm: 2n },
        sigmaMinPpm: 1n, sigmaMaxPpm: 9n, spreadBps: 2000, minFeeBps: 5, fundingPpmPerHour: 3n, paramsTs: 100n,
        maxOpenNotionalUsdc: 5n, openNotionalUsdc: 1n, liveSeries: [ZERO, ZERO, ZERO, ZERO],
      },
    }],
  },
  series: [],
} as unknown as Snapshot;

function app(over: Partial<ApiDeps> = {}) {
  const store = new MemoryStore();
  const deps: ApiDeps = {
    cfg: { corsOrigins: ["*"], trustProxy: true, metaImageBase: "https://x/img" },
    store, getSnapshot: () => snapshot, oracle: new Map(), jobs: () => [], ...over,
  };
  return { app: createApp(deps), store };
}
const get = async (a: ReturnType<typeof createApp>, path: string) => {
  const r = await a.request(path);
  return { status: r.status, body: (await r.json()) as any, headers: r.headers };
};
const post = async (a: ReturnType<typeof createApp>, path: string, body: unknown, headers: Record<string, string> = {}) => {
  const r = await a.request(path, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
  return { status: r.status, body: (await r.json()) as any };
};

describe("api", () => {
  it("serves markets with bigint fields as strings", async () => {
    const { app: a } = app();
    const r = await get(a, "/markets");
    expect(r.status).toBe(200);
    expect(r.body[0]).toMatchObject({ symbol: "BTC", assetClass: "crypto", vol: { sigmaAtmPpm: "600000" }, paramsTs: 100 });
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("serves /config with the deployment facts and the live-series cap", async () => {
    let table: string | undefined;
    const { app: a } = app({
      info: { programId: "Prog", cluster: "devnet", lookupTable: () => table, keeper: "K", riskAuthority: "R" },
    });
    expect((await get(a, "/config")).body).toEqual({
      programId: "Prog", cluster: "devnet", lookupTable: null, keeper: "K", riskAuthority: "R", demo: null, demoTrade: null, maxLiveSeries: 24, network: "mainnet",
    });
    table = "ALT1"; // the keeper creates the table after start
    expect((await get(a, "/config")).body).toMatchObject({ lookupTable: "ALT1" });
    expect((await get(app().app, "/config")).status).toBe(404);
  });

  it("serves what one demo trade spends and its caps in /config, so the app never hardcodes them", async () => {
    const { app: a } = app({
      info: { programId: "P", cluster: "devnet", lookupTable: () => undefined, keeper: "K", demo: "D", demoTrade: { marginUsdc: 15_000_000n, perIpPerDay: 3, globalPerDay: 40 } },
    });
    expect((await get(a, "/config")).body).toMatchObject({ demo: "D", demoTrade: { marginUsdc: "15000000", perIpPerDay: 3, globalPerDay: 40 } });
  });

  it("answers 503 while the chain state is loading", async () => {
    const { app: a } = app({ getSnapshot: () => undefined });
    expect((await get(a, "/vault")).status).toBe(503);
  });

  it("serves the vault with the refusal scoreboard", async () => {
    const { app: a, store } = app();
    store.addRefusal({ signature: "s", slot: 1, blockTime: 1, errorCode: 6006, errorName: "LeverageOutOfBounds", instruction: "Buy" });
    const r = await get(a, "/vault");
    expect(r.body).toMatchObject({ navUsdc: "1000000000", stressLossUsdc: "12", refusals: [{ errorName: "LeverageOutOfBounds", count: 1 }] });
  });

  it("filters /activity by type and rejects unknown types", async () => {
    const { app: a, store } = app();
    store.addRefusal({ signature: "r1", slot: 5, blockTime: 1, errorCode: 6011, errorName: "SlippageExceeded", instruction: "Buy" });
    store.addEvent({ signature: "t1", index: 0, slot: 6, blockTime: 1, name: "Bought", owner: "o", series: "s", data: { series: "s", idx: 1, side: 0, qty: "5" } });
    store.addEvent({ signature: "h1", index: 0, slot: 7, blockTime: 1, name: "Hedged", data: {} });
    expect((await get(a, "/activity?type=refusal")).body.map((x: { name: string }) => x.name)).toEqual(["SlippageExceeded"]);
    expect((await get(a, "/activity?type=trade")).body.map((x: { signature: string }) => x.signature)).toEqual(["t1"]);
    expect((await get(a, "/activity?type=hedge")).body.map((x: { signature: string }) => x.signature)).toEqual(["h1"]);
    expect((await get(a, "/activity?type=settle")).body).toEqual([]);
    expect((await get(a, "/activity")).body).toHaveLength(3);
    expect((await get(a, "/activity?type=nonsense")).status).toBe(400);
  });

  it("serves positions per owner", async () => {
    const { app: a, store } = app();
    const owner = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
    store.addEvent({ signature: "t1", index: 0, slot: 6, blockTime: 1, name: "Bought", owner, series: "S1", data: { series: "S1", idx: -2, side: 0, qty: "300" } });
    store.addEvent({ signature: "t2", index: 0, slot: 7, blockTime: 1, name: "Closed", owner, series: "S1", data: { series: "S1", idx: -2, side: 0, qty: "100" } });
    const r = await get(a, `/positions/${owner}`);
    expect(r.body).toEqual([{ series: "S1", strikeIdx: -2, side: "long", qty: "200" }]);
    expect((await get(a, "/positions/not-a-key")).status).toBe(400);
  });

  it("404s metadata for an unknown mint", async () => {
    const { app: a } = app();
    expect((await get(a, "/api/meta/9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin")).status).toBe(404);
  });

  it("serves metadata consistent with the on-chain name and symbol, on the web origin", async () => {
    const FPX = 1_000_000_000_000n;
    const sol = {
      at: Date.now(),
      protocol: { ...snapshot.protocol, markets: [{ address: "MarketSOL", market: { ...snapshot.protocol.markets[0]!.market, symbol: sym("SOL") } }] },
      series: [{
        address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address,
        series: { market: "MarketSOL", expiryTs: 1_796_504_400n, kind: 0, refPrice: 150n * FPX, spacingBps: 50, slots: [{ idx: 0, used: true, longQty: 1n, shortQty: 0n }] },
      }],
    } as unknown as Snapshot;
    const { app: a } = app({ getSnapshot: () => sol, cfg: { corsOrigins: ["*"], trustProxy: true, metaImageBase: "https://web.test/img", webOrigin: "https://web.test" } });
    const [floorMint] = await positionMintPda("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address, 0, 0);
    const [ceilMint] = await positionMintPda("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address, 0, 1);
    const f = await get(a, `/api/meta/${floorMint}`);
    expect(f.status).toBe(200);
    expect(f.body.name).toBe("SOL ↑ floor 150.00 · 05 Dec 21:00 UTC");
    expect(f.body.symbol).toBe("UW-SOL");
    expect(f.body.image).toBe("https://web.test/img/position-floor.svg");
    expect(f.body.external_url).toBe("https://web.test/trade");
    const c = await get(a, `/api/meta/${ceilMint}`);
    expect(c.body.name).toBe("SOL ↓ ceiling 150.00 · 05 Dec 21:00 UTC");
    expect(c.body.image).toBe("https://web.test/img/position-ceiling.svg");
    expect(JSON.stringify(f.body)).not.toContain("unwicked.app");
  });

  it("formats names exactly like the program's position_name", () => {
    const fp = 1_000_000_000_000n;
    expect(positionName("SOL", true, 135n * fp, 1_796_504_400)).toBe("SOL ↑ floor 135.00 · 05 Dec 21:00 UTC");
    expect(positionName("SOL", false, 165n * fp, 1_796_504_400)).toBe("SOL ↓ ceiling 165.00 · 05 Dec 21:00 UTC");
    expect(formatStrike(fp / 200n)).toBe("0.01");
    expect(formatStrike(fp / 200n - 1n)).toBe("0.00");
    expect(formatStrike(1_234_565_000_000_000n)).toBe("1234.57");
    expect(formatStrike(1_234_564_999_999_999n)).toBe("1234.56");
    expect(formatExpiry(1_796_504_400)).toBe("05 Dec 21:00");
  });

  it("POST /demo/try validates the body and maps limit errors to 429", async () => {
    const demo = {
      try: vi.fn(async (req: { ip: string; market: string }) => {
        if (req.ip === "6.6.6.6") throw new DemoError(429, "demo limit reached", "RateLimited");
        return { signatures: ["sig"], explorer: ["https://explorer.solana.com/tx/sig"], market: req.market };
      }),
      tryRefused: vi.fn(async () => ({ signature: "bad", errorName: "LeverageOutOfBounds" })),
    };
    const { app: a } = app({ demo: demo as never });
    expect((await post(a, "/demo/try", { market: "btc", side: "long", leverage: 10 }, { "x-forwarded-for": "1.2.3.4, 10.0.0.1" })).body).toMatchObject({ signatures: ["sig"], market: "BTC" });
    // proxies append: the entry one hop from the right is the client, the client-supplied left part is ignored
    expect(demo.try).toHaveBeenCalledWith({ market: "BTC", side: "long", leverage: 10, ip: "10.0.0.1" });
    expect((await post(a, "/demo/try", { market: "BTC", side: "up", leverage: 10 })).status).toBe(400);
    expect((await post(a, "/demo/try", "not json")).status).toBe(400);
    const limited = await post(a, "/demo/try", { market: "BTC", side: "long", leverage: 10 }, { "x-forwarded-for": "6.6.6.6" });
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe("RateLimited");
    expect((await post(a, "/demo/try-refused", { market: "BTC" }, { "x-forwarded-for": "1.2.3.4" })).body).toMatchObject({ signature: "bad" });
  });

  it("a spoofed leftmost X-Forwarded-For does not change the bucket", async () => {
    const demo = { try: vi.fn(async () => ({})), tryRefused: vi.fn() };
    const { app: a } = app({ demo: demo as never });
    const body = { market: "BTC", side: "long", leverage: 10 };
    for (const fake of ["7.7.7.1", "7.7.7.2", "7.7.7.3"]) {
      await post(a, "/demo/try", body, { "x-forwarded-for": `${fake}, 203.0.113.9` });
    }
    expect(demo.try.mock.calls.map((c: unknown[]) => (c[0] as { ip: string }).ip)).toEqual(["203.0.113.9", "203.0.113.9", "203.0.113.9"]);
    // two hops: skip one more proxy from the right
    const two = app({ demo: demo as never, cfg: { corsOrigins: ["*"], trustProxy: true, trustedProxyHops: 2, metaImageBase: "x" } });
    await post(two.app, "/demo/try", body, { "x-forwarded-for": "8.8.8.8, 203.0.113.50, 10.1.1.1" });
    expect(demo.try).toHaveBeenLastCalledWith(expect.objectContaining({ ip: "203.0.113.50" }));
  });

  it("uses TRUSTED_IP_HEADER verbatim and refuses when no client IP is known", async () => {
    const demo = { try: vi.fn(async () => ({})), tryRefused: vi.fn() };
    const h = app({ demo: demo as never, cfg: { corsOrigins: ["*"], trustProxy: false, trustedIpHeader: "Fly-Client-IP", metaImageBase: "x" } });
    const body = { market: "BTC", side: "long", leverage: 10 };
    await post(h.app, "/demo/try", body, { "fly-client-ip": "198.51.100.4", "x-forwarded-for": "1.1.1.1" });
    expect(demo.try).toHaveBeenLastCalledWith(expect.objectContaining({ ip: "198.51.100.4" }));
    expect((await post(h.app, "/demo/try", body)).status).toBe(400); // header missing: no shared bucket
    // no proxy config and no socket (in-process request): refused, not lumped into "unknown"
    const bare = app({ demo: demo as never, cfg: { corsOrigins: ["*"], trustProxy: false, metaImageBase: "x" } });
    const r = await post(bare.app, "/demo/try", body, { "x-forwarded-for": "1.2.3.4" });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("ClientIpUnknown");
  });

  it("normalises IPv6 to its /64 and unwraps IPv4-mapped addresses", () => {
    expect(normaliseIp("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(normaliseIp("2001:DB8:1:2:1::1")).toBe("2001:db8:1:2::/64");
    expect(normaliseIp("2001:db8:1:2::")).toBe("2001:db8:1:2::/64");
    expect(normaliseIp("2001:db8::5")).toBe("2001:db8:0:0::/64");
    expect(normaliseIp("::1")).toBe("0:0:0:0::/64");
    expect(normaliseIp("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(normaliseIp("203.0.113.7")).toBe("203.0.113.7");
    expect(normaliseIp("nonsense")).toBeUndefined();
    expect(normaliseIp("999.1.1.1")).toBeUndefined();
  });

  it("GET /oracle reports the last push and the skip reason per market", async () => {
    const oracle = new Map([
      ["BTC", { at: 2, result: "skipped", detail: "Deribit IV unavailable; keeping on-chain params this cycle", source: "realised", pushAt: 1, push: { sigmaAtmPpm: 600_000n, skewPutPpm: 1n, skewCallPpm: 2n, fundingPpmPerHour: 3n } }],
      ["ETH", { at: 2, result: "pushed", detail: "ok", source: "realised+deribit", signature: "sig", pushAt: 2 }],
    ]);
    const { app: a } = app({ oracle: oracle as never });
    const r = await get(a, "/oracle");
    expect(r.body[0]).toMatchObject({ symbol: "BTC", result: "skipped", reason: expect.stringContaining("Deribit"), lastPush: { at: 1, sigmaAtmPpm: "600000" } });
    expect(r.body[1]).toMatchObject({ symbol: "ETH", reason: null, source: "realised+deribit", signature: "sig" });
  });

  it("503s the demo endpoints when no signer is configured", async () => {
    const { app: a } = app();
    expect((await post(a, "/demo/try", { market: "BTC", side: "long", leverage: 10 })).status).toBe(503);
  });
});
