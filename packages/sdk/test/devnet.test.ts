import { AccountRole, type Address, type Instruction, getAddressEncoder } from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  COMPUTE_BUDGET_PROGRAM, GENESIS_HASH, MARK_MIRROR_ADDRESS, MARK_MIRROR_SIZE, MARK_POST_LEN, MAX_TX_BYTES, MIRROR_ENTRY_LEN,
  PHOENIX_PROD, SYSTEM_PROGRAM, UNWICKED_PROGRAM_ID, DEVNET_MARK_ACCOUNTS,
  buyIx, decodeEventLog, decodeMarkMirror, decodeTxEvents, depositTx, describeTxError, devnetPhoenixContext, encodeIx, encodeMarkPosts,
  errorNameFromCode, estimateTxSize, eventsNamed, hedgeIx, initMarkMirrorIx, lookupTableAddresses, markAccounts, markMirrorPda, markPostFromEntry,
  mirrorEntryOf, mirrorMarkFp, mirrorSymbol, moveCollateralIx, networkOfGenesisHash, postMarksCu, postMarksIx, postMarksTx, refreshNavIx,
  setMarkRelayerIx, syncHedgeIx, sweepCollateralIx, updateSeriesIx, withdrawTx, devnetIdl, mainnetIdl, UnwickedError,
  type MarkPost, type Protocol,
} from "../src/index.js";
import { ZERO, addr, encodeAccount, makeConfig, makeMarket, makeVault } from "./fixtures.js";

const hex = (u: ArrayLike<number>) => Buffer.from(u).toString("hex");
const isW = (r: AccountRole) => r === AccountRole.WRITABLE || r === AccountRole.WRITABLE_SIGNER;
const isS = (r: AccountRole) => r === AccountRole.READONLY_SIGNER || r === AccountRole.WRITABLE_SIGNER;
const def = (name: string) => devnetIdl.instructions.find((i) => i.name === name)! as { name: string; discriminator: number[]; accounts: any[] };

function expectMatchesIdl(ix: Instruction, name: string) {
  const d = def(name);
  expect(hex(ix.data!.slice(0, 8))).toBe(hex(Uint8Array.from(d.discriminator)));
  expect(ix.accounts).toHaveLength(d.accounts.length);
  d.accounts.forEach((a, i) => {
    const m = ix.accounts![i]!;
    // the fee payer may add writability to a signer, never the other way round
    if (a.writable) expect(isW(m.role), `${name}.${a.name} writable`).toBe(true);
    else if (!a.signer) expect(isW(m.role), `${name}.${a.name} read-only`).toBe(false);
    expect(isS(m.role), `${name}.${a.name} signer`).toBe(!!a.signer);
    if (a.address) expect(m.address, `${name}.${a.name} address`).toBe(a.address);
  });
}

const BTC = {
  assetIndex: 0, symbol: "BTC", marketAccount: addr(101), tickSize: 10n, assetId: 3, baseLotDecimals: 4, markTicks: 7_000_000n, sourceSlot: 400_000_000n,
};
const posts = (n: number): MarkPost[] =>
  Array.from({ length: n }, (_, i) => ({
    ...BTC, assetIndex: i, symbol: ["BTC", "ETH", "SOL", "NVDA", "TSLA", "SPY", "QQQ", "GOLD", "WTIOIL", "EURUSD", "AAA", "BBB"][i]!,
    marketAccount: addr(110 + i), assetId: 3 + i, markTicks: 1_000_000n + BigInt(i), sourceSlot: 400_000_000n + BigInt(i),
  }));

describe("two IDLs", () => {
  it("the devnet IDL is the mainnet IDL plus the mirror, nothing changed or removed", () => {
    for (const k of ["instructions", "accounts", "events", "types", "errors"] as const) {
      const dev = devnetIdl[k] as any[];
      for (const item of mainnetIdl[k] as any[]) {
        expect(dev.find((x) => x.name === item.name), `${k}.${item.name}`).toEqual(item);
      }
    }
    const added = (k: "instructions" | "accounts" | "events" | "errors") =>
      (devnetIdl[k] as any[]).filter((x) => !(mainnetIdl[k] as any[]).some((m) => m.name === x.name)).map((x) => x.name).sort();
    expect(added("instructions")).toEqual(["init_mark_mirror", "post_marks", "set_mark_relayer"]);
    expect(added("accounts")).toEqual(["MarkMirror"]);
    expect(added("events")).toEqual(["MarkMirrorInitialized", "MarkRelayerSet", "MarksPosted"]);
    expect(added("errors")).toEqual(["HedgingUnavailable"]);
    expect(devnetIdl.address).toBe(mainnetIdl.address);
  });
  it("the mainnet IDL file is the 26-error mainnet build", () => {
    expect(mainnetIdl.errors).toHaveLength(26);
    expect(devnetIdl.errors).toHaveLength(27);
  });
});

