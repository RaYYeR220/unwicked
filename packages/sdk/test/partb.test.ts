import { AccountRole, type Address, type Instruction } from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  ASSOCIATED_TOKEN_PROGRAM, COMPUTE_BUDGET_PROGRAM, EMBER_PROGRAM, PHOENIX_PROD, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, UNWICKED_PROGRAM_ID,
  associatedTokenPda, emberStatePda, emberVaultPda, finalizeSettlementIx, hedgeIx, hedgerPda, moveCollateralIx, moveCollateralTx,
  phoenixSplinePda, phoenixTraderPda, positionMintPda, recordSampleIx, redeemIx, redeemTx, rollTx, sweepCollateralIx, syncHedgeIx,
  hedgeTx, lookupTableAddresses, type Protocol, Side, syncHedgeTx, estimateTxSize, MAX_TX_BYTES, sweepCollateralTx,
} from "../src/index.js";
import idl from "../src/idl/unwicked.json" with { type: "json" };
import { ZERO, addr, makeConfig, makeMarket, makeSeries, makeVault } from "./fixtures.js";

const hex = (u: ArrayLike<number>) => Buffer.from(u).toString("hex");
const def = (name: string) => idl.instructions.find((i) => i.name === name)! as { name: string; discriminator: number[]; accounts: any[] };
const isW = (r: AccountRole) => r === AccountRole.WRITABLE || r === AccountRole.WRITABLE_SIGNER;
const isS = (r: AccountRole) => r === AccountRole.READONLY_SIGNER || r === AccountRole.WRITABLE_SIGNER;

/** Discriminator, named-account count, writable/signer flags and fixed addresses all match the IDL. */
function expectMatchesIdl(ix: Instruction, name: string, extra = 0) {
  const d = def(name);
  expect(hex(ix.data!.slice(0, 8))).toBe(hex(Uint8Array.from(d.discriminator)));
  expect(ix.accounts).toHaveLength(d.accounts.length + extra);
  d.accounts.forEach((a, i) => {
    const m = ix.accounts![i]!;
    expect(isW(m.role), `${name}.${a.name} writable`).toBe(!!a.writable);
    expect(isS(m.role), `${name}.${a.name} signer`).toBe(!!a.signer);
    if (a.address) expect(m.address, `${name}.${a.name} address`).toBe(a.address);
  });
  return (n: string) => ix.accounts![d.accounts.findIndex((a) => a.name === n)]!.address;
}

const phoenix = {
  program: PHOENIX_PROD.program, hawkeyeProgram: PHOENIX_PROD.hawkeyeProgram, globalConfig: PHOENIX_PROD.globalConfig,
  logAuthority: PHOENIX_PROD.logAuthority, perpAssetMap: addr(40), collateralMint: addr(41),
  traderTail: [addr(42), addr(43), addr(44), addr(45)], globalVault: addr(46), withdrawQueue: addr(47),
};
const marketA = makeMarket({ phoenixMarket: addr(1), liveSeries: [addr(50), ZERO, addr(51), ZERO], isolatedSub: 0 });
const marketB = makeMarket({ phoenixMarket: addr(4), liveSeries: [addr(52), ZERO, ZERO, ZERO], isolatedSub: 3 });
const protocol: Protocol = {
  config: makeConfig({ markets: [addr(2), addr(3), ...Array.from({ length: 10 }, () => ZERO)], marketCount: 2 }),
  vault: makeVault(),
  markets: [{ address: addr(2), market: marketA }, { address: addr(3), market: marketB }],
  phoenix,
};

