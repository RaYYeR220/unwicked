import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { generateKeypairFile } from "../lib/keys.ts";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { CACHE_FRESH_SLOTS, GENESIS_HASH, MARK_MIRROR_ADDRESS, TOKEN_PROGRAM, UNWICKED_PROGRAM_ID, type MirrorEntry } from "@unwicked/sdk";
import {
  DEVNET_MARKETS,
  DEVNET_MAX_OPEN_NOTIONAL_USD,
  DEVNET_SEED_USDC,
  clusterProblems,
  configProblems,
  isBenignSkip,
  selectPostable,
} from "../lib/devnet.ts";
import { type DevnetPlanOptions, planDevnetSteps } from "../lib/devnet-plan.ts";
import { type DevnetState, parseMint } from "../lib/devnet-state.ts";
import { type DevnetExpect, evaluateDevnet } from "../lib/verify-devnet-lines.ts";
import { type DevnetDeploymentsFile, checkRecordedHash, mergeDevnetDeployments } from "../lib/deployments.ts";
import { DEFAULTS, LAUNCH_MARKETS, parsePhoenixMarkets } from "../lib/markets.ts";
import { MAP_ENTRY_LEN, MAP_HEADER_LEN, entryRange, parseMarkEntry } from "../lib/perp-map.ts";
import { DEPLOYER } from "../lib/constants.ts";
import { exitCode, formatLine } from "../lib/verify-lines.ts";

const A = (s: string) => s as Address;
const NOW = 1_800_000_000;
const KEEPER = "Keeper1111111111111111111111111111111111111";
const RISK = "Risk11111111111111111111111111111111111111";
const FAUCET = "Faucet111111111111111111111111111111111111";
const MINT = "Mint1111111111111111111111111111111111111";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

const saved = parsePhoenixMarkets((JSON.parse(readFileSync(join(__dirname, "../data/phoenix-launch-markets.json"), "utf8")) as { markets: unknown[] }).markets);

const symBytes = (s: string) => {
  const b = new Uint8Array(16);
  b.set(new TextEncoder().encode(s));
  return b;
};

/** A Phoenix PerpAssetMap entry as the relay reads it (offsets from programs/unwicked/src/phoenix/read.rs). */
function mapEntryBytes(symbol: string, o: { market: Uint8Array; tick: bigint; assetId: number; decimals: number; markSlot: bigint; markTicks: bigint }): Uint8Array {
  const e = new Uint8Array(MAP_ENTRY_LEN);
  const dv = new DataView(e.buffer);
  e.set(symBytes(symbol), 0);
  dv.setBigUint64(32, o.markSlot, true);
  dv.setBigUint64(40, o.markTicks, true);
  e.set(o.market, 920);
  dv.setBigUint64(952, o.tick, true);
  dv.setUint16(960, o.assetId & 0xffff, true);
  dv.setInt8(962, o.decimals);
  dv.setUint16(964, o.assetId >>> 16, true);
  return e;
}
const marketBytes = (n: number) => new Uint8Array(32).fill(n);

describe("map entry marks", () => {
  const e = mapEntryBytes("BTC", { market: marketBytes(7), tick: 100n, assetId: 1, decimals: 4, markSlot: 477_000_000n, markTicks: 4_303_000n });
  const map = new Uint8Array(MAP_HEADER_LEN + 3 * MAP_ENTRY_LEN);
  map.set(e, MAP_HEADER_LEN + 2 * MAP_ENTRY_LEN);

  it("reads the mark and identity from the whole map or from a one-entry slice alike", () => {
    const whole = parseMarkEntry(map, 2)!;
    const sliced = parseMarkEntry(e, 2, true)!;
    expect(whole).toEqual(sliced);
    expect(whole).toMatchObject({ slot: 2, symbol: "BTC", tickSize: 100n, assetId: 1, baseLotDecimals: 4, markSlot: 477_000_000n, markTicks: 4_303_000n });
    expect(whole.symbolBytes).toEqual(symBytes("BTC"));
  });
  it("the slice range is one entry after the 48-byte header", () => {
    expect(entryRange(0)).toEqual({ offset: 48, length: 1584 });
    expect(entryRange(105)).toEqual({ offset: 48 + 105 * 1584, length: 1584 });
  });
  it("a tombstoned or short entry is not a live perp", () => {
    const dead = e.slice();
    dead[1466] = 1;
    expect(parseMarkEntry(dead, 0, true)).toBeUndefined();
    expect(parseMarkEntry(e.subarray(0, 100), 0, true)).toBeUndefined();
  });
});

