import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { type Address, getAddressDecoder, getAddressEncoder } from "@solana/kit";
import { GENESIS_HASH, MARK_MIRROR_ADDRESS, PROGRAM_DATA_HEADER, TOKEN_PROGRAM, UNWICKED_PROGRAM_ID, USDC_MINT_MAINNET } from "@unwicked/sdk";
import { buildJobs } from "../src/cranks.js";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/api.js";
import { FaucetError } from "../src/faucet.js";
import { isRelayOnly } from "../src/indexer.js";
import { type DeploymentRecord, type StartupFacts, readStartupFacts, startupProblems, verifyStartup } from "../src/startup.js";
import { mirrorData } from "./mirror-fixture.js";
import { MemoryStore } from "../src/store.js";
import { sanitizeError } from "../src/sanitize.js";

const dec = getAddressDecoder();
const addr = (n: number): Address => {
  const b = new Uint8Array(32);
  b[0] = n;
  b[31] = 5;
  return dec.decode(b);
};

describe("config", () => {
  it("defaults to mainnet and keeps KEEPER_RPC_URL for it", () => {
    const c = loadConfig({ KEEPER_RPC_URL: "https://m.example" });
    expect(c.network).toBe("mainnet");
    expect(c.rpcUrl).toBe("https://m.example");
    expect(c.faucet.enabled).toBe(false);
    expect(c.explorerCluster).toBe("");
  });

  it("devnet writes go to DEVNET_RPC_URL (default api.devnet) and never to KEEPER_RPC_URL; reads to MAINNET_READ_RPC_URL", () => {
    const c = loadConfig({ NETWORK: "devnet", KEEPER_RPC_URL: "https://mainnet.example", KEEPER_WS_URL: "wss://mainnet.example" });
    expect(c.network).toBe("devnet");
    expect(c.rpcUrl).toBe("https://api.devnet.solana.com");
    expect(c.wsUrl).toBe("wss://api.devnet.solana.com");
    expect(c.mainnetReadRpcUrl).toBe("https://api.mainnet-beta.solana.com");
    expect(c.explorerCluster).toBe("devnet");
    expect(c.faucet.enabled).toBe(true);
    expect(c.relay.intervalMs).toBe(8_000);
    expect(c.relay.maxAgeSlots).toBe(150n);
    expect(c.deploymentsPath).toMatch(/deployments[\\/]devnet\.json$/);
    const own = loadConfig({ NETWORK: "devnet", DEVNET_RPC_URL: "https://d.example", MAINNET_READ_RPC_URL: "https://r.example" });
    expect(own.rpcUrl).toBe("https://d.example");
    expect(own.mainnetReadRpcUrl).toBe("https://r.example");
  });

  it("faucet defaults are the N8 numbers and are overridable", () => {
    const f = loadConfig({ NETWORK: "devnet" }).faucet;
    expect(f).toMatchObject({
      usdcAmount: 1_000_000_000n, solTopUpLamports: 20_000_000n, solBelowLamports: 10_000_000n, perWalletPerDay: 1, perIpPerDay: 3, globalPerDay: 200,
    });
    // the faucet stops at 1.5 SOL: the keeper also pays every relay post, and an empty keeper halts every sale
    expect(f.minKeeperLamports).toBe(1_500_000_000n);
    expect(loadConfig({ NETWORK: "devnet", FAUCET_GLOBAL_PER_DAY: "50", FAUCET_ENABLED: "0" }).faucet).toMatchObject({ globalPerDay: 50, enabled: false });
  });

  it("parses FAUCET_* amounts as base-unit integers", () => {
    const f = loadConfig({ NETWORK: "devnet", FAUCET_USDC_AMOUNT: "500000000", FAUCET_SOL_LAMPORTS: "1000", FAUCET_SOL_BELOW_LAMPORTS: "0", FAUCET_MIN_KEEPER_LAMPORTS: "42" }).faucet;
    expect(f).toMatchObject({ usdcAmount: 500_000_000n, solTopUpLamports: 1000n, solBelowLamports: 0n, minKeeperLamports: 42n });
  });

  it("a demo trade is $15 of margin (enough to open a new strike at 2x), and the demo wallet is refilled under $200", () => {
    const d = loadConfig({ NETWORK: "devnet" }).demo;
    expect(d).toMatchObject({ marginUsdc: 15_000_000n, perIpPerDay: 3, globalPerDay: 40, refillBelowUsdc: 200_000_000n, refillUsdc: 1_000_000_000n });
    expect(loadConfig({}).demo.marginUsdc).toBe(15_000_000n);
    expect(loadConfig({ DEMO_MARGIN_USDC: "20000000" }).demo.marginUsdc).toBe(20_000_000n);
    expect(() => loadConfig({ DEMO_MARGIN_USDC: "15e6" })).toThrow(/not a non-negative integer/);
  });

  it("refuses an unknown NETWORK and a malformed amount", () => {
    expect(() => loadConfig({ NETWORK: "testnet" })).toThrow(/NETWORK must be/);
    expect(() => loadConfig({ NETWORK: "devnet", FAUCET_USDC_AMOUNT: "1e9" })).toThrow(/not a non-negative integer/);
  });
});