describe("network", () => {
  it("the mirror address is the [marks] PDA of the program", async () => {
    expect((await markMirrorPda())[0]).toBe(MARK_MIRROR_ADDRESS);
  });
  it("tells the clusters apart by genesis hash", () => {
    expect(networkOfGenesisHash(GENESIS_HASH.devnet)).toBe("devnet");
    expect(networkOfGenesisHash(GENESIS_HASH.mainnet)).toBe("mainnet");
    expect(networkOfGenesisHash("4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY")).toBeUndefined();
  });
  it("devnet mark accounts are the mirror twice; mainnet needs Phoenix's", () => {
    expect(markAccounts("devnet")).toEqual({ perpAssetMap: MARK_MIRROR_ADDRESS, globalConfig: MARK_MIRROR_ADDRESS });
    expect(markAccounts("devnet", { perpAssetMap: addr(1), globalConfig: addr(2) })).toEqual(DEVNET_MARK_ACCOUNTS);
    expect(markAccounts("mainnet", { perpAssetMap: addr(1), globalConfig: addr(2) })).toEqual({ perpAssetMap: addr(1), globalConfig: addr(2) });
    expect(() => markAccounts("mainnet")).toThrow();
  });
  it("devnetPhoenixContext has no trader tail", () => {
    const c = devnetPhoenixContext(addr(13));
    expect(c.traderTail).toEqual([]);
    expect(c.perpAssetMap).toBe(MARK_MIRROR_ADDRESS);
    expect(c.globalConfig).toBe(MARK_MIRROR_ADDRESS);
  });
});

describe("mirror account", () => {
  const entry = (i: number) => ({
    asset_index: i, symbol: Uint8Array.from([66, 84, 67, ...new Array(13).fill(0)]), market_account: new Uint8Array(32).fill(i + 1),
    tick_size: 10n, asset_id: 5 + i, base_lot_decimals: -2, mark_ticks: 7_000_000n + BigInt(i), source_slot: 400_000_000n + BigInt(i), posted_slot: 900n + BigInt(i),
  });
  const blank = { asset_index: 0, symbol: new Uint8Array(16), market_account: new Uint8Array(32), tick_size: 0n, asset_id: 0, base_lot_decimals: 0, mark_ticks: 0n, source_slot: 0n, posted_slot: 0n };
  const bytes = (count: number) =>
    encodeAccount("MarkMirror", { relayer: new Uint8Array(32).fill(9), bump: 255, count, entries: Array.from({ length: 12 }, (_, i) => (i < count ? entry(i) : blank)) });

  it("is 1,110 bytes with 89-byte entries from offset 42", () => {
    expect(MARK_MIRROR_SIZE).toBe(1110);
    expect(MIRROR_ENTRY_LEN).toBe(89);
    expect(bytes(2)).toHaveLength(1110);
    expect(hex(bytes(0).slice(0, 8))).toBe("7c0bd6f22cf7ce10"); // [124,11,214,242,44,247,206,16]
  });
  it("decodes the entries in use only", () => {
    const m = decodeMarkMirror(bytes(3));
    expect(m.bump).toBe(255);
    expect(m.entries).toHaveLength(3);
    const e = m.entries[2]!;
    expect(e).toMatchObject({ assetIndex: 2, tickSize: 10n, assetId: 7, baseLotDecimals: -2, markTicks: 7_000_002n, sourceSlot: 400_000_002n, postedSlot: 902n });
    expect(mirrorSymbol(e)).toBe("BTC");
    expect(mirrorEntryOf(m, 1)!.assetId).toBe(6);
    expect(mirrorEntryOf(m, 9)).toBeUndefined();
    expect(decodeMarkMirror(bytes(0)).entries).toEqual([]);
  });
  it("refuses a short or foreign account, and a count past 12", () => {
    expect(() => decodeMarkMirror(bytes(1).slice(0, 1000))).toThrow(/too short/);
    expect(() => decodeMarkMirror(new Uint8Array(1110))).toThrow(/discriminator/);
    const bad = bytes(1);
    bad[41] = 13;
    expect(() => decodeMarkMirror(bad)).toThrow(/exceeds/);
  });
  it("converts the mark exactly as qlpbl_to_fp does", () => {
    // ticks * tick_size quote lots per base lot, 1 quote lot = 1e-6 USD, 1 base lot = 10^-decimals units
    expect(mirrorMarkFp({ markTicks: 7_000_000n, tickSize: 10n, baseLotDecimals: 4 })).toBe(7_000_000n * 10n * 1_000_000n * 10_000n);
    expect(mirrorMarkFp({ markTicks: 7_000_000n, tickSize: 10n, baseLotDecimals: -2 })).toBe((7_000_000n * 10n * 1_000_000n) / 100n);
  });
});