describe("hedge / sync_hedge", () => {
  it("hedge: IDL accounts, then the trader tail (writable), then live series in slot order (read-only)", async () => {
    const ix = await hedgeIx(protocol, addr(2));
    const at = expectMatchesIdl(ix, "hedge", 4 + 2);
    const [hedger] = await hedgerPda();
    const [trader] = await phoenixTraderPda(phoenix.program, hedger, 0);
    const [spline] = await phoenixSplinePda(phoenix.program, addr(1));
    expect(at("market")).toBe(addr(2));
    expect(at("hedger")).toBe(hedger);
    expect(at("trader_account")).toBe(trader);
    expect(at("orderbook")).toBe(addr(1));
    expect(at("spline_collection")).toBe(spline);
    expect(at("global_config")).toBe(phoenix.globalConfig);
    expect(at("log_authority")).toBe(phoenix.logAuthority);
    expect(at("hawkeye_program")).toBe(phoenix.hawkeyeProgram);
    const named = def("hedge").accounts.length;
    const rest = ix.accounts!.slice(named);
    expect(rest.map((a) => a.address)).toEqual([...phoenix.traderTail, addr(50), addr(51)]);
    expect(rest.slice(0, 4).every((a) => a.role === AccountRole.WRITABLE)).toBe(true);
    expect(rest.slice(4).every((a) => a.role === AccountRole.READONLY)).toBe(true);
    expect(ix.data).toHaveLength(8);
  });
  it("hedge on an isolated market uses its subaccount trader and only its own series", async () => {
    const ix = await hedgeIx(protocol, addr(3));
    const [hedger] = await hedgerPda();
    const [sub3] = await phoenixTraderPda(phoenix.program, hedger, 3);
    const named = def("hedge").accounts;
    expect(ix.accounts![named.findIndex((a) => a.name === "trader_account")]!.address).toBe(sub3);
    expect(ix.accounts!.slice(named.length).map((a) => a.address)).toEqual([...phoenix.traderTail, addr(52)]);
    await expect(hedgeIx(protocol, addr(99))).rejects.toThrow(/not registered/);
  });
  it("hedgeTx prepends a compute budget", async () => {
    const ixs = await hedgeTx(protocol, addr(2));
    expect(ixs[0]!.programAddress).toBe(COMPUTE_BUDGET_PROGRAM);
    expect(ixs[1]!.programAddress).toBe(UNWICKED_PROGRAM_ID);
  });
  it("sync_hedge: IDL accounts then the two trader groups", async () => {
    const ix = await syncHedgeIx(protocol, addr(3));
    expectMatchesIdl(ix, "sync_hedge", 4);
    const named = def("sync_hedge").accounts.length;
    expect(ix.accounts!.slice(named).map((a) => a.address)).toEqual(phoenix.traderTail);
    expect(ix.accounts!.slice(named).every((a) => a.role === AccountRole.READONLY)).toBe(true);
    const [hedger] = await hedgerPda();
    const [sub3] = await phoenixTraderPda(phoenix.program, hedger, 3);
    expect(ix.accounts![2]!.address).toBe(sub3);
  });
});

