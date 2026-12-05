import { AccountRole } from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  ASSOCIATED_TOKEN_PROGRAM, COMPUTE_BUDGET_PROGRAM, PHOENIX_PROD, UNWICKED_PROGRAM_ID, TOKEN_2022_PROGRAM,
  buildLookupTableIxs, buyTx, closeTx, depositTx, encodeIx, extractCustomErrorCode, describeTxError, errorNameFromCode,
  hedgerPda, lookupTableAddresses, parsePhoenixGlobalConfig, positionMintPda, refreshNavIx, toTransactionMessage, withdrawTx,
  type Protocol, depositShares, withdrawUsdc, ERROR_NAMES, ERROR_MESSAGES, phoenixArenaCount, isolatedSubs,
} from "../src/index.js";
import idl from "../src/idl/unwicked.json" with { type: "json" };
import devnetIdl from "../src/idl/unwicked.devnet.json" with { type: "json" };
import { ZERO, addr, makeConfig, makeMarket, makeVault } from "./fixtures.js";

const hex = (u: ArrayLike<number>) => Buffer.from(u).toString("hex");
const phoenix = {
  program: PHOENIX_PROD.program, hawkeyeProgram: PHOENIX_PROD.hawkeyeProgram, globalConfig: PHOENIX_PROD.globalConfig,
  perpAssetMap: addr(40), collateralMint: addr(41), traderTail: [addr(42), addr(43), addr(44), addr(45)],
  logAuthority: PHOENIX_PROD.logAuthority, globalVault: addr(46), withdrawQueue: addr(47),
};
const marketA = makeMarket({ liveSeries: [addr(50), addr(51), ZERO, ZERO], isolatedSub: 0 });
const marketB = makeMarket({ liveSeries: [addr(52), ZERO, ZERO, ZERO], isolatedSub: 3 });
const protocol: Protocol = {
  config: makeConfig({ markets: [addr(2), addr(3), ...Array.from({ length: 10 }, () => ZERO)], marketCount: 2 }),
  vault: makeVault(),
  markets: [{ address: addr(2), market: marketA }, { address: addr(3), market: marketB }],
  phoenix,
};

describe("encoding", () => {
  it("discriminators and args match the IDL", () => {
    expect(hex(encodeIx("buy", [{ t: "i16", v: -20 }, { t: "u8", v: 1 }, { t: "u64", v: 5n }, { t: "u64", v: 7n }]))).toBe(
      "66063d1201daebea" + "ecff" + "01" + "0500000000000000" + "0700000000000000",
    );
    for (const i of idl.instructions) expect(hex(encodeIx(i.name))).toBe(hex(Uint8Array.from(i.discriminator)));
    expect(() => encodeIx("nope")).toThrow();
    expect(() => encodeIx("buy", [{ t: "u64", v: -1 }])).toThrow();
  });
});

describe("buyTx / closeTx", () => {
  const series = addr(60);
  const common = { market: addr(2), series, strikeIdx: -20, side: 0 as const, usdcMint: addr(13), phoenix };
  it("prepends compute budget and init_position_mint for a new mint", async () => {
    const ixs = await buyTx({ ...common, buyer: addr(70), qty: 1_000n, maxCostUsdc: 9_000n });
    expect(ixs.map((i) => i.programAddress)).toEqual([COMPUTE_BUDGET_PROGRAM, UNWICKED_PROGRAM_ID, UNWICKED_PROGRAM_ID]);
    expect(hex(ixs[0]!.data!)).toBe("02" + "801a0600"); // 400_000 LE
    expect(hex(ixs[1]!.data!.slice(0, 8))).toBe(hex(Uint8Array.from(idl.instructions.find((i) => i.name === "init_position_mint")!.discriminator)));
    const [mint] = await positionMintPda(series, -20, 0);
    expect(ixs[1]!.accounts![3]!.address).toBe(mint);
  });
  it("skips init when the mint exists; buy accounts follow the IDL order", async () => {
    const ixs = await buyTx({ ...common, buyer: addr(70), qty: 1_000n, maxCostUsdc: 9_000n, positionMintExists: true });
    expect(ixs).toHaveLength(2);
    const buy = ixs[1]!;
    const names = idl.instructions.find((i) => i.name === "buy")!.accounts.map((a) => a.name);
    expect(buy.accounts).toHaveLength(names.length);
    expect(buy.accounts![0]).toMatchObject({ address: addr(70), role: AccountRole.WRITABLE_SIGNER });
    expect(buy.accounts![names.indexOf("series")]!.address).toBe(series);
    expect(buy.accounts![names.indexOf("perp_asset_map")]!.address).toBe(phoenix.perpAssetMap);
    expect(buy.accounts![names.indexOf("token_2022_program")]!.address).toBe(TOKEN_2022_PROGRAM);
    expect(buy.accounts![names.indexOf("associated_token_program")]!.address).toBe(ASSOCIATED_TOKEN_PROGRAM);
    // writable flags agree with the IDL
    idl.instructions.find((i) => i.name === "buy")!.accounts.forEach((a: any, i) => {
      const role = buy.accounts![i]!.role;
      const writable = role === AccountRole.WRITABLE || role === AccountRole.WRITABLE_SIGNER;
      expect(writable, a.name).toBe(!!a.writable);
    });
  });
  it("close creates the USDC account idempotently and matches the IDL", async () => {
    const ixs = await closeTx({ ...common, holder: addr(71), qty: 1_000n, minProceedsUsdc: 1n });
    expect(ixs.map((i) => i.programAddress)).toEqual([COMPUTE_BUDGET_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, UNWICKED_PROGRAM_ID]);
    expect(hex(ixs[1]!.data!)).toBe("01");
    const close = ixs[2]!;
    const def = idl.instructions.find((i) => i.name === "close")!;
    expect(close.accounts).toHaveLength(def.accounts.length);
    def.accounts.forEach((a: any, i) => {
      const role = close.accounts![i]!.role;
      expect(role === AccountRole.WRITABLE || role === AccountRole.WRITABLE_SIGNER, a.name).toBe(!!a.writable);
      expect(role === AccountRole.READONLY_SIGNER || role === AccountRole.WRITABLE_SIGNER, a.name).toBe(!!a.signer);
    });
  });
});