describe("mirror builders", () => {
  const relayer = addr(70);
  it("init_mark_mirror / set_mark_relayer match the IDL and carry the relayer", async () => {
    const init = await initMarkMirrorIx(addr(71), relayer);
    expectMatchesIdl(init, "init_mark_mirror");
    expect(init.accounts![2]!.address).toBe(MARK_MIRROR_ADDRESS);
    expect(init.accounts![3]!.address).toBe(SYSTEM_PROGRAM);
    expect(hex(init.data!.slice(8))).toBe(hex(getAddressEncoder().encode(relayer)));
    const set = await setMarkRelayerIx(addr(71), relayer);
    expectMatchesIdl(set, "set_mark_relayer");
    expect(set.data).toHaveLength(8 + 32);
  });
  it("post_marks: Borsh Vec<MarkPost>, 81 bytes per entry, IDL accounts", async () => {
    const ix = await postMarksIx(relayer, posts(10));
    expectMatchesIdl(ix, "post_marks");
    expect(ix.accounts![0]).toMatchObject({ address: relayer, role: AccountRole.READONLY_SIGNER });
    expect(ix.accounts![1]).toMatchObject({ address: MARK_MIRROR_ADDRESS, role: AccountRole.WRITABLE });
    expect(MARK_POST_LEN).toBe(81);
    expect(ix.data).toHaveLength(8 + 4 + 81 * 10);
    const d = new DataView(ix.data!.buffer, ix.data!.byteOffset);
    expect(d.getUint32(8, true)).toBe(10);
    // entry 1: field offsets inside the 81 bytes
    const o = 12 + 81;
    expect(d.getUint32(o, true)).toBe(1);
    expect(new TextDecoder().decode(ix.data!.slice(o + 4, o + 7))).toBe("ETH");
    expect(ix.data![o + 7]).toBe(0);
    expect(d.getBigUint64(o + 52, true)).toBe(10n);
    expect(d.getUint32(o + 60, true)).toBe(4);
    expect(d.getInt8(o + 64)).toBe(4);
    expect(d.getBigUint64(o + 65, true)).toBe(1_000_001n);
    expect(d.getBigUint64(o + 73, true)).toBe(400_000_001n);
  });
  it("encodes a negative lot-decimals value and refuses bad input", async () => {
    const enc = encodeMarkPosts([{ ...BTC, baseLotDecimals: -3 }]);
    expect(new DataView(enc.buffer).getInt8(4 + 64)).toBe(-3);
    expect(() => encodeMarkPosts([{ ...BTC, symbol: "A".repeat(17) }])).toThrow(/longer than 16/);
    expect(() => encodeMarkPosts([{ ...BTC, markTicks: 1n << 64n }])).toThrow(/out of range/);
    for (const bad of [{ assetIndex: 2 ** 32 }, { assetIndex: -1 }, { assetId: 2 ** 32 }, { assetId: 1.5 }, { baseLotDecimals: 128 }, { baseLotDecimals: -129 }, { baseLotDecimals: 0.5 }]) {
      expect(() => encodeMarkPosts([{ ...BTC, ...bad }]), JSON.stringify(bad)).toThrow(/out of range/);
    }
    expect(() => encodeMarkPosts([{ ...BTC, assetIndex: 2 ** 32 - 1, assetId: 2 ** 32 - 1, baseLotDecimals: -128 }])).not.toThrow();
    await expect(postMarksIx(relayer, [])).rejects.toThrow(/1\.\.12/);
    await expect(postMarksIx(relayer, posts(12).concat(posts(1)))).rejects.toThrow(/1\.\.12/);
  });
  it("markPostFromEntry repeats the static fields", () => {
    const p = markPostFromEntry({ assetIndex: 4, symbol: new Uint8Array(16), marketAccount: addr(9), tickSize: 7n, assetId: 2, baseLotDecimals: 3 }, 55n, 66n);
    expect(p).toMatchObject({ assetIndex: 4, marketAccount: addr(9), tickSize: 7n, assetId: 2, baseLotDecimals: 3, markTicks: 55n, sourceSlot: 66n });
  });
  it("ten entries fit one transaction, with and without a separate fee payer", async () => {
    const ix = await postMarksIx(relayer, posts(10));
    // about 1,026 bytes as measured in the program tests (the exact figure depends on the account set)
    expect(estimateTxSize({ instructions: [ix], feePayer: relayer })).toBeLessThanOrEqual(1040);
    const withLimit = await postMarksTx(relayer, posts(10));
    expect(withLimit[0]!.programAddress).toBe(COMPUTE_BUDGET_PROGRAM);
    expect(estimateTxSize({ instructions: withLimit, feePayer: relayer })).toBeLessThanOrEqual(MAX_TX_BYTES);
    // deployer pays, keeper signs the relay
    expect(estimateTxSize({ instructions: withLimit, feePayer: addr(72) })).toBeLessThanOrEqual(MAX_TX_BYTES);
    expect(postMarksCu(10)).toBeGreaterThan(41_100 * 1.3);
  });
});