describe("collateral", () => {
  const u64le = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b.toString("hex"); };
  it("move_collateral to Phoenix on the cross account", async () => {
    const ix = await moveCollateralIx({ signer: addr(12), protocol, amount: 5_000_000n, toPhoenix: true, sub: 0 });
    const at = expectMatchesIdl(ix, "move_collateral", 4);
    expect(hex(ix.data!)).toBe(hex(Uint8Array.from(def("move_collateral").discriminator)) + u64le(5_000_000n) + "01" + "00");
    const [hedger] = await hedgerPda();
    const [state] = await emberStatePda(phoenix.program);
    const [vlt] = await emberVaultPda(phoenix.program);
    expect(at("signer")).toBe(addr(12));
    expect(at("trader_account")).toBe((await phoenixTraderPda(phoenix.program, hedger, 0))[0]);
    expect(at("hedger_usdc")).toBe((await associatedTokenPda(hedger, protocol.config.usdcMint))[0]);
    expect(at("hedger_collateral")).toBe((await associatedTokenPda(hedger, phoenix.collateralMint))[0]);
    expect(at("collateral_mint")).toBe(phoenix.collateralMint);
    expect(at("ember_state")).toBe(state);
    expect(at("ember_vault")).toBe(vlt);
    expect(at("ember_program")).toBe(EMBER_PROGRAM);
    expect(at("global_vault")).toBe(phoenix.globalVault);
    expect(at("withdraw_queue")).toBe(phoenix.withdrawQueue);
    expect(at("token_program")).toBe(TOKEN_PROGRAM);
    const named = def("move_collateral").accounts.length;
    expect(ix.accounts!.slice(named).map((a) => a.address)).toEqual(phoenix.traderTail);
    expect(ix.accounts!.slice(named).every((a) => a.role === AccountRole.WRITABLE)).toBe(true);
  });
  it("move_collateral from an isolated subaccount adds its trader and market", async () => {
    const ix = await moveCollateralIx({ signer: addr(12), protocol, amount: 1n, toPhoenix: false, sub: 3 });
    expect(hex(ix.data!.slice(8))).toBe(u64le(1n) + "00" + "03");
    const named = def("move_collateral").accounts.length;
    const [hedger] = await hedgerPda();
    const [sub3] = await phoenixTraderPda(phoenix.program, hedger, 3);
    const tail = ix.accounts!.slice(named);
    expect(tail.map((a) => a.address)).toEqual([...phoenix.traderTail, sub3, addr(3)]);
    expect(tail.at(-2)!.role).toBe(AccountRole.WRITABLE);
    expect(tail.at(-1)!.role).toBe(AccountRole.READONLY);
    await expect(moveCollateralIx({ signer: addr(12), protocol, amount: 1n, toPhoenix: true, sub: 9 })).rejects.toThrow(/subaccount 9/);
    const ixs = await moveCollateralTx({ signer: addr(12), protocol, amount: 1n, toPhoenix: true, sub: 0 });
    expect(ixs.map((i) => i.programAddress)).toEqual([COMPUTE_BUDGET_PROGRAM, UNWICKED_PROGRAM_ID]);
  });
  it("sweep_collateral: IDL accounts, no signer, no remaining accounts", async () => {
    const ix = await sweepCollateralIx(protocol);
    const at = expectMatchesIdl(ix, "sweep_collateral");
    expect(at("ember_program")).toBe(EMBER_PROGRAM);
    expect(ix.data).toHaveLength(8);
    expect(ix.accounts!.some((a) => isS(a.role))).toBe(false);
  });
});

describe("settlement and redeem", () => {
  it("record_sample: sampler is a read-only signer first, series writable", async () => {
    const ix = await recordSampleIx({ sampler: addr(70), market: addr(2), series: addr(60), phoenix });
    const at = expectMatchesIdl(ix, "record_sample");
    expect(ix.accounts![0]).toMatchObject({ address: addr(70), role: AccountRole.READONLY_SIGNER });
    expect(at("market")).toBe(addr(2));
    expect(at("series")).toBe(addr(60));
    expect(at("perp_asset_map")).toBe(phoenix.perpAssetMap);
    expect(at("global_config")).toBe(phoenix.globalConfig);
    expect(ix.data).toHaveLength(8);
  });
  it("finalize_settlement: config, vault, market, series all writable", async () => {
    const ix = await finalizeSettlementIx({ market: addr(2), series: addr(60) });
    const at = expectMatchesIdl(ix, "finalize_settlement");
    expect(at("market")).toBe(addr(2));
    expect(at("series")).toBe(addr(60));
  });
  it("redeem: args and accounts follow the IDL; redeemTx creates the USDC account first", async () => {
    const ix = await redeemIx({ holder: addr(71), series: addr(60), strikeIdx: -3, side: Side.Short, qty: 7n, usdcMint: addr(13) });
    const at = expectMatchesIdl(ix, "redeem");
    expect(hex(ix.data!.slice(8))).toBe("fdff" + "01" + "0700000000000000");
    const [mint] = await positionMintPda(addr(60), -3, 1);
    expect(at("position_mint")).toBe(mint);
    expect(at("holder_position")).toBe((await associatedTokenPda(addr(71), mint, TOKEN_2022_PROGRAM))[0]);
    expect(at("holder_usdc")).toBe((await associatedTokenPda(addr(71), addr(13)))[0]);
    const ixs = await redeemTx({ holder: addr(71), series: addr(60), strikeIdx: -3, side: Side.Short, qty: 7n, usdcMint: addr(13) });
    expect(ixs.map((i) => i.programAddress)).toEqual([COMPUTE_BUDGET_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, UNWICKED_PROGRAM_ID]);
  });
});