describe("jobs per network", () => {
  const byName = (net: "devnet" | "mainnet") => new Map(buildJobs(loadConfig({ NETWORK: net })).map((j) => [j.name, j]));

  it("devnet: relay on; hedge, sync_hedge, collateral and sweep off with a reason; everything else on", () => {
    const j = byName("devnet");
    expect(j.get("relay")).toMatchObject({ enabled: true, fixedRate: true, intervalMs: 8_000 });
    for (const n of ["hedge", "sync_hedge", "move_collateral", "sweep_collateral"]) {
      expect(j.get(n), n).toMatchObject({ enabled: false });
      expect(j.get(n)!.disabledReason).toMatch(/devnet/);
    }
    for (const n of ["oracle", "scheduler", "update_series", "refresh_nav", "settle", "wallets"]) expect(j.get(n)?.enabled, n).toBe(true);
  });

  it("mainnet: no relay, the hedging jobs run", () => {
    const j = byName("mainnet");
    expect(j.has("relay")).toBe(false);
    expect(j.has("wallets")).toBe(false);
    for (const n of ["hedge", "sync_hedge", "move_collateral", "sweep_collateral", "oracle", "scheduler", "update_series", "refresh_nav", "settle"]) {
      expect(j.get(n)?.enabled, n).toBe(true);
    }
  });
});