describe("buyTx guard", () => {
  it("refuses a belowMinimum quote unless allowed", async () => {
    const quote: any = { belowMinimum: true };
    const args = { buyer: addr(70), market: addr(2), series: addr(60), strikeIdx: -20, side: 0 as const, qty: 1n, maxCostUsdc: 1n, usdcMint: addr(13), phoenix };
    await expect(buyTx({ ...args, quote })).rejects.toThrow(/BelowMinNotional/);
    expect(await buyTx({ ...args, quote, allowBelowMinimum: true })).toHaveLength(3);
  });
});

describe("deposit / withdraw", () => {
  const SLOT = 1_000_000n;
  const staleAll = { currentSlot: SLOT, caches: [50, 51, 52].map((n) => ({ series: addr(n), cacheSlot: SLOT - 200n, usedSlots: 2 })) };
  const freshAll = { currentSlot: SLOT, caches: [50, 51, 52].map((n) => ({ series: addr(n), cacheSlot: SLOT - 1n, usedSlots: 2 })) };
  it("prepends update_series for stale series and refresh_nav, in order", async () => {
    const ixs = await depositTx({ user: addr(72), protocol, usdcAmount: 1_000_000n, minShares: 1n, fresh: staleAll });
    const updateDisc = hex(Uint8Array.from(idl.instructions.find((i) => i.name === "update_series")!.discriminator));
    const kinds = ixs.map((i) => (i.programAddress === UNWICKED_PROGRAM_ID ? hex(i.data!.slice(0, 8)) : i.programAddress));
    const refreshDisc = hex(Uint8Array.from(idl.instructions.find((i) => i.name === "refresh_nav")!.discriminator));
    const depositDisc = hex(Uint8Array.from(idl.instructions.find((i) => i.name === "deposit")!.discriminator));
    expect(kinds).toEqual([COMPUTE_BUDGET_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, updateDisc, updateDisc, updateDisc, refreshDisc, depositDisc]);
    expect(ixs[2]!.accounts![2]!.address).toBe(addr(50));
    expect(ixs[4]!.accounts![1]!.address).toBe(addr(3)); // market B's series updated against market B
    expect(ixs[4]!.accounts![2]!.address).toBe(addr(52));
  });
  it("refresh_nav lists markets, trader tail, live series, isolated trader in the documented order", async () => {
    const ix = await refreshNavIx(protocol);
    const named = idl.instructions.find((i) => i.name === "refresh_nav")!.accounts.length;
    const rest = ix.accounts!.slice(named).map((a) => a.address);
    const [hedger] = await hedgerPda();
    expect(rest.slice(0, 2)).toEqual([addr(2), addr(3)]);
    expect(rest.slice(2, 6)).toEqual(phoenix.traderTail);
    expect(rest.slice(6, 9)).toEqual([addr(50), addr(51), addr(52)]);
    expect(rest).toHaveLength(2 + 4 + 3 + 1); // + trader PDA of isolated sub 3
    expect(isolatedSubs(protocol.markets)).toEqual([3]);
    expect(hedger).toBe("FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6A");
    expect(ix.accounts![named - 1]!.address).toBe(phoenix.hawkeyeProgram);
  });
  it("fresh caches need no update_series, only refresh_nav", async () => {
    const ixs = await depositTx({ user: addr(72), protocol, usdcAmount: 1_000_000n, minShares: 1n, fresh: freshAll });
    expect(ixs).toHaveLength(4);
  });
  it("withdraw has the same shape", async () => {
    const ixs = await withdrawTx({ user: addr(72), protocol, shares: 5n, minUsdc: 1n, fresh: staleAll });
    expect(ixs).toHaveLength(7);
    const w = ixs.at(-1)!;
    const def = idl.instructions.find((i) => i.name === "withdraw")!;
    expect(w.accounts).toHaveLength(def.accounts.length);
    expect(hex(w.data!.slice(0, 8))).toBe(hex(Uint8Array.from(def.discriminator)));
  });
});