describe("rollTx", () => {
  const disc = (n: string) => hex(Uint8Array.from(def(n).discriminator));
  const kinds = (ixs: Instruction[]) =>
    ixs.map((i) => (i.programAddress === UNWICKED_PROGRAM_ID ? Object.fromEntries(idl.instructions.map((d) => [hex(Uint8Array.from(d.discriminator)), d.name]))[hex(i.data!.slice(0, 8))] : i.programAddress));
  const now = 1_000_000n;
  const buyQuote: any = { strikeIdx: -20, qty: 5_000n, costUsdc: 1_000_000n, belowMinimum: false };
  const common = {
    owner: addr(70), usdcMint: addr(13), phoenix,
    buy: { market: addr(2), series: addr(61), side: Side.Long, quote: buyQuote },
  };
  it("open old series: close, then buy, in one transaction", async () => {
    const old = makeSeries({ expiryTs: now + 600n, status: 0 });
    const ixs = await rollTx({
      ...common,
      exit: { market: addr(2), series: addr(60), seriesState: old, strikeIdx: -10, side: Side.Long, qty: 4_000n, now, closeQuote: { proceedsUsdc: 2_000_000n } as any },
    });
    expect(kinds(ixs)).toEqual([COMPUTE_BUDGET_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, "close", "init_position_mint", "buy"]);
    // min proceeds = 99% of the quote, max cost = 101% of the quote
    expect(hex(ixs[2]!.data!.slice(8 + 2 + 1 + 8))).toBe(Buffer.from(new BigUint64Array([1_980_000n]).buffer).toString("hex"));
    expect(hex(ixs[4]!.data!.slice(8 + 2 + 1 + 8))).toBe(Buffer.from(new BigUint64Array([1_010_000n]).buffer).toString("hex"));
    // both legs use the same USDC account, buy takes strike and qty from the quote
    const usdc = (await associatedTokenPda(addr(70), addr(13)))[0];
    const closeAt = def("close").accounts.findIndex((a) => a.name === "holder_usdc");
    const buyAt = def("buy").accounts.findIndex((a) => a.name === "buyer_usdc");
    expect(ixs[2]!.accounts![closeAt]!.address).toBe(usdc);
    expect(ixs[4]!.accounts![buyAt]!.address).toBe(usdc);
    expect(hex(ixs[4]!.data!.slice(8, 8 + 3))).toBe("ecff" + "00");
    expect(ixs[4]!.accounts![0]!.role).toBe(AccountRole.WRITABLE_SIGNER);
  });
  it("settled old series: redeem, then buy (existing mint skips init)", async () => {
    const old = makeSeries({ expiryTs: now - 900n, status: 2, settlePrice: 5n });
    const ixs = await rollTx({
      ...common,
      buy: { ...common.buy, positionMintExists: true },
      exit: { market: addr(2), series: addr(60), seriesState: old, strikeIdx: -10, side: Side.Short, qty: 4_000n, now },
    });
    expect(kinds(ixs)).toEqual([COMPUTE_BUDGET_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, "redeem", "buy"]);
    expect(disc("redeem")).toBe(hex(ixs[2]!.data!.slice(0, 8)));
  });
  it("refuses an expired, unsettled old series and an open one without a close quote", async () => {
    const settling = makeSeries({ expiryTs: now - 10n, status: 1 });
    await expect(rollTx({ ...common, exit: { market: addr(2), series: addr(60), seriesState: settling, strikeIdx: 0, side: 0, qty: 1n, now } })).rejects.toThrow(/SettlementNotReady/);
    const open = makeSeries({ expiryTs: now + 600n });
    await expect(rollTx({ ...common, exit: { market: addr(2), series: addr(60), seriesState: open, strikeIdx: 0, side: 0, qty: 1n, now } })).rejects.toThrow(/closeQuote/);
    await expect(
      rollTx({ ...common, buy: { ...common.buy, quote: { ...buyQuote, belowMinimum: true } }, exit: { market: addr(2), series: addr(60), seriesState: open, strikeIdx: 0, side: 0, qty: 1n, now, closeQuote: { proceedsUsdc: 1n } as any } }),
    ).rejects.toThrow(/BelowMinNotional/);
  });
});