describe("devnet protocol", () => {
  const usdc = addr(13);
  const phoenix = devnetPhoenixContext(usdc);
  const mA = makeMarket({ phoenixMarket: addr(101), liveSeries: [addr(50), addr(51), ZERO, ZERO], isolatedSub: 0 });
  const mB = makeMarket({ phoenixMarket: addr(102), liveSeries: [addr(52), ZERO, ZERO, ZERO], isolatedSub: 3 });
  const devnet: Protocol = {
    config: makeConfig({ usdcMint: usdc, markets: [addr(2), addr(3), ...Array.from({ length: 10 }, () => ZERO)], marketCount: 2 }),
    vault: makeVault(),
    markets: [{ address: addr(2), market: mA }, { address: addr(3), market: mB }],
    phoenix,
    network: "devnet",
  };
  const mainnet: Protocol = { ...devnet, network: undefined, phoenix: { ...phoenix, traderTail: [addr(42), addr(43)] } };

  it("refresh_nav lists markets then live series: no Phoenix tail, no isolated trader", async () => {
    const ix = await refreshNavIx(devnet);
    const named = def("refresh_nav").accounts.length;
    expect(ix.accounts).toHaveLength(named + 2 + 3);
    expect(ix.accounts!.slice(named).map((a) => a.address)).toEqual([addr(2), addr(3), addr(50), addr(51), addr(52)]);
    const at = (n: string) => ix.accounts![def("refresh_nav").accounts.findIndex((a) => a.name === n)]!.address;
    expect(at("perp_asset_map")).toBe(MARK_MIRROR_ADDRESS);
    expect(at("global_config")).toBe(MARK_MIRROR_ADDRESS);
  });
  it("the mainnet shape is untouched by the network switch", async () => {
    const ix = await refreshNavIx(mainnet);
    const named = def("refresh_nav").accounts.length;
    expect(ix.accounts!.slice(named).map((a) => a.address)).toEqual([addr(2), addr(3), addr(42), addr(43), addr(50), addr(51), addr(52), expect.any(String)]);
    expect(await refreshNavIx({ ...mainnet, network: "mainnet" })).toEqual(ix);
  });
  it("the same instruction builders take the mirror as both mark slots", async () => {
    const mk = markAccounts("devnet");
    const buy = await buyIx({ buyer: addr(70), market: addr(2), series: addr(60), strikeIdx: 1, side: 0, qty: 1n, maxCostUsdc: 1n, usdcMint: usdc, phoenix: mk });
    expect(buy.accounts!.filter((a) => a.address === MARK_MIRROR_ADDRESS)).toHaveLength(2);
    const upd = await updateSeriesIx(addr(2), addr(50), mk);
    expect(upd.accounts!.filter((a) => a.address === MARK_MIRROR_ADDRESS)).toHaveLength(2);
    expect(upd.accounts).toHaveLength(def("update_series").accounts.length);
  });
  it("deposit and withdraw build without any Phoenix account and fit with a lookup table", async () => {
    const SLOT = 1_000_000n;
    const stale = { currentSlot: SLOT, caches: [50, 51, 52].map((n) => ({ series: addr(n), cacheSlot: SLOT - 200n, usedSlots: 2 })) };
    for (const ixs of [
      await depositTx({ user: addr(72), protocol: devnet, usdcAmount: 1_000_000n, minShares: 1n, fresh: stale }),
      await withdrawTx({ user: addr(72), protocol: devnet, shares: 5n, minUsdc: 1n, fresh: stale }),
    ]) {
      const all = new Set(ixs.flatMap((i) => (i.accounts ?? []).map((a) => a.address)));
      expect(all.has(addr(42))).toBe(false);
      expect(all.has(MARK_MIRROR_ADDRESS)).toBe(true);
      const lut = await lookupTableAddresses(devnet);
      const size = estimateTxSize({ instructions: ixs, feePayer: addr(72), tables: { [addr(99)]: lut } });
      expect(size).toBeLessThanOrEqual(MAX_TX_BYTES);
    }
  });
  it("the devnet lookup table names the mirror, markets and live series, and no Phoenix book", async () => {
    const list = await lookupTableAddresses(devnet);
    expect(new Set(list).size).toBe(list.length);
    for (const a of [UNWICKED_PROGRAM_ID, MARK_MIRROR_ADDRESS, usdc, addr(2), addr(3), addr(50), addr(51), addr(52)]) expect(list).toContain(a);
    for (const a of [addr(101), addr(102), PHOENIX_PROD.logAuthority]) expect(list).not.toContain(a);
  });
  it("hedging builders refuse on devnet, before building anything", async () => {
    await expect(hedgeIx(devnet, addr(2))).rejects.toThrow(/HedgingUnavailable/);
    await expect(syncHedgeIx(devnet, addr(2))).rejects.toThrow(UnwickedError);
    await expect(sweepCollateralIx(devnet)).rejects.toThrow(/HedgingUnavailable/);
    await expect(moveCollateralIx({ signer: addr(70), protocol: devnet, amount: 1n, toPhoenix: true, sub: 0 })).rejects.toThrow(/HedgingUnavailable/);
    expect((await hedgeIx(mainnet, addr(2))).accounts!.length).toBeGreaterThan(10);
  });
});