describe("startup cross-check", () => {
  const KEEPER = addr(1);
  const FAUCET = addr(2);
  const TEST_MINT = addr(3);
  const HASH = "a".repeat(64);
  const devRecord: DeploymentRecord = {
    cluster: "devnet", programId: UNWICKED_PROGRAM_ID, executableHash: HASH, config: { keeper: KEEPER }, relayer: KEEPER, faucet: FAUCET,
    testUsdcMint: TEST_MINT, markMirror: MARK_MIRROR_ADDRESS,
  };
  const devnet = (over: Partial<StartupFacts> = {}): StartupFacts => ({
    network: "devnet", genesisHash: GENESIS_HASH.devnet, mainnetReadGenesisHash: GENESIS_HASH.mainnet, record: devRecord, programHash: HASH,
    config: { usdcMint: TEST_MINT, keeper: KEEPER }, keeper: KEEPER, mirror: { owner: UNWICKED_PROGRAM_ID, relayer: KEEPER },
    faucetSigner: FAUCET, mint: { owner: TOKEN_PROGRAM, decimals: 6, authority: FAUCET }, ...over,
  });
  const mainRecord: DeploymentRecord = { cluster: "mainnet-beta", programId: UNWICKED_PROGRAM_ID, executableHash: HASH, config: { keeper: null } };
  const mainnet = (over: Partial<StartupFacts> = {}): StartupFacts => ({
    network: "mainnet", genesisHash: GENESIS_HASH.mainnet, record: mainRecord, programHash: HASH, config: { usdcMint: USDC_MINT_MAINNET, keeper: KEEPER }, keeper: KEEPER, ...over,
  });

  it("a consistent devnet and a consistent mainnet start", () => {
    expect(startupProblems(devnet())).toEqual([]);
    expect(startupProblems(mainnet())).toEqual([]);
  });

  it("a devnet keeper refuses a mainnet rpc, and a mainnet keeper a devnet rpc (the genesis decides, not the url)", () => {
    const d = startupProblems(devnet({ genesisHash: GENESIS_HASH.mainnet }));
    expect(d).toHaveLength(1);
    expect(d[0]).toMatch(/NETWORK=devnet but the rpc is mainnet/);
    expect(startupProblems(mainnet({ genesisHash: GENESIS_HASH.devnet }))[0]).toMatch(/NETWORK=mainnet but the rpc is devnet/);
    expect(startupProblems(devnet({ genesisHash: "SomeTestnetGenesisHash" }))[0]).toMatch(/unknown cluster/);
  });

  it("refuses a Phoenix read rpc that is not mainnet", () => {
    expect(startupProblems(devnet({ mainnetReadGenesisHash: GENESIS_HASH.devnet })).join()).toMatch(/MAINNET_READ_RPC_URL is not Solana mainnet/);
    expect(startupProblems(devnet({ mainnetReadGenesisHash: undefined })).join()).toMatch(/unreadable/);
  });

  it("refuses a mainnet Config / program on a devnet keeper and the other way round", () => {
    expect(startupProblems(devnet({ config: { usdcMint: USDC_MINT_MAINNET, keeper: KEEPER } })).join("\n")).toMatch(/mainnet USDC on a devnet keeper[\s\S]*differs from the recorded test USDC/);
    expect(startupProblems(mainnet({ config: { usdcMint: TEST_MINT, keeper: KEEPER } })).join()).toMatch(/is not mainnet USDC/);
    expect(startupProblems(devnet({ record: { ...devRecord, cluster: "mainnet-beta" } })).join()).toMatch(/launch record is for cluster "mainnet-beta"/);
    expect(startupProblems(mainnet({ record: { ...mainRecord, cluster: "devnet" } })).join()).toMatch(/launch record is for cluster "devnet"/);
  });

  it("refuses a program that is missing, a different build, or an unrecorded one", () => {
    expect(startupProblems(devnet({ programHash: undefined })).join()).toMatch(/not deployed/);
    expect(startupProblems(devnet({ programHash: "b".repeat(64) })).join()).toMatch(/differs from the recorded/);
    expect(startupProblems(devnet({ record: { ...devRecord, executableHash: null } })).join()).toMatch(/no executableHash/);
    expect(startupProblems(devnet({ record: { ...devRecord, programId: addr(9) } })).join()).toMatch(/names program/);
  });

  it("refuses a Config that is missing or names another keeper", () => {
    expect(startupProblems(devnet({ config: undefined })).join()).toMatch(/Config is not initialised/);
    expect(startupProblems(devnet({ config: { usdcMint: TEST_MINT, keeper: addr(8) } })).join()).toMatch(/Config\.keeper is/);
    expect(startupProblems(devnet({ record: { ...devRecord, config: { keeper: addr(8) } } })).join()).toMatch(/differs from the recorded/);
  });

  it("refuses a MarkMirror that is missing, foreign, or posts for another relayer", () => {
    expect(startupProblems(devnet({ mirror: undefined })).join()).toMatch(/not initialised/);
    expect(startupProblems(devnet({ mirror: { owner: addr(8), relayer: KEEPER } })).join()).toMatch(/not the program/);
    expect(startupProblems(devnet({ mirror: { owner: UNWICKED_PROGRAM_ID, relayer: addr(8) } })).join()).toMatch(/relayer is .*this keeper's key/);
    expect(startupProblems(devnet({ record: { ...devRecord, markMirror: addr(9) } })).join()).toMatch(/not the MarkMirror PDA/);
    expect(startupProblems(devnet({ record: { ...devRecord, relayer: addr(9) } })).join()).toMatch(/differs from the recorded/);
  });

  it("refuses a faucet key that is not the test mint's authority, or a mint that is not 6-decimal classic Token", () => {
    expect(startupProblems(devnet({ mint: { owner: TOKEN_PROGRAM, decimals: 6, authority: addr(8) } })).join()).toMatch(/mint authority is/);
    expect(startupProblems(devnet({ mint: { owner: addr(8), decimals: 6, authority: FAUCET } })).join()).toMatch(/classic Token program/);
    expect(startupProblems(devnet({ mint: { owner: TOKEN_PROGRAM, decimals: 9, authority: FAUCET } })).join()).toMatch(/9 decimals/);
    expect(startupProblems(devnet({ faucetSigner: addr(8) })).join()).toMatch(/faucet key .* differs from the recorded/);
    // faucet off: the mint is not looked at
    expect(startupProblems(devnet({ faucetSigner: undefined, mint: undefined }))).toEqual([]);
  });

  it("on the wrong cluster it reports that alone", () => {
    expect(startupProblems(devnet({ genesisHash: GENESIS_HASH.mainnet, programHash: undefined, config: undefined, mirror: undefined }))).toHaveLength(1);
  });
});

describe("api: network, relay, faucet", () => {
  const deps = (over: Record<string, unknown> = {}) => ({
    cfg: { corsOrigins: ["*"], trustProxy: false, trustedIpHeader: "x-ip", metaImageBase: "https://x/img" },
    store: new MemoryStore(), getSnapshot: () => undefined, oracle: new Map(), jobs: () => [], ...over,
  });
  const json = async (r: Response) => ({ status: r.status, body: (await r.json()) as any });
  const claim = (a: ReturnType<typeof createApp>, body: unknown, ip = "1.2.3.4") =>
    a.request("/faucet", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", "x-ip": ip } });

  it("/health shows the network, relay lag per market and faucet counters on devnet; mainnet health is unchanged", async () => {
    const relay = { markets: [{ symbol: "BTC", assetIndex: 1, result: "posted", mirrorLagSlots: 12n }], posts: 3, idleTicks: 1, rateLimited: 0 };
    const faucet = { claim: async () => ({}), info: () => ({}), stats: () => ({ enabled: true, claims24h: 2, remainingToday: 198 }) };
    const d = await json(await createApp(deps({ network: "devnet", relay: () => relay, faucet }) as never).request("/health"));
    expect(d.body).toMatchObject({ ok: true, network: "devnet", relay: { posts: 3, markets: [{ symbol: "BTC", mirrorLagSlots: "12" }] }, faucet: { claims24h: 2, remainingToday: 198 } });
    const m = await json(await createApp(deps() as never).request("/health"));
    expect(m.body.network).toBe("mainnet");
    expect(m.body).not.toHaveProperty("relay");
    expect(m.body).not.toHaveProperty("faucet");
  });

  it("/health shows the keeper's SOL and the demo wallet's test USDC on devnet", async () => {
    const wallets = { at: 1, keeper: "K", keeperLamports: "4500000000", faucetMinKeeperLamports: "1500000000", demo: "D", demoUsdc: "984880000", refills: 0 };
    const d = await json(await createApp(deps({ network: "devnet", wallets: () => wallets }) as never).request("/health"));
    expect(d.body.wallets).toEqual(wallets);
    expect((await json(await createApp(deps({ network: "devnet" }) as never).request("/health"))).body.wallets).toBeNull();
    expect((await json(await createApp(deps() as never).request("/health"))).body).not.toHaveProperty("wallets");
  });

  it("/health says why the faucet is off", async () => {
    const d = await json(await createApp(deps({ network: "devnet", faucetOff: "no faucet keypair" }) as never).request("/health"));
    expect(d.body.faucet).toEqual({ enabled: false, reason: "no faucet keypair" });
  });

  it("/config adds the mirror, relayer, test mint and faucet info on devnet", async () => {
    const info = { programId: "P", cluster: "devnet", lookupTable: () => "L", keeper: "K", markMirror: "MM", relayer: "RL", usdcMint: "TM" };
    const faucet = { claim: async () => ({}), info: () => ({ enabled: true, usdcPerClaim: "1000000000" }), stats: () => ({}) };
    const d = await json(await createApp(deps({ network: "devnet", info, faucet }) as never).request("/config"));
    expect(d.body).toMatchObject({ network: "devnet", markMirror: "MM", relayer: "RL", testUsdcMint: "TM", faucet: { enabled: true, usdcPerClaim: "1000000000" } });
    const m = await json(await createApp(deps({ info }) as never).request("/config"));
    expect(m.body.network).toBe("mainnet");
    expect(m.body).not.toHaveProperty("faucet");
  });

  it("POST /faucet: 200 with the claim, 400 on a bad body or unknown client, 429 and 502 from the service", async () => {
    const seen: unknown[] = [];
    let next: () => Promise<unknown> = async () => ({ wallet: "W", usdc: "1000000000", sol: "0", signature: "S", explorer: "E", nextClaimAt: "T" });
    const faucet = { claim: async (r: unknown) => { seen.push(r); return next(); }, info: () => ({ enabled: true }), stats: () => ({}) };
    const a = createApp(deps({ network: "devnet", faucet }) as never);
    const ok = await json(await claim(a, { wallet: " W " }));
    expect(ok).toMatchObject({ status: 200, body: { signature: "S" } });
    expect(seen).toEqual([{ wallet: "W", ip: "1.2.3.4" }]);
    expect((await json(await claim(a, { nope: 1 }))).status).toBe(400);
    expect((await json(await claim(a, "not json"))).status).toBe(400);
    const noIp = await json(await a.request("/faucet", { method: "POST", body: JSON.stringify({ wallet: "W" }), headers: { "content-type": "application/json" } }));
    expect(noIp).toMatchObject({ status: 400, body: { error: "ClientIpUnknown" } });
    next = async () => { throw new FaucetError(429, "this wallet already claimed", "RateLimited", { limit: "wallet", retryAfterSecs: 60 }); };
    expect(await json(await claim(a, { wallet: "W" }))).toMatchObject({ status: 429, body: { error: "RateLimited", limit: "wallet", retryAfterSecs: 60 } });
    next = async () => { throw new Error("rpc secret detail"); };
    const f = await json(await claim(a, { wallet: "W" }));
    expect(f.status).toBe(502);
    expect(JSON.stringify(f.body)).not.toMatch(/secret/);
  });

  it("the faucet is 503 when off, and GET /faucet says so", async () => {
    const a = createApp(deps({ network: "devnet", faucetOff: "FAUCET_ENABLED=0" }) as never);
    expect(await json(await claim(a, { wallet: "W" }))).toMatchObject({ status: 503, body: { error: "FaucetDisabled" } });
    expect((await json(await a.request("/faucet"))).body).toEqual({ enabled: false, disabledReason: "FAUCET_ENABLED=0" });
  });
});

describe("indexer", () => {
  it("a lone post_marks is not worth a getTransaction; anything else is", () => {
    expect(isRelayOnly(["Program uWea invoke [1]", "Program log: Instruction: PostMarks", "Program uWea success"])).toBe(true);
    expect(isRelayOnly(["Program log: Instruction: PostMarks", "Program log: Instruction: Buy"])).toBe(false);
    expect(isRelayOnly(["Program log: Instruction: Buy"])).toBe(false);
    expect(isRelayOnly(undefined)).toBe(false);
  });
});

describe("startup reads", () => {
  const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
  const KEEPER = addr(1);
  const FAUCET = addr(2);
  const TEST_MINT = addr(3);
  const PROGRAM_DATA = addr(4);
  const enc = getAddressEncoder();
  const elf = Uint8Array.from([7, 8, 9, 0, 1]);

  function rpc(genesis: string, calls: string[]) {
    const accounts = new Map<string, { owner: Address; data: Uint8Array }>();
    const programAccount = new Uint8Array(36);
    programAccount.set(enc.encode(PROGRAM_DATA), 4);
    accounts.set(UNWICKED_PROGRAM_ID, { owner: addr(20), data: programAccount });
    const pd = new Uint8Array(PROGRAM_DATA_HEADER + elf.length + 6); // trailing zero padding
    pd.set(elf, PROGRAM_DATA_HEADER);
    accounts.set(PROGRAM_DATA, { owner: addr(20), data: pd });
    accounts.set(MARK_MIRROR_ADDRESS, { owner: UNWICKED_PROGRAM_ID, data: mirrorData([], KEEPER) });
    const mint = new Uint8Array(82);
    new DataView(mint.buffer).setUint32(0, 1, true);
    mint.set(enc.encode(FAUCET), 4);
    mint[44] = 6;
    accounts.set(TEST_MINT, { owner: TOKEN_PROGRAM, data: mint });
    return {
      getGenesisHash: () => ({ send: async () => genesis }),
      getAccountInfo: (a: Address) => ({
        send: async () => {
          calls.push(a);
          const x = accounts.get(a);
          return { value: x ? { owner: x.owner, data: [Buffer.from(x.data).toString("base64"), "base64"] } : null };
        },
      }),
    } as never;
  }
  const record: DeploymentRecord = { testUsdcMint: TEST_MINT };

  it("hashes the executable without its zero padding, and reads the mirror relayer and the mint authority", async () => {
    const calls: string[] = [];
    const f = await readStartupFacts({
      network: "devnet", rpc: rpc(GENESIS_HASH.devnet, calls), mainnetRpc: rpc(GENESIS_HASH.mainnet, []), record, keeper: KEEPER, faucetSigner: FAUCET,
    });
    expect(f.programHash).toBe(sha(Uint8Array.from([7, 8, 9, 0, 1])));
    expect(f.mainnetReadGenesisHash).toBe(GENESIS_HASH.mainnet);
    expect(f.mirror).toEqual({ owner: UNWICKED_PROGRAM_ID, relayer: KEEPER });
    expect(f.mint).toEqual({ owner: TOKEN_PROGRAM, decimals: 6, authority: FAUCET });
    expect(f.config).toBeUndefined(); // no Config account in this fake
  });

  it("reads nothing else from a cluster that is the wrong one", async () => {
    const calls: string[] = [];
    const f = await readStartupFacts({ network: "devnet", rpc: rpc(GENESIS_HASH.mainnet, calls), mainnetRpc: rpc(GENESIS_HASH.mainnet, []), record, keeper: KEEPER });
    expect(calls).toEqual([]);
    expect(f.programHash).toBeUndefined();
    await expect(verifyStartup({ network: "devnet", rpc: rpc(GENESIS_HASH.mainnet, calls), mainnetRpc: rpc(GENESIS_HASH.mainnet, []), record, keeper: KEEPER })).rejects.toThrow(/refusing to start \(NETWORK=devnet\)/);
  });
});

describe("sanitizeError", () => {
  it("strips URLs and key query strings", () => {
    expect(sanitizeError("GET https://rpc.example/v2/KEY failed")).toBe("GET <url> failed");
    expect(sanitizeError("bad key=abc&x=1 ?api-key=SEC&y")).toBe("bad key=abc&x=1 ?api-key=<redacted>&y");
    expect(sanitizeError("plain 429")).toBe("plain 429");
  });
});