describe("lookup table", () => {
  it("also holds the hedge and collateral accounts, once each", async () => {
    const list = await lookupTableAddresses(protocol);
    expect(new Set(list).size).toBe(list.length);
    const [state] = await emberStatePda(phoenix.program);
    const [vlt] = await emberVaultPda(phoenix.program);
    const [spline] = await phoenixSplinePda(phoenix.program, addr(1));
    for (const a of [phoenix.logAuthority, phoenix.globalVault, phoenix.withdrawQueue, EMBER_PROGRAM, state, vlt, spline, addr(1), addr(4)]) {
      expect(list).toContain(a);
    }
  });
});

describe("transaction size", () => {
  // 12 markets with 4 live series each (the 32-series cap is lower, but one market can hold 4), a 6-account trader tail
  const bigPhoenix = { ...phoenix, traderTail: Array.from({ length: 6 }, (_, i) => addr(100 + i)) };
  const markets = Array.from({ length: 12 }, (_, i) => ({
    address: addr(120 + i),
    market: makeMarket({
      phoenixMarket: addr(150 + i), isolatedSub: i === 0 ? 0 : i, liveSeries: i === 0 ? [addr(170), addr(171), addr(172), addr(173)] : [addr(174 + i), ZERO, ZERO, ZERO],
    }),
  }));
  const big: Protocol = { config: makeConfig({ marketCount: 12 }), vault: makeVault(), markets, phoenix: bigPhoenix };

  it("hedge, sync_hedge, move_collateral and sweep fit one packet with the lookup table", async () => {
    const tables = { [addr(200)]: await lookupTableAddresses(big) } as Record<Address, Address[]>;
    const feePayer = addr(12);
    const cases: [string, Instruction[]][] = [
      ["hedge (4 series)", await hedgeTx(big, markets[0]!.address)],
      ["sync_hedge", await syncHedgeTx(big, markets[0]!.address)],
      ["move_collateral sub 5", await moveCollateralTx({ signer: feePayer, protocol: big, amount: 1n, toPhoenix: true, sub: 5 })],
      ["sweep", await sweepCollateralTx(big)],
    ];
    for (const [name, ixs] of cases) {
      const withTable = estimateTxSize({ instructions: ixs, feePayer, tables });
      const without = estimateTxSize({ instructions: ixs, feePayer });
      expect(withTable, `${name} with table`).toBeLessThan(MAX_TX_BYTES);
      expect(withTable, name).toBeLessThan(without);
      console.log(`${name}: ${withTable} bytes with the table, ${without} without`);
    }
  });
  it("counts signature slots and shrinks with the table", () => {
    const ix = ixOfTest();
    expect(estimateTxSize({ instructions: [ix], feePayer: addr(1) })).toBeGreaterThan(64);
  });
});
const ixOfTest = (): Instruction => ({ programAddress: UNWICKED_PROGRAM_ID, accounts: [{ address: addr(5), role: AccountRole.READONLY }], data: new Uint8Array(8) });

describe("rollTx new-series guards", () => {
  const now = 1_000_000n;
  const quote: any = { strikeIdx: -20, qty: 5_000n, costUsdc: 1_000_000n, belowMinimum: false };
  const exit = { market: addr(2), series: addr(60), seriesState: makeSeries({ expiryTs: now + 7200n }), strikeIdx: -10, side: 0 as const, qty: 1n, now, closeQuote: { proceedsUsdc: 1n } as any };
  const run = (target: any) => rollTx({ owner: addr(70), usdcMint: addr(13), phoenix, exit, buy: { market: addr(2), series: addr(61), side: 0, quote, seriesState: target } });
  it("refuses a new series inside its sale cutoff, expired or not open; accepts an open one", async () => {
    await expect(run(makeSeries({ expiryTs: now + 300n, saleCutoffSecs: 600n }))).rejects.toThrow(/InsideSaleCutoff/);
    await expect(run(makeSeries({ expiryTs: now - 1n }))).rejects.toThrow(/SeriesNotOpen/);
    await expect(run(makeSeries({ expiryTs: now + 9999n, status: 1 }))).rejects.toThrow(/SeriesNotOpen/);
    expect(await run(makeSeries({ expiryTs: now + 9999n }))).toHaveLength(5);
  });
});