describe("devnet table and guards", () => {
  it("is the launch table with a $50,000 cap per market (N9), nothing else changed", () => {
    expect(DEVNET_MARKETS).toHaveLength(10);
    for (const [i, r] of DEVNET_MARKETS.entries()) {
      expect(r.maxOpenNotionalUsd).toBe(DEVNET_MAX_OPEN_NOTIONAL_USD);
      expect({ ...r, maxOpenNotionalUsd: 0 }).toEqual({ ...LAUNCH_MARKETS[i]!, maxOpenNotionalUsd: 0 });
    }
    expect(DEVNET_SEED_USDC).toBe(100_000n * 1_000_000n);
  });
  it("the mark window must stay inside the mirror's step window", () => {
    expect(configProblems(DEFAULTS)).toEqual([]);
    expect(DEFAULTS.markFreshSlots).toBeLessThanOrEqual(BigInt(CACHE_FRESH_SLOTS));
    expect(configProblems({ markFreshSlots: 151n })[0]).toMatch(/exceeds the mirror's step window of 150/);
  });
  it("refuses a cluster that is not the wanted one, whatever the url says", () => {
    expect(clusterProblems(GENESIS_HASH.devnet, "devnet")).toEqual([]);
    expect(clusterProblems(GENESIS_HASH.mainnet, "devnet")[0]).toMatch(/is mainnet, expected devnet/);
    expect(clusterProblems(GENESIS_HASH.devnet, "mainnet")[0]).toMatch(/is devnet, expected mainnet/);
    expect(clusterProblems("4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY", "devnet")[0]).toMatch(/unknown cluster/);
  });
  it("the recorded-hash gate names the devnet file", () => {
    expect(checkRecordedHash(null, "a".repeat(64), "deployments/devnet.json").join()).toMatch(/deployments\/devnet\.json has no executableHash/);
    expect(checkRecordedHash(null, "a".repeat(64)).join()).toMatch(/deployments\/mainnet\.json has no executableHash/);
  });
});

describe("selectPostable (the relay's fail-closed choice)", () => {
  const mapEntry = (symbol: string, slot: number, markSlot: bigint, markTicks = 1_000_000n) => {
    const id = saved.find((m) => m.symbol === symbol)!;
    return parseMarkEntry(
      mapEntryBytes(symbol, { market: marketBytes(slot + 1), tick: id.tickSize, assetId: id.assetId, decimals: id.baseLotsDecimals, markSlot, markTicks }),
      slot,
      true,
    )!;
  };
  const entries = (over: Record<string, ReturnType<typeof mapEntry>> = {}) =>
    new Map(Object.entries({ BTC: mapEntry("BTC", 1, 1_000_000n - 5n), ETH: mapEntry("ETH", 2, 1_000_000n - 10n), ...over }));
  const base = { symbols: ["BTC", "ETH"], mainnetSlot: 1_000_000n, devnetSlot: 5_000n, mirror: [] as MirrorEntry[] };
  const mirrorOf = (e: ReturnType<typeof mapEntry>, over: Partial<MirrorEntry> = {}): MirrorEntry => ({
    assetIndex: e.slot, symbol: e.symbolBytes, marketAccount: e.marketAccount as Address, tickSize: e.tickSize, assetId: e.assetId,
    baseLotDecimals: e.baseLotDecimals, markTicks: e.markTicks, sourceSlot: e.markSlot - 10n, postedSlot: 4_000n, ...over,
  });

  it("posts every fresh entry of a first post, static fields copied from the map", () => {
    const r = selectPostable({ ...base, entries: entries() });
    expect(r.skipped).toEqual([]);
    expect(r.posts.map((p) => p.symbol)).toEqual(["BTC", "ETH"]);
    expect(r.posts[0]!.post).toMatchObject({ assetIndex: 1, markTicks: 1_000_000n, sourceSlot: 999_995n, assetId: saved[0]!.assetId, baseLotDecimals: saved[0]!.baseLotsDecimals });
    expect(r.posts[0]!.ageSlots).toBe(5n);
  });
  it("leaves out a mainnet mark older than 150 slots, and a missing or zero one (devnet sales for it halt)", () => {
    const r = selectPostable({ ...base, symbols: ["BTC", "ETH", "SOL"], entries: entries({ BTC: mapEntry("BTC", 1, 1_000_000n - 151n), ETH: mapEntry("ETH", 2, 999_999n, 0n) }) });
    expect(r.posts).toEqual([]);
    expect(r.skipped.map((s) => s.symbol)).toEqual(["BTC", "ETH", "SOL"]);
    expect(r.skipped[0]!.reason).toMatch(/151 slots old \(limit 150\)/);
    expect(r.skipped[1]!.reason).toMatch(/mark is 0/);
    expect(r.skipped[2]!.reason).toMatch(/not in Phoenix/);
    // exactly at the limit still posts
    expect(selectPostable({ ...base, symbols: ["BTC"], entries: entries({ BTC: mapEntry("BTC", 1, 1_000_000n - 150n) }) }).posts).toHaveLength(1);
  });
  it("leaves out an entry whose mainnet mark did not advance", () => {
    const btc = entries().get("BTC")!;
    for (const sourceSlot of [btc.markSlot, btc.markSlot + 1n]) {
      const r = selectPostable({ ...base, symbols: ["BTC"], entries: entries(), mirror: [mirrorOf(btc, { sourceSlot })] });
      expect(r.posts).toEqual([]);
      expect(r.skipped[0]!.reason).toMatch(/has not advanced/);
    }
  });
  it("leaves out an entry the mirror already wrote this devnet slot (a second post reverts the whole call)", () => {
    const btc = entries().get("BTC")!;
    const r = selectPostable({ ...base, symbols: ["BTC", "ETH"], entries: entries(), mirror: [mirrorOf(btc, { postedSlot: 5_000n })] });
    expect(r.posts.map((p) => p.symbol)).toEqual(["ETH"]);
    expect(r.skipped[0]!.reason).toMatch(/already written in this devnet slot/);
  });
  it("applies the 10% step bound inside the 150-slot window and none after a gap", () => {
    const btc = entries().get("BTC")!;
    const moved = (pct: bigint) => ({ BTC: { ...btc, markTicks: (1_000_000n * (100n + pct)) / 100n } });
    const within = (ticks: bigint) => selectPostable({ ...base, symbols: ["BTC"], entries: new Map(Object.entries({ BTC: { ...btc, markTicks: ticks } })), mirror: [mirrorOf(btc, { markTicks: 1_000_000n, postedSlot: 4_900n })] });
    expect(within(1_100_000n).posts).toHaveLength(1); // exactly +10%
    expect(within(900_000n).posts).toHaveLength(1); // exactly -10%
    expect(within(1_100_001n).skipped[0]!.reason).toMatch(/10% step bound/);
    expect(within(899_999n).skipped[0]!.reason).toMatch(/10% step bound/);
    // the mirror's mark was posted 151 devnet slots ago: re-anchor freely
    const gap = selectPostable({ ...base, symbols: ["BTC"], entries: new Map(Object.entries(moved(50n))), mirror: [mirrorOf(btc, { markTicks: 1_000_000n, postedSlot: 5_000n - 151n })] });
    expect(gap.posts).toHaveLength(1);
    // 150 slots ago still counts as inside the window (the program uses <=)
    const edge = selectPostable({ ...base, symbols: ["BTC"], entries: new Map(Object.entries(moved(50n))), mirror: [mirrorOf(btc, { markTicks: 1_000_000n, postedSlot: 5_000n - 150n })] });
    expect(edge.posts).toEqual([]);
  });
  it("leaves out an entry whose static fields differ from the mirror's", () => {
    const btc = entries().get("BTC")!;
    for (const over of [{ tickSize: btc.tickSize + 1n }, { assetId: btc.assetId + 1 }, { baseLotDecimals: btc.baseLotDecimals + 1 }, { marketAccount: A("Other1111111111111111111111111111111111111") }]) {
      const r = selectPostable({ ...base, symbols: ["BTC"], entries: entries(), mirror: [mirrorOf(btc, over)] });
      expect(r.posts).toEqual([]);
      expect(r.skipped[0]!.reason).toMatch(/static fields differ/);
    }
  });
});

describe("planDevnetSteps", () => {
  const rows = DEVNET_MARKETS;
  const opts = (o: Partial<DevnetPlanOptions> = {}): DevnetPlanOptions => ({
    rows, keeper: KEEPER, riskAuthority: RISK, deployer: DEPLOYER, missingKeyFiles: [], faucet: FAUCET, testMint: MINT,
    seedUsdc: DEVNET_SEED_USDC, demoSolLamports: 100_000_000n, demoUsdc: 1_000_000_000n, lookupTable: "missing",
    marks: { postable: rows.map((r) => r.symbol), skipped: [] }, ...o,
  });
  const state = (over: Partial<DevnetState> = {}): DevnetState => ({
    nowSecs: NOW, slot: 1_000n, program: { deployed: true, upgradeAuthority: DEPLOYER }, vaultUsdcBalance: 0n, shareSupply: 0n, deployerShares: 0n,
    derived: { vaultUsdc: A("vu"), shareMint: A("sm") }, testMint: { exists: false, supply: 0n }, deployerUsdc: 0n, demo: { sol: 0n, usdc: 0n },
    markets: rows.map((r) => ({ symbol: r.symbol, address: A(`m-${r.symbol}`) })), series: [], ...over,
  });
  const goodMint = { exists: true, owner: A(TOKEN_PROGRAM), decimals: 6, mintAuthority: A(FAUCET), freezeAuthority: null, supply: 0n };
  const status = (plan: ReturnType<typeof planDevnetSteps>, id: string) => plan.find((p) => p.id === id)!;
  const mirrorEntry = (symbol: string, i: number): MirrorEntry => ({
    assetIndex: i, symbol: symBytes(symbol), marketAccount: A(`pm-${symbol}`), tickSize: 100n, assetId: i + 1, baseLotDecimals: 4, markTicks: 5n, sourceSlot: 9n, postedSlot: 990n,
  });

  it("lays the steps out in run order", () => {
    const ids = planDevnetSteps(state(), opts()).map((p) => p.id);
    expect(ids.slice(0, 8)).toEqual(["keys", "test_usdc", "init_config", "init_vault", "init_mark_mirror", "post_marks", "mint_seed", "seed_deposit"]);
    expect(ids.filter((i) => i.startsWith("add_market"))).toHaveLength(10);
    expect(ids.filter((i) => i.startsWith("series:"))).toHaveLength(20);
    expect(ids.slice(-2)).toEqual(["lookup_table", "demo_wallet"]);
    // no Phoenix hedger, collateral or risk-push step on devnet
    expect(ids.some((i) => /hedger|collateral|set_risk/.test(i))).toBe(false);
  });
  it("blocks every chain-side step before the program is deployed, but still creates keys and the mint", () => {
    const plan = planDevnetSteps(state({ program: { deployed: false } }), opts({ missingKeyFiles: ["faucet.json"] }));
    expect(status(plan, "keys").status).toBe("todo");
    expect(status(plan, "test_usdc").status).toBe("todo");
    for (const id of ["init_config", "init_vault", "init_mark_mirror", "post_marks", "seed_deposit", "add_market:BTC", "series:BTC:daily", "lookup_table"]) {
      expect(status(plan, id)).toMatchObject({ status: "blocked", reason: "program not deployed on this cluster" });
    }
  });
  it("a Token-2022 or freezable mint is never adopted", () => {
    expect(status(planDevnetSteps(state({ testMint: { ...goodMint, owner: A("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb") } }), opts()), "test_usdc").status).toBe("blocked");
    expect(status(planDevnetSteps(state({ testMint: { ...goodMint, freezeAuthority: A("Frz") } }), opts()), "test_usdc").status).toBe("blocked");
  });
  it("a mint with another authority or decimals is never adopted", () => {
    expect(status(planDevnetSteps(state({ testMint: goodMint }), opts()), "test_usdc").status).toBe("done");
    expect(status(planDevnetSteps(state({ testMint: { ...goodMint, mintAuthority: A("x") } }), opts()), "test_usdc").status).toBe("blocked");
    expect(status(planDevnetSteps(state({ testMint: { ...goodMint, decimals: 9 } }), opts()), "test_usdc").status).toBe("blocked");
  });
  it("init_config needs the upgrade authority, both keys and a mark window inside the step window; and keeps its mint", () => {
    expect(status(planDevnetSteps(state({ program: { deployed: true, upgradeAuthority: A("someone") } }), opts()), "init_config").status).toBe("blocked");
    expect(status(planDevnetSteps(state(), opts({ keeper: undefined })), "init_config").status).toBe("blocked");
    expect(status(planDevnetSteps(state(), opts({ configProblems: ["mark_fresh_slots 200 exceeds"] })), "init_config").reason).toMatch(/exceeds/);
    expect(status(planDevnetSteps(state(), opts()), "init_config")).toMatchObject({ status: "todo", reason: "after test_usdc" });
    expect(status(planDevnetSteps(state({ testMint: goodMint }), opts()), "init_config")).toMatchObject({ status: "todo" });
    expect(status(planDevnetSteps(state({ config: { usdcMint: A(MINT) } as never }), opts()), "init_config").status).toBe("done");
    expect(status(planDevnetSteps(state({ config: { usdcMint: A("OtherMint") } as never }), opts()), "init_config").status).toBe("blocked");
  });
  it("the first post_marks is todo with fresh marks, blocked without any, done once all ten are mirrored", () => {
    expect(status(planDevnetSteps(state(), opts()), "post_marks")).toMatchObject({ status: "todo" });
    expect(status(planDevnetSteps(state(), opts({ marks: { postable: [], skipped: [{ symbol: "BTC", reason: "stale" }] } })), "post_marks").status).toBe("blocked");
    expect(status(planDevnetSteps(state(), opts({ marks: { postable: [], skipped: [], unavailable: "rpc down" } })), "post_marks").reason).toMatch(/rpc down/);
    const mirror = { relayer: A(KEEPER), bump: 255, entries: rows.map((r, i) => mirrorEntry(r.symbol, i)) };
    const plan = planDevnetSteps(state({ mirror, mirrorOwner: UNWICKED_PROGRAM_ID }), opts({ marks: { postable: [], skipped: [] } }));
    expect(status(plan, "post_marks").status).toBe("done");
    expect(status(plan, "init_mark_mirror").status).toBe("done");
    expect(status(plan, "add_market:BTC").status).toBe("todo");
    expect(plan.find((p) => p.id === "set_mark_relayer")).toBeUndefined();
  });
  it("add_market waits for a mirror entry and is blocked when its mark can never be posted", () => {
    const plan = planDevnetSteps(state(), opts({ marks: { postable: ["BTC"], skipped: [{ symbol: "ETH", reason: "mainnet mark is 400 slots old" }] } }));
    expect(status(plan, "add_market:BTC")).toMatchObject({ status: "todo", reason: "after post_marks" });
    expect(status(plan, "add_market:ETH").status).toBe("blocked");
    expect(status(plan, "add_market:ETH").reason).toMatch(/400 slots old/);
  });
  it("a mirror owned by something else, or with another relayer, is not adopted silently", () => {
    const mirror = { relayer: A("OtherRelayer"), bump: 255, entries: [] };
    expect(status(planDevnetSteps(state({ mirror, mirrorOwner: A("Sys") }), opts()), "init_mark_mirror").status).toBe("blocked");
    const plan = planDevnetSteps(state({ mirror, mirrorOwner: UNWICKED_PROGRAM_ID }), opts());
    expect(status(plan, "set_mark_relayer")).toMatchObject({ status: "todo" });
  });
  it("mints the seed once, then deposits it", () => {
    expect(status(planDevnetSteps(state({ testMint: goodMint }), opts()), "mint_seed").status).toBe("todo");
    expect(status(planDevnetSteps(state({ testMint: goodMint, deployerUsdc: DEVNET_SEED_USDC }), opts()), "mint_seed").status).toBe("done");
    expect(status(planDevnetSteps(state({ testMint: goodMint, deployerShares: 5n }), opts()), "mint_seed").status).toBe("done");
    expect(status(planDevnetSteps(state({ deployerShares: 5n }), opts()), "seed_deposit").status).toBe("done");
    expect(status(planDevnetSteps(state(), opts({ seedUsdc: 0n })), "seed_deposit").reason).toMatch(/--seed-usdc/);
  });
  it("is idempotent: a finished launch plans nothing", () => {
    const mirror = { relayer: A(KEEPER), bump: 255, entries: rows.map((r, i) => mirrorEntry(r.symbol, i)) };
    const markets = rows.map((r) => ({ symbol: r.symbol, address: A(`m-${r.symbol}`), market: { liveSeries: [A(`s-${r.symbol}-d`), A(`s-${r.symbol}-w`)] } as never }));
    const series = rows.flatMap((r) => [
      { address: A(`s-${r.symbol}-d`), series: { kind: 0, status: 0, expiryTs: BigInt(NOW + 86_400), market: A(`m-${r.symbol}`) } },
      { address: A(`s-${r.symbol}-w`), series: { kind: 1, status: 0, expiryTs: BigInt(NOW + 5 * 86_400), market: A(`m-${r.symbol}`) } },
    ]);
    const st = state({ testMint: goodMint, config: { usdcMint: A(MINT) } as never, vault: {} as never, mirror, mirrorOwner: UNWICKED_PROGRAM_ID, deployerShares: 5n, markets, series: series as never, demo: { sol: 100_000_000n, usdc: 1_000_000_000n } });
    const plan = planDevnetSteps(st, opts({ lookupTable: "complete", marks: { postable: [], skipped: [] } }));
    expect(plan.filter((p) => p.status !== "done")).toEqual([]);
  });
  it("tops the demo wallet up only when it is short", () => {
    expect(status(planDevnetSteps(state(), opts()), "demo_wallet").status).toBe("todo");
    expect(status(planDevnetSteps(state({ demo: { sol: 95_000_000n, usdc: 1_000_000_000n } }), opts()), "demo_wallet").status).toBe("done");
    expect(status(planDevnetSteps(state({ demo: { sol: 95_000_000n, usdc: 5n } }), opts()), "demo_wallet").status).toBe("todo");
  });
});

describe("parseMint", () => {
  it("reads authority, decimals, supply and freeze authority from a mint account", () => {
    const d = new Uint8Array(82);
    const dv = new DataView(d.buffer);
    dv.setUint32(0, 1, true);
    d.set(new Uint8Array(32).fill(3), 4);
    dv.setBigUint64(36, 77n, true);
    d[44] = 6;
    d[45] = 1;
    const m = parseMint({ lamports: 1n, owner: A(TOKEN_PROGRAM), executable: false, data: d });
    expect(m).toMatchObject({ exists: true, owner: TOKEN_PROGRAM, decimals: 6, supply: 77n, freezeAuthority: null });
    expect(m.mintAuthority).toBe("CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8");
    expect(parseMint(undefined)).toEqual({ exists: false, owner: undefined, supply: 0n });
  });
});

describe("devnet deployments file", () => {
  const upd = {
    admin: DEPLOYER as string, keeper: KEEPER, riskAuthority: RISK, relayer: KEEPER, faucet: FAUCET, testUsdcMint: MINT, deployer: DEPLOYER as string,
    programId: UNWICKED_PROGRAM_ID as string, markMirror: MARK_MIRROR_ADDRESS as string, pdas: { config: "c", vault: "v", vaultUsdc: "vu", shareMint: "sm" },
    markets: { BTC: "m" }, demoWallet: "demo", lookupTable: "LUT", signatures: ["s1", "s2"], failed: false, now: "t",
  };
  it("keeps the recorded build hash and never takes it from the chain", () => {
    const cur: DevnetDeploymentsFile = { executableHash: "ab".repeat(32), signatures: { deploy: "dep", init: ["s1"], smoke: ["x"] } };
    const next = mergeDevnetDeployments(cur, upd);
    expect(next.executableHash).toBe("ab".repeat(32));
    expect(next.cluster).toBe("devnet");
    expect(next.status).toBe("initialized");
    expect(next.signatures).toEqual({ deploy: "dep", init: ["s1", "s2"], smoke: ["x"] });
    expect(next).toMatchObject({ relayer: KEEPER, faucet: FAUCET, testUsdcMint: MINT, markMirror: MARK_MIRROR_ADDRESS, lookupTable: "LUT" });
    expect(mergeDevnetDeployments({}, upd).executableHash).toBeNull();
    expect(mergeDevnetDeployments(cur, { ...upd, failed: true }).status).toBe("init-partial");
  });
  it("the committed template has the devnet build hash and the deterministic addresses", () => {
    const t = JSON.parse(readFileSync(join(__dirname, "../../deployments/devnet.json"), "utf8")) as DevnetDeploymentsFile;
    expect(t.cluster).toBe("devnet");
    expect(t.programId).toBe(UNWICKED_PROGRAM_ID);
    expect(t.executableHash).toMatch(/^[0-9a-f]{64}$/);
    expect(t.markMirror).toBe(MARK_MIRROR_ADDRESS);
    expect(Object.keys(t.markets ?? {})).toEqual(LAUNCH_MARKETS.map((m) => m.symbol));
  });
});

describe("send path helpers", () => {
  it("only 'nothing to create' is a benign skip; every other unbuilt step fails the run", () => {
    expect(isBenignSkip("BTC daily: nothing to create (slots full or calendar says no)")).toBe(true);
    for (const r of ["needs Config and Vault on chain", "BTC: no mirror entry yet (post_marks first)", "BTC: symbol must be 1-16 chars of A-Z0-9", "nothing postable: BTC (stale)"]) expect(isBenignSkip(r), r).toBe(false);
  });
  it("generateKeypairFile writes a 64-byte keypair once, mode 600, and never overwrites", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keys-"));
    const p = join(dir, "sub", "faucet.json");
    const k = await generateKeypairFile(p);
    const bytes = JSON.parse(readFileSync(p, "utf8")) as number[];
    expect(bytes).toHaveLength(64);
    expect((await createKeyPairSignerFromBytes(Uint8Array.from(bytes))).address).toBe(k.address);
    if (process.platform !== "win32") expect(statSync(p).mode & 0o777).toBe(0o600);
    const before = readFileSync(p, "utf8");
    await expect(generateKeypairFile(p)).rejects.toThrow(/EEXIST/);
    expect(readFileSync(p, "utf8")).toBe(before);
  });
});