describe("errors and events", () => {
  it("6026 is HedgingUnavailable with a message", () => {
    expect(errorNameFromCode(6026)).toBe("HedgingUnavailable");
    expect(describeTxError({ InstructionError: [1, { Custom: 6026 }] })).toMatch(/not available on devnet/);
    expect(new UnwickedError("HedgingUnavailable").code).toBe(6026);
  });
  it("MarksPosted / MarkMirrorInitialized / MarkRelayerSet decode from the program's logs", () => {
    const disc = (n: string) => Uint8Array.from((devnetIdl.events as any[]).find((e) => e.name === n).discriminator);
    const u64 = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };
    const u32 = (v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, true); return b; };
    const marks = Uint8Array.from([...u32(2), ...u32(0), ...u64(7_000_000n), ...u64(400_000_001n), ...u32(1), ...u64(9n), ...u64(400_000_002n)]);
    const posted = Uint8Array.from([...disc("MarksPosted"), ...u64(123n), ...marks]);
    const line = (b: Uint8Array) => `Program data: ${Buffer.from(b).toString("base64")}`;
    const logs = [`Program ${UNWICKED_PROGRAM_ID} invoke [1]`, line(posted), `Program ${UNWICKED_PROGRAM_ID} success`];
    const evs = decodeTxEvents(logs);
    expect(evs.map((e) => e.name)).toEqual(["MarksPosted"]);
    expect(eventsNamed(evs, "MarksPosted")[0]).toEqual({
      slot: 123n,
      marks: [{ assetIndex: 0, markTicks: 7_000_000n, sourceSlot: 400_000_001n }, { assetIndex: 1, markTicks: 9n, sourceSlot: 400_000_002n }],
    });
    const rel = decodeEventLog(line(Uint8Array.from([...disc("MarkRelayerSet"), ...new Uint8Array(32).fill(4)])))!;
    expect(rel.name).toBe("MarkRelayerSet");
    expect(Object.keys(rel.data)).toEqual(["relayer"]);
  });
  it("encodeIx covers the new argument kinds", () => {
    expect(encodeIx("set_mark_relayer", [{ t: "pubkey", v: ZERO as Address }])).toHaveLength(40);
  });
});

describe("the IDL an app bundles", () => {
  it("is the devnet IDL without its prose, and nothing else changed", async () => {
    const { readFileSync } = await import("node:fs");
    const lite = JSON.parse(readFileSync(new URL("../src/idl/unwicked.lite.json", import.meta.url), "utf8"));
    const strip = (v: unknown): unknown =>
      Array.isArray(v) ? v.map(strip) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "docs").map(([k, x]) => [k, strip(x)])) : v;
    const expected = strip(devnetIdl) as { metadata: Record<string, unknown> };
    delete expected.metadata.description;
    expect(lite).toEqual(expected);
    // regenerate with `node scripts/strip-idl.mjs` after any IDL change; the prose must not be in it
    expect(JSON.stringify(lite)).not.toContain("hedged on Phoenix");
    expect(JSON.stringify(lite)).not.toContain('"docs"');
  });
});
