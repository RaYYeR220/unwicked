import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { address, getAddressEncoder } from "@solana/kit";
import { fmtUsdc, parseArgs, solToLamports, usdcToMicro } from "../lib/args.ts";
import { rentExempt } from "../lib/constants.ts";
import { estimateInitSol } from "../lib/funding.ts";
import { Writer } from "../lib/ixs.ts";
import {
  REQUIRED_CAPABILITIES,
  TRADER_CAPABILITY,
  decodeApiInstruction,
  hasCapabilities,
  parseTraderHeader,
  traderAccountSize,
} from "../lib/phoenix.ts";
import { parseProgramAccounts, trimmedHash } from "../lib/state.ts";

describe("trader header", () => {
  it("parses authority, flags and max positions at the pinned offsets", () => {
    const enc = getAddressEncoder();
    const d = new Uint8Array(224);
    const dv = new DataView(d.buffer);
    d.set(enc.encode(address("FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6A")), 56);
    dv.setBigInt64(88, 1_500_000n, true);
    dv.setUint32(96, REQUIRED_CAPABILITIES | TRADER_CAPABILITY.HOT, true);
    dv.setUint32(112, 128, true);
    const h = parseTraderHeader(d)!;
    expect(h.authority).toBe("FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6A");
    expect(h.quoteLotCollateral).toBe(1_500_000n);
    expect(h.maxPositions).toBe(128);
    expect(hasCapabilities(h.flags)).toBe(true);
    expect(hasCapabilities(TRADER_CAPABILITY.CAN_PLACE_MARKET)).toBe(false);
  });
  it("rejects short data", () => expect(parseTraderHeader(new Uint8Array(100))).toBeUndefined());
  it("sizes a 128-position account at 5360 bytes", () => expect(traderAccountSize(128)).toBe(5360));
});

describe("Phoenix instruction decoding", () => {
  it("reads a System CreateAccount and an associated-token create", () => {
    const enc = getAddressEncoder();
    const data = new Writer().u32(0).u64(1_000n).u64(165n).raw(new Uint8Array(enc.encode(address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")))).done();
    const d = decodeApiInstruction({
      programId: "11111111111111111111111111111111",
      keys: [
        { pubkey: "4jT49J3RBwYCAQCCaLPDLZGW7xt21CiaY83giuvfuFgT", isSigner: true, isWritable: true },
        { pubkey: "HoQZrTxPQprVxwDoH3wcMuWXue5uUc2AjoVAUjMTq3hR", isSigner: true, isWritable: true },
      ],
      data: [...data],
    });
    expect(d.creates).toEqual([{ account: "HoQZrTxPQprVxwDoH3wcMuWXue5uUc2AjoVAUjMTq3hR", space: 165, lamports: 1000n, note: "System CreateAccount" }]);
    const a = decodeApiInstruction({
      programId: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
      keys: [
        { pubkey: "4jT49J3RBwYCAQCCaLPDLZGW7xt21CiaY83giuvfuFgT", isSigner: true, isWritable: true },
        { pubkey: "HoQZrTxPQprVxwDoH3wcMuWXue5uUc2AjoVAUjMTq3hR", isSigner: false, isWritable: true },
      ],
      data: [1],
    });
    expect(a.creates[0]).toMatchObject({ space: 165, lamports: rentExempt(165) });
  });
  it("names Phoenix instructions by discriminator only", () => {
    const d = decodeApiInstruction({ programId: "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih", keys: [], data: [0x4b, 0xf3, 0xe0, 0xa7, 1, 5, 0x33, 0x20, 9, 9] });
    expect(d.programName).toBe("Phoenix (Eternal)");
    expect(d.discriminatorHex).toBe("4bf3e0a701053320");
    expect(d.dataLen).toBe(10);
  });
});

describe("program account parsing", () => {
  it("hashes the executable with trailing zero padding removed, like solana-verify", () => {
    const elf = Uint8Array.from([1, 2, 3, 4, 0, 0, 0]);
    expect(trimmedHash(elf)).toEqual({ hash: createHash("sha256").update(Uint8Array.from([1, 2, 3, 4])).digest("hex"), len: 4 });
  });
  it("reads upgrade authority and slot from the program-data header", () => {
    const enc = getAddressEncoder();
    const prog = new Uint8Array(36);
    prog.set(enc.encode(address("FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6A")), 4);
    const pd = new Uint8Array(45 + 10);
    new DataView(pd.buffer).setUint32(0, 3, true);
    new DataView(pd.buffer).setBigUint64(4, 777n, true);
    pd[12] = 1;
    pd.set(enc.encode(address("4jT49J3RBwYCAQCCaLPDLZGW7xt21CiaY83giuvfuFgT")), 13);
    pd.set([9, 9, 9], 45);
    const owner = "BPFLoaderUpgradeab1e11111111111111111111111" as never;
    const info = parseProgramAccounts({ lamports: 1n, owner, executable: true, data: prog }, { lamports: 1n, owner, executable: false, data: pd });
    expect(info).toMatchObject({ deployed: true, upgradeAuthority: "4jT49J3RBwYCAQCCaLPDLZGW7xt21CiaY83giuvfuFgT", lastDeploySlot: 777n, executableLen: 3 });
    pd[12] = 0;
    expect(parseProgramAccounts({ lamports: 1n, owner, executable: true, data: prog }, { lamports: 1n, owner, executable: false, data: pd }).upgradeAuthority).toBeNull();
    expect(parseProgramAccounts(undefined)).toEqual({ deployed: false });
  });
});

describe("args and amounts", () => {
  it("parses flags, values and key=value", () => {
    const a = parseArgs(["--send", "--yes", "--rpc", "http://x", "--seed-usdc=100", "pos"]);
    expect(a.flags.get("send")).toBe(true);
    expect(a.flags.get("rpc")).toBe("http://x");
    expect(a.flags.get("seed-usdc")).toBe("100");
    expect(a.positionals).toEqual(["pos"]);
  });
  it("converts decimal amounts exactly", () => {
    expect(usdcToMicro("12.5")).toBe(12_500_000n);
    expect(usdcToMicro("0.000001")).toBe(1n);
    expect(solToLamports("0.05")).toBe(50_000_000n);
    expect(fmtUsdc(1_234_567n)).toBe("1.234567");
    expect(() => usdcToMicro("1.1234567")).toThrow();
    expect(() => usdcToMicro("-1")).toThrow();
    expect(() => solToLamports("abc")).toThrow();
  });
});

describe("funding estimate", () => {
  it("sums its items and scales with the number of markets", () => {
    const base = { rent: rentExempt, seriesPerMarket: 2, isolatedSubs: 2, lookupTableAddresses: 100, demoLamports: 50_000_000n };
    const ten = estimateInitSol({ ...base, markets: 10 });
    expect(ten.total).toBe(ten.items.reduce((a, b) => a + b.lamports, 0n));
    const five = estimateInitSol({ ...base, markets: 5 });
    expect(ten.total).toBeGreaterThan(five.total);
    expect(ten.total).toBeGreaterThan(150_000_000n);
    expect(ten.total).toBeLessThan(500_000_000n);
  });
});