describe("evaluateDevnet", () => {
  const rows = DEVNET_MARKETS;
  const mirrorEntryFor = (r: (typeof rows)[number], i: number, over: Partial<MirrorEntry> = {}): MirrorEntry => ({
    assetIndex: i, symbol: symBytes(r.symbol), marketAccount: A(`pm-${r.symbol}`), tickSize: 100n, assetId: i + 1, baseLotDecimals: 4, markTicks: 5_000_000n,
    sourceSlot: 9n, postedSlot: 990n, ...over,
  });
  const marketOf = (r: (typeof rows)[number], i: number) => ({
    symbol: symBytes(r.symbol), phoenixMarket: A(`pm-${r.symbol}`), assetIndex: i, tickSize: 100n, baseLotsDecimals: 4, isolatedSub: r.isolatedSub, hedgeBandUsdc: BigInt(r.hedgeBandUsd) * 1_000_000n,
    maxHedgeStepLots: 5n, slippageBps: DEFAULTS.slippageBps, maxLev: r.maxLev, spacingBps: r.spacingBps, gapBps: r.gapBps, maxOpenNotionalUsdc: BigInt(r.maxOpenNotionalUsd) * 1_000_000n,
    vol: { sigmaAtmPpm: r.sigmaInitPpm, skewPutPpm: 0n, skewCallPpm: 0n }, sigmaMinPpm: r.sigmaMinPpm, sigmaMaxPpm: r.sigmaMaxPpm, spreadBps: DEFAULTS.spreadBps,
    minFeeBps: DEFAULTS.minFeeBps, fundingPpmPerHour: 0n, paramsTs: BigInt(NOW - 60), liveSeries: [A(`s-${r.symbol}`), A("11111111111111111111111111111111"), A("11111111111111111111111111111111"), A("11111111111111111111111111111111")],
  });
  const config = {
    admin: A(DEPLOYER), keeper: A(KEEPER), riskAuthority: A(RISK), usdcMint: A(MINT), paused: false, markFreshSlots: DEFAULTS.markFreshSlots, cacheFreshSlots: DEFAULTS.cacheFreshSlots,
    navFreshSlots: DEFAULTS.navFreshSlots, paramsStaleSecs: DEFAULTS.paramsStaleSecs, stressCapBps: DEFAULTS.stressCapBps, marketCount: rows.length,
    markets: [...rows.map((r) => A(`m-${r.symbol}`)), ...Array.from({ length: 2 }, () => A("11111111111111111111111111111111"))],
  };
  const good = (): DevnetState => ({
    nowSecs: NOW, slot: 1_000n,
    program: { deployed: true, programDataAddress: A("pd"), upgradeAuthority: A(DEPLOYER), hash: "ab".repeat(32) },
    config: config as never, vault: { usdc: A("vu"), shareMint: A("sm") } as never, vaultUsdcBalance: 100_000_000_000n, shareSupply: 100_000_000_000n, deployerShares: 100_000_000_000n,
    shareMintOwner: A(TOKEN_2022), derived: { vaultUsdc: A("vu"), shareMint: A("sm") },
    mirror: { relayer: A(KEEPER), bump: 255, entries: rows.map((r, i) => mirrorEntryFor(r, i)) }, mirrorOwner: UNWICKED_PROGRAM_ID,
    testMint: { exists: true, owner: A(TOKEN_PROGRAM), decimals: 6, mintAuthority: A(FAUCET), freezeAuthority: null, supply: 101_000_000_000n },
    deployerUsdc: 0n, demo: { sol: 100_000_000n, usdc: 1_000_000_000n },
    markets: rows.map((r, i) => ({ symbol: r.symbol, address: A(`m-${r.symbol}`), market: marketOf(r, i) as never })),
    series: rows.map((r) => ({ address: A(`s-${r.symbol}`), series: { kind: 0, status: 0, expiryTs: BigInt(NOW + 86_400), market: A(`m-${r.symbol}`) } as never })),
  });
  const expectOk = (over: Partial<DevnetExpect> = {}): DevnetExpect => ({
    genesisHash: GENESIS_HASH.devnet, deployer: DEPLOYER, programHash: "ab".repeat(32), programId: UNWICKED_PROGRAM_ID, keeper: KEEPER, riskAuthority: RISK, relayer: KEEPER,
    faucet: FAUCET, testUsdcMint: MINT, markMirror: MARK_MIRROR_ADDRESS, demoWallet: "Demo1111", markets: rows, txs: [{ signature: "sig1111", status: "ok" }],
    lookupTable: { address: "LUT", exists: true, addressCount: 60 }, ...over,
  });
  const fails = (lines: ReturnType<typeof evaluateDevnet>) => lines.filter((l) => l.status === "FAIL").map((l) => l.text);

  it("a correct devnet launch passes every line", () => {
    const lines = evaluateDevnet(good(), expectOk());
    expect(fails(lines)).toEqual([]);
    expect(exitCode(lines)).toBe(0);
    expect(lines.some((l) => /mirror mark/.test(l.text))).toBe(true);
    expect(formatLine(lines[0]!)).toMatch(/^PASS/);
  });
  it("fails on a mainnet or unknown cluster", () => {
    expect(fails(evaluateDevnet(good(), expectOk({ genesisHash: GENESIS_HASH.mainnet }))).join()).toMatch(/not devnet/);
    expect(fails(evaluateDevnet(good(), expectOk({ genesisHash: undefined }))).join()).toMatch(/cluster identity not checked/);
  });
  it("a missing recorded fact is a FAIL, never a skip", () => {
    for (const k of ["programHash", "keeper", "riskAuthority", "relayer", "faucet", "testUsdcMint", "markMirror", "demoWallet"] as const) {
      expect(fails(evaluateDevnet(good(), expectOk({ [k]: undefined }))).length, k).toBeGreaterThan(0);
    }
    expect(fails(evaluateDevnet(good(), expectOk({ txs: [] }))).join()).toMatch(/no transaction signatures/);
    expect(fails(evaluateDevnet(good(), expectOk({ lookupTable: undefined }))).join()).toMatch(/no lookup table/);
  });
  it("checks the program: hash, upgrade authority, deployed", () => {
    expect(fails(evaluateDevnet({ ...good(), program: { ...good().program, hash: "cd".repeat(32) } }, expectOk())).join()).toMatch(/does not match the recorded devnet build/);
    expect(fails(evaluateDevnet({ ...good(), program: { ...good().program, upgradeAuthority: A("x") } }, expectOk())).join()).toMatch(/upgrade authority/);
    const undeployed = evaluateDevnet({ ...good(), program: { deployed: false } }, expectOk());
    expect(fails(undeployed).join()).toMatch(/not found or not executable/);
    expect(undeployed.some((l) => l.status === "SKIP")).toBe(true);
  });
  it("checks the test USDC mint: classic token, 6 decimals, faucet authority, no freeze, same mint in Config", () => {
    const m = good().testMint;
    expect(fails(evaluateDevnet({ ...good(), testMint: { ...m, owner: A(TOKEN_2022) } }, expectOk())).join()).toMatch(/classic SPL Token/);
    expect(fails(evaluateDevnet({ ...good(), testMint: { ...m, decimals: 9 } }, expectOk())).join()).toMatch(/9 decimals/);
    expect(fails(evaluateDevnet({ ...good(), testMint: { ...m, mintAuthority: A("x") } }, expectOk())).join()).toMatch(/mint authority is x/);
    expect(fails(evaluateDevnet({ ...good(), testMint: { ...m, freezeAuthority: A("f") } }, expectOk())).join()).toMatch(/freeze authority/);
    expect(fails(evaluateDevnet({ ...good(), config: { ...config, usdcMint: A("Other") } as never }, expectOk())).join()).toMatch(/config USDC mint/);
    expect(fails(evaluateDevnet({ ...good(), testMint: { exists: false, supply: 0n } }, expectOk())).join()).toMatch(/does not exist/);
  });
  it("checks the mark window against the mirror's 150-slot step window", () => {
    expect(fails(evaluateDevnet({ ...good(), config: { ...config, markFreshSlots: 200n } as never }, expectOk())).join()).toMatch(/exceeds the mirror's 150-slot step window/);
  });
  it("checks the mirror: owner, relayer = recorded = keeper, every market present with its identity", () => {
    const s = good();
    expect(fails(evaluateDevnet({ ...s, mirrorOwner: A("x") }, expectOk())).join()).toMatch(/MarkMirror is owned by/);
    expect(fails(evaluateDevnet({ ...s, mirror: { ...s.mirror!, relayer: A("other") } }, expectOk())).join()).toMatch(/mirror relayer is other/);
    expect(fails(evaluateDevnet(s, expectOk({ relayer: "R2", keeper: KEEPER }))).join()).toMatch(/is not the keeper/);
    expect(fails(evaluateDevnet({ ...s, mirror: undefined }, expectOk())).join()).toMatch(/MarkMirror .* missing/);
    expect(fails(evaluateDevnet({ ...s, mirror: { ...s.mirror!, entries: s.mirror!.entries.slice(1) } }, expectOk())).join()).toMatch(/BTC: asset index 0 has no mirror entry/);
    const wrong = s.mirror!.entries.map((e, i) => (i === 2 ? { ...e, tickSize: 7n } : e));
    expect(fails(evaluateDevnet({ ...s, mirror: { ...s.mirror!, entries: wrong } }, expectOk())).join()).toMatch(/SOL: mirror entry differs from the market: tick 7 vs 100/);
  });
  it("fails when a market's mirror mark is older than the window (the keeper is not relaying)", () => {
    const s = good();
    const old = s.mirror!.entries.map((e, i) => (i === 0 ? { ...e, postedSlot: 1_000n - 51n } : e));
    expect(fails(evaluateDevnet({ ...s, mirror: { ...s.mirror!, entries: old } }, expectOk())).join()).toMatch(/BTC: mirror mark posted 51 slots ago, past the 50-slot window/);
    const fresh = s.mirror!.entries.map((e, i) => (i === 0 ? { ...e, postedSlot: 1_000n - 50n } : e));
    expect(fails(evaluateDevnet({ ...s, mirror: { ...s.mirror!, entries: fresh } }, expectOk()))).toEqual([]);
  });
  it("checks the vault, the market table (with the $50,000 devnet cap), series and params age", () => {
    const s = good();
    expect(fails(evaluateDevnet({ ...s, shareSupply: 0n }, expectOk())).join()).toMatch(/not seeded/);
    expect(fails(evaluateDevnet({ ...s, vaultUsdcBalance: 0n }, expectOk())).join()).toMatch(/vault holds 0 micro test USDC, below the 100000000000 seed/);
    const capped = s.markets.map((m, i) => (i === 3 ? { ...m, market: { ...m.market!, maxOpenNotionalUsdc: 5_000_000_000n } } : m));
    expect(fails(evaluateDevnet({ ...s, markets: capped as never }, expectOk())).join()).toMatch(/NVDA: market params differ from the devnet table: maxOpenNotional 5000000000/);
    expect(fails(evaluateDevnet({ ...s, series: [] }, expectOk())).join()).toMatch(/no live open series/);
    const stale = s.markets.map((m) => ({ ...m, market: { ...m.market!, paramsTs: BigInt(NOW - 20_000) } }));
    expect(fails(evaluateDevnet({ ...s, markets: stale as never }, expectOk())).join()).toMatch(/risk params are 20000 s old/);
  });
  it("checks N9: seed deposit, $50,000 caps, demo wallet funds, and that the record is not the mainnet build", () => {
    const s = good();
    expect(fails(evaluateDevnet({ ...s, deployerShares: 1n }, expectOk())).join()).toMatch(/seed deposit/);
    expect(fails(evaluateDevnet({ ...s, deployerShares: 99_000_000_000n }, expectOk())).join()).toMatch(/below the 100000000000/);
    expect(fails(evaluateDevnet({ ...s, vaultUsdcBalance: 99_000_000_000n }, expectOk())).join()).toMatch(/below the 100000000000 seed/);
    expect(fails(evaluateDevnet({ ...s, deployerShares: 100_000_000_000n, vaultUsdcBalance: 100_000_000_000n }, expectOk()))).toEqual([]);
    expect(fails(evaluateDevnet({ ...s, demo: { sol: 1n, usdc: 999_999_999n } }, expectOk())).join()).toMatch(/demo wallet .* holds 999999999/);
    expect(fails(evaluateDevnet(s, expectOk({ demoWallet: undefined }))).join()).toMatch(/no demo wallet recorded/);
    const lowCap = rows.map((r) => ({ ...r, maxOpenNotionalUsd: 5_000 }));
    expect(fails(evaluateDevnet(s, expectOk({ markets: lowCap }))).join()).toMatch(/max open notional/);
    const mainnetHash = "394616601db30a39aba6572e76bd69a8cd4002a5004d21bfe19509a3261f437d";
    expect(fails(evaluateDevnet({ ...s, program: { ...s.program, hash: mainnetHash } }, expectOk({ programHash: mainnetHash }))).join()).toMatch(/MAINNET build's hash/);
  });
  it("has no Phoenix hedger or isolated-subaccount lines", () => {
    const text = evaluateDevnet(good(), expectOk()).map((l) => l.text).join("\n");
    expect(text).not.toMatch(/hedger|Phoenix trader|isolated Phoenix/);
  });
});