describe("lookup tables and messages", () => {
  it("lists static accounts and live series once each", async () => {
    const list = await lookupTableAddresses(protocol);
    expect(new Set(list).size).toBe(list.length);
    for (const a of [UNWICKED_PROGRAM_ID, addr(50), addr(51), addr(52), addr(2), addr(3), ...phoenix.traderTail, phoenix.perpAssetMap]) {
      expect(list).toContain(a);
    }
  });
  it("builds create + chunked extend", async () => {
    const addresses = Array.from({ length: 45 }, (_, i) => addr(i + 80));
    const r = await buildLookupTableIxs({ authority: addr(90), payer: addr(90), recentSlot: 12345n, addresses });
    expect(r.extend).toHaveLength(3);
    expect(r.create.data).toHaveLength(13);
    expect(r.extend[0]!.data!.length).toBe(12 + 32 * 20);
    expect(r.extend[2]!.data!.length).toBe(12 + 32 * 5);
    expect(r.create.accounts![0]!.address).toBe(r.lookupTable);
  });
  it("compiles a v0 message", async () => {
    const ixs = await buyTx({ buyer: addr(70), market: addr(2), series: addr(60), strikeIdx: 1, side: 1, qty: 1n, maxCostUsdc: 1n, usdcMint: addr(13), phoenix });
    const m = toTransactionMessage({ instructions: ixs, feePayer: addr(70), blockhash: { blockhash: "11111111111111111111111111111111" as any, lastValidBlockHeight: 1n } });
    expect(m.version).toBe(0);
    expect(m.instructions).toHaveLength(3);
  });
});

describe("phoenix parsing", () => {
  it("reads the pinned offsets", () => {
    const d = new Uint8Array(1120);
    const put = (o: number, n: number) => d.set(Array.from({ length: 32 }, (_, i) => (i === 0 ? n : 1)), o);
    put(296, 1); put(360, 2); put(392, 3); put(424, 4); put(328, 5); put(472, 6);
    const p = parsePhoenixGlobalConfig(d);
    expect(p.collateralMint).not.toBe(p.perpAssetMap);
    expect(p.gtiHeader).not.toBe(p.atbHeader);
    expect(new Set([p.collateralMint, p.perpAssetMap, p.gtiHeader, p.atbHeader, p.globalVault, p.withdrawQueue]).size).toBe(6);
    const h = new Uint8Array(80);
    new DataView(h.buffer).setUint16(52, 3, true);
    expect(phoenixArenaCount(h)).toBe(3);
  });
});

describe("errors", () => {
  it("27 names in program order (26 on mainnet, HedgingUnavailable devnet-only), codes from 6000, with messages", () => {
    expect(ERROR_NAMES).toHaveLength(27);
    expect(devnetIdl.errors.map((e) => e.name)).toEqual([...ERROR_NAMES]);
    expect(idl.errors.map((e) => e.name)).toEqual(ERROR_NAMES.slice(0, 26));
    expect(errorNameFromCode(6026)).toBe("HedgingUnavailable");
    devnetIdl.errors.forEach((e) => expect(errorNameFromCode(e.code)).toBe(e.name));
    for (const n of ERROR_NAMES) expect(ERROR_MESSAGES[n].length).toBeGreaterThan(3);
    expect(errorNameFromCode(5999)).toBeUndefined();
  });
  it("extracts codes from the usual failure shapes", () => {
    expect(extractCustomErrorCode({ InstructionError: [2, { Custom: 6011 }] })).toBe(6011);
    expect(extractCustomErrorCode({ context: { code: 6006 } })).toBe(6006);
    expect(extractCustomErrorCode(new Error("failed: custom program error: 0x1773"))).toBe(6003);
    expect(extractCustomErrorCode({ cause: { context: { logs: ["Program log: x", "Program failed: custom program error: 0x177d"] } } })).toBe(6013);
    expect(describeTxError({ InstructionError: [0, { Custom: 6011 }] })).toMatch(/price moved/i);
    expect(extractCustomErrorCode("nothing")).toBeUndefined();
  });
});

describe("vault share math", () => {
  it("matches the Rust unit values", () => {
    expect(depositShares(1_000_000n, 0n, 0n)).toBe(1_000_000n);
    expect(depositShares(1_000_000n, 1_000_000_000n, 1_100_000_000n)).toBe(909_173n);
    expect(() => depositShares(0n, 0n, 0n)).toThrow(/BelowMinNotional/);
    expect(withdrawUsdc(1_000_000n, 1_000_000_000n, 900_000_000n)).toBeLessThanOrEqual(900_000_000n);
    expect(withdrawUsdc(1_000_000_000n, 1_000_000_000n, 900_000_000n)).toBe(900_000_000n);
  });
});
