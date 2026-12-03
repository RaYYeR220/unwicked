import { describe, expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { LAUNCH_MARKETS, parsePhoenixMarkets } from "../lib/markets.ts";
import { REQUIRED_CAPABILITIES } from "../lib/phoenix.ts";
import type { OnchainState } from "../lib/state.ts";
import { type Expect, evaluate, exitCode, formatLine, summarize } from "../lib/verify-lines.ts";
import { DEPLOYER, USDC_MINT } from "../lib/constants.ts";

const A = (s: string) => s as Address;
const NOW = 1_800_000_000;
const PROGRAM = "uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ZERO = "11111111111111111111111111111111";

const symBytes = (s: string) => {
  const b = new Uint8Array(16);
  b.set(new TextEncoder().encode(s));
  return b;
};

const expectBase = (over: Partial<Expect> = {}): Expect => ({
  expectUndeployed: false,
  deployer: DEPLOYER,
  usdcMint: USDC_MINT,
  markets: LAUNCH_MARKETS,
  programId: PROGRAM,
  ...over,
});

const undeployed = (over: Partial<OnchainState> = {}): OnchainState => ({
  nowSecs: NOW,
  program: { deployed: false },
  vaultUsdcBalance: 0n,
  shareSupply: 0n,
  deployerShares: 0n,
  hedger: A("hedger"),
  derived: { vaultUsdc: A("vu"), shareMint: A("sm") },
  trader: { address: A("trader") },
  isolated: [],
  markets: [],
  series: [],
  ...over,
});

/** A fully launched cluster. */
function launched(): { state: OnchainState; phoenix: ReturnType<typeof parsePhoenixMarkets> } {
  const phoenix = parsePhoenixMarkets(
    LAUNCH_MARKETS.map((r, i) => ({
      symbol: r.symbol,
      assetId: i + 1,
      marketPubkey: `PH${r.symbol}`,
      tickSize: 100,
      baseLotsDecimals: 3,
      isolatedOnly: r.isolatedSub > 0,
      marketStatus: "active",
      leverageTiers: [{ maxLeverage: 50 }],
    })),
  );
  const markets = LAUNCH_MARKETS.map((r, i) => ({
    symbol: r.symbol,
    address: A(`m-${r.symbol}`),
    market: {
      symbol: symBytes(r.symbol),
      phoenixMarket: A(`PH${r.symbol}`),
      assetIndex: i + 1,
      tickSize: 100n,
      baseLotsDecimals: 3,
      isolatedSub: r.isolatedSub,
      hedgeBandUsdc: BigInt(r.hedgeBandUsd) * 1_000_000n,
      maxHedgeStepLots: 100n,
      slippageBps: 30,
      maxLev: r.maxLev,
      spacingBps: r.spacingBps,
      gapBps: r.gapBps,
      maxOpenNotionalUsdc: BigInt(r.maxOpenNotionalUsd) * 1_000_000n,
      vol: { sigmaAtmPpm: r.sigmaInitPpm, skewPutPpm: 1n, skewCallPpm: 1n },
      sigmaMinPpm: r.sigmaMinPpm,
      sigmaMaxPpm: r.sigmaMaxPpm,
      spreadBps: 2000,
      minFeeBps: 5,
      fundingPpmPerHour: 0n,
      paramsTs: BigInt(NOW - 120),
      liveSeries: [A(`s-${r.symbol}`), A(ZERO), A(ZERO), A(ZERO)],
    },
  }));
  const state = undeployed({
    program: { deployed: true, programDataAddress: A("pd"), upgradeAuthority: A(DEPLOYER), hash: "ab".repeat(32), executableLen: 100 },
    config: {
      admin: A(DEPLOYER),
      riskAuthority: A("R"),
      keeper: A("K"),
      usdcMint: A(USDC_MINT),
      paused: false,
      markFreshSlots: 50n,
      cacheFreshSlots: 150n,
      navFreshSlots: 150n,
      paramsStaleSecs: 10_800n,
      stressCapBps: 3000,
      markets: [...markets.map((m) => m.address), ...Array(2).fill(A(ZERO))],
      marketCount: 10,
    } as never,
    vault: { usdc: A("vu"), shareMint: A("sm"), hedgerBump: 255 } as never,
    shareSupply: 100_000_000n,
    shareMintOwner: A(TOKEN_2022),
    trader: {
      address: A("trader"),
      account: { lamports: 1n, owner: A("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih"), executable: false, data: new Uint8Array(224) },
      header: { key: A("k"), authority: A("hedger"), quoteLotCollateral: 0n, flags: REQUIRED_CAPABILITIES | 1, maxPositions: 128, pdaIndex: 0, subaccountIndex: 0 },
    },
    isolated: [
      { sub: 1, address: A("i1"), exists: true },
      { sub: 2, address: A("i2"), exists: true },
    ],
    markets: markets as never,
    series: markets.map((m) => ({
      address: A(`s-${m.symbol}`),
      series: { market: m.address, kind: 0, status: 0, expiryTs: BigInt(NOW + 3600) } as never,
    })),
  });
  return { state, phoenix };
}

const full = (phoenix: ReturnType<typeof parsePhoenixMarkets>, over: Partial<Expect> = {}): Expect =>
  expectBase({
    phoenix,
    keeper: "K",
    riskAuthority: "R",
    programHash: "ab".repeat(32),
    mapSlots: Object.fromEntries(LAUNCH_MARKETS.map((r, i) => [r.symbol, i + 1])),
    lookupTable: { address: "lut", exists: true, addressCount: 90 },
    txs: [{ signature: "sigOK-aaaaaaaaaaaaaaaa", status: "ok" }],
    ...over,
  });

const fails = (lines: ReturnType<typeof evaluate>) => lines.filter((l) => l.status === "FAIL").map((l) => l.text);

describe("pre-launch (--expect-undeployed)", () => {
  it("passes cleanly with the rest skipped", () => {
    const lines = evaluate(undeployed(), expectBase({ expectUndeployed: true }));
    expect(lines[0]).toMatchObject({ status: "PASS" });
    expect(lines[0]!.text).toMatch(/not deployed yet/);
    expect(summarize(lines)).toMatchObject({ fail: 0 });
    expect(exitCode(lines)).toBe(0);
  });

  it("a deployed program then fails the expectation", () => {
    const { state } = launched();
    const lines = evaluate(state, expectBase({ expectUndeployed: true }));
    expect(fails(lines).join()).toMatch(/deployed but --expect-undeployed/);
    expect(exitCode(lines)).toBe(1);
  });

  it("without the flag, a missing program is a FAIL and the exit code is non-zero", () => {
    const lines = evaluate(undeployed(), expectBase());
    expect(lines[0]).toMatchObject({ status: "FAIL" });
    expect(exitCode(lines)).toBe(1);
  });

  it("still reports a registered hedger before deploy", () => {
    const { state } = launched();
    const lines = evaluate(undeployed({ trader: state.trader }), expectBase({ expectUndeployed: true }));
    expect(lines.some((l) => l.status === "PASS" && /trading capability/.test(l.text))).toBe(true);
  });
});

describe("launched cluster", () => {
  it("is all PASS (no FAIL) when everything matches", () => {
    const { state, phoenix } = launched();
    const lines = evaluate(state, full(phoenix));
    expect(fails(lines)).toEqual([]);
    expect(exitCode(lines)).toBe(0);
    expect(lines.filter((l) => l.status === "PASS").length).toBeGreaterThan(60);
    expect(lines.every((l) => formatLine(l).startsWith(l.status))).toBe(true);
  });

  it("fails on a wrong program hash, upgrade authority, admin, keeper and paused flag", () => {
    const { state, phoenix } = launched();
    state.config!.paused = true;
    state.config!.admin = A("evil");
    state.program.upgradeAuthority = A("evil");
    const f = fails(evaluate(state, full(phoenix, { keeper: "other", programHash: "00".repeat(32) }))).join("\n");
    expect(f).toMatch(/executable hash/);
    expect(f).toMatch(/upgrade authority is evil/);
    expect(f).toMatch(/config admin is evil/);
    expect(f).toMatch(/config keeper is K, expected other/);
    expect(f).toMatch(/PAUSED/);
  });

  it("accepts an immutable program when none is expected", () => {
    const { state, phoenix } = launched();
    state.program.upgradeAuthority = null;
    expect(fails(evaluate(state, full(phoenix, { upgradeAuthority: "none" })))).toEqual([]);
    expect(fails(evaluate(state, full(phoenix))).join()).toMatch(/upgrade authority is none/);
  });

  it("fails a market whose params drifted or whose Phoenix identity changed", () => {
    const { state, phoenix } = launched();
    state.markets.find((m) => m.symbol === "GOLD")!.market!.maxLev = 25;
    const moved = phoenix.map((p) => (p.symbol === "SOL" ? { ...p, marketPubkey: "PHNEW" } : p));
    const f = fails(evaluate(state, full(moved))).join("\n");
    expect(f).toMatch(/GOLD: market params differ.*maxLev 25!=10/);
    expect(f).toMatch(/SOL: Phoenix identity differs/);
  });

  it("fails stale risk params and missing live series", () => {
    const { state, phoenix } = launched();
    state.markets.find((m) => m.symbol === "BTC")!.market!.paramsTs = BigInt(NOW - 20_000);
    state.series = state.series.filter((s) => s.address !== A("s-ETH"));
    const f = fails(evaluate(state, full(phoenix))).join("\n");
    expect(f).toMatch(/BTC: risk params are 20000 s old/);
    expect(f).toMatch(/ETH: no live open series/);
  });

  it("fails an expired or settling series", () => {
    const { state, phoenix } = launched();
    state.series.find((s) => s.address === A("s-SPY"))!.series.expiryTs = BigInt(NOW - 1);
    state.series.find((s) => s.address === A("s-QQQ"))!.series.status = 1;
    const f = fails(evaluate(state, full(phoenix))).join("\n");
    expect(f).toMatch(/SPY: no live open series/);
    expect(f).toMatch(/QQQ: no live open series/);
  });

  it("fails an unregistered hedger, missing capability and missing isolated subaccount", () => {
    const { state, phoenix } = launched();
    state.trader.header!.flags = 1;
    state.isolated[1]!.exists = false;
    let f = fails(evaluate(state, full(phoenix))).join("\n");
    expect(f).toMatch(/lack place-market, deposit or withdraw/);
    expect(f).toMatch(/isolated Phoenix subaccount 2 \(WTIOIL\) does not exist/);
    state.trader = { address: A("trader") };
    f = fails(evaluate(state, full(phoenix))).join("\n");
    expect(f).toMatch(/hedger is not registered on Phoenix/);
  });

  it("fails an unseeded vault and a wrong share mint owner", () => {
    const { state, phoenix } = launched();
    state.shareSupply = 0n;
    state.shareMintOwner = A("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    const f = fails(evaluate(state, full(phoenix))).join("\n");
    expect(f).toMatch(/not seeded/);
    expect(f).toMatch(/Token-2022/);
  });

  it("skips Phoenix comparison when the API is down but FAILS on a missing hash, keys, lookup table and signatures", () => {
    const { state } = launched();
    const lines = evaluate(state, expectBase());
    const f = fails(lines).join(String.fromCharCode(10));
    expect(f).toMatch(/no executable hash recorded/);
    expect(f).toMatch(/no expected keeper recorded/);
    expect(f).toMatch(/no expected risk authority recorded/);
    expect(f).toMatch(/no lookup table address recorded/);
    expect(f).toMatch(/no transaction signatures recorded/);
    expect(lines.filter((l) => l.status === "SKIP").map((l) => l.text).join(String.fromCharCode(10))).toMatch(/Phoenix identity not compared/);
  });

  it("fails an asset index that is not the PerpAssetMap slot, and a trader owned by someone else", () => {
    const { state, phoenix } = launched();
    state.markets.find((m) => m.symbol === "GOLD")!.market!.assetIndex = 65556;
    state.trader.account!.owner = A("11111111111111111111111111111111");
    const f = fails(evaluate(state, full(phoenix))).join(String.fromCharCode(10));
    expect(f).toMatch(/GOLD: asset index 65556 is not its PerpAssetMap slot 8/);
    expect(f).toMatch(/not the Phoenix program/);
  });

  it("fails a missing lookup table", () => {
    const { state, phoenix } = launched();
    const f = fails(evaluate(state, full(phoenix, { lookupTable: { address: "lut", exists: false, addressCount: 0 } }))).join(String.fromCharCode(10));
    expect(f).toMatch(/lookup table lut does not exist/);
  });

  it("checks the asset index against the on-chain map slot even when Phoenix REST is down", () => {
    const { state } = launched();
    const slots = Object.fromEntries(LAUNCH_MARKETS.map((r, i) => [r.symbol, i + 1]));
    const ok = evaluate(state, full([] as never, { phoenix: undefined, mapSlots: slots }));
    expect(fails(ok).filter((t) => /slot/i.test(t))).toEqual([]);
    expect(ok.some((l) => l.status === "PASS" && /GOLD: asset index 8 is its PerpAssetMap slot/.test(l.text))).toBe(true);
    const bad = evaluate(state, full([] as never, { phoenix: undefined, mapSlots: { ...slots, GOLD: 20 } }));
    expect(fails(bad).join()).toMatch(/GOLD: asset index 8 is not its PerpAssetMap slot 20/);
    const unknown = evaluate(state, full([] as never, { phoenix: undefined, mapSlots: undefined }));
    expect(fails(unknown).join()).toMatch(/slot unknown/);
  });

  it("checks listed transactions", () => {
    const { state, phoenix } = launched();
    const lines = evaluate(
      state,
      expectBase({
        phoenix,
        txs: [
          { signature: "sigOK-aaaaaaaaaaaaaaaa", status: "ok" },
          { signature: "sigBAD", status: "failed", detail: "{InstructionError}" },
          { signature: "sigGONE", status: "missing" },
        ],
      }),
    );
    expect(lines.some((l) => l.status === "PASS" && /exists and succeeded/.test(l.text))).toBe(true);
    expect(fails(lines).join("\n")).toMatch(/sigBAD failed on chain: \{InstructionError\}/);
    expect(fails(lines).join("\n")).toMatch(/sigGONE not found/);
  });
});
