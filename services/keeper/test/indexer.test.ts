import { describe, expect, it } from "vitest";
import { getAddressDecoder } from "@solana/kit";
import { UNWICKED_PROGRAM_ID } from "@unwicked/sdk";
import idl from "@unwicked/sdk/idl" with { type: "json" };
import { decodeProgramEvents, decodeRefusal, processTransaction } from "../src/indexer.js";
import { MemoryStore } from "../src/store.js";

const P = UNWICKED_PROGRAM_ID;
const PHOENIX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";

function boughtLog(series: Uint8Array, idx: number, side: number, qty: bigint, cost: bigint): string {
  const disc = (idl.events as { name: string; discriminator: number[] }[]).find((e) => e.name === "Bought")!.discriminator;
  const b = new Uint8Array(8 + 32 + 2 + 1 + 8 + 8 + 8 + 16);
  const dv = new DataView(b.buffer);
  b.set(disc);
  b.set(series, 8);
  dv.setInt16(40, idx, true);
  b[42] = side;
  dv.setBigUint64(43, qty, true);
  dv.setBigUint64(51, cost, true);
  dv.setBigUint64(59, cost - 5n, true);
  dv.setBigUint64(67, 50_000n * 1_000_000_000_000n & ((1n << 64n) - 1n), true);
  return `Program data: ${Buffer.from(b).toString("base64")}`;
}

const seriesBytes = new Uint8Array(32).fill(7);
const seriesAddr = getAddressDecoder().decode(seriesBytes);

describe("indexer", () => {
  it("refusal_decoding", () => {
    const logs = [
      `Program ${P} invoke [1]`,
      "Program log: Instruction: Buy",
      "Program log: AnchorError thrown in programs/unwicked/src/ix/trade.rs:90. Error Code: LeverageOutOfBounds. Error Number: 6006. Error Message: LeverageOutOfBounds.",
      `Program ${P} consumed 20000 of 400000 compute units`,
      `Program ${P} failed: custom program error: 0x1776`,
    ];
    const r = decodeRefusal({ InstructionError: [1, { Custom: 6006 }] }, logs);
    expect(r).toMatchObject({ errorCode: 6006, errorName: "LeverageOutOfBounds", instruction: "Buy" });

    // a code inside a CPI into another program is not ours
    const foreign = [
      `Program ${P} invoke [1]`,
      "Program log: Instruction: Buy",
      `Program ${PHOENIX} invoke [2]`,
      `Program ${PHOENIX} failed: custom program error: 0x1776`,
      `Program ${P} failed: custom program error: 0x1776`.replace(P, PHOENIX),
    ];
    expect(decodeRefusal({ InstructionError: [0, { Custom: 6006 }] }, foreign).errorName).toBeNull();

    // no logs: fall back to the error object
    expect(decodeRefusal({ InstructionError: [0, { Custom: 6011 }] }, null).errorName).toBe("SlippageExceeded");
    // a non-custom failure keeps its text
    const plain = decodeRefusal({ InstructionError: [0, "InsufficientFunds"] }, [`Program ${P} invoke [1]`]);
    expect(plain.errorName).toBeNull();
    expect(plain.detail).toContain("InsufficientFunds");
  });

  it("stores a failed transaction as a refusal and counts it by name", () => {
    const store = new MemoryStore();
    const tx = {
      signature: "sigFail", slot: 100, blockTime: 1_800_000_000, feePayer: "payer",
      err: { InstructionError: [1, { Custom: 6006 }] },
      logs: [`Program ${P} invoke [1]`, "Program log: Instruction: Buy", `Program ${P} failed: custom program error: 0x1776`],
    };
    expect(processTransaction(store, tx).refusal).toBe(true);
    expect(processTransaction(store, tx).refusal).toBe(false); // idempotent
    const [row] = store.activity("refusal", 10);
    expect(row).toMatchObject({ type: "refusal", name: "LeverageOutOfBounds", signature: "sigFail", owner: "payer" });
    expect(store.refusalCounts()).toEqual([{ errorName: "LeverageOutOfBounds", count: 1 }]);
    // transactions that do not touch the program are ignored
    expect(processTransaction(store, { ...tx, signature: "other", logs: ["Program 11111111111111111111111111111111 invoke [1]"] })).toEqual({ events: 0, refusal: false });
  });

  it("decodes Bought events emitted by the program and ignores CPI data lines", () => {
    const logs = [
      `Program ${P} invoke [1]`,
      boughtLog(seriesBytes, -3, 0, 1_500_000n, 2_000_000n),
      `Program ${PHOENIX} invoke [2]`,
      boughtLog(seriesBytes, 1, 1, 1n, 1n), // same shape but emitted by another program
      `Program ${PHOENIX} success`,
      `Program ${P} success`,
    ];
    const ev = decodeProgramEvents(logs);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ name: "Bought", data: { series: seriesAddr, idx: -3, side: 0, qty: "1500000", cost: "2000000" } });
  });

  it("indexes trades into positions per owner and activity", () => {
    const store = new MemoryStore();
    const ok = (sig: string, slot: number, line: string) =>
      processTransaction(store, { signature: sig, slot, blockTime: 1, err: null, feePayer: "alice", logs: [`Program ${P} invoke [1]`, line, `Program ${P} success`] });
    expect(ok("s1", 10, boughtLog(seriesBytes, -3, 0, 1_500_000n, 2_000_000n)).events).toBe(1);
    expect(ok("s2", 11, boughtLog(seriesBytes, -3, 0, 500_000n, 700_000n)).events).toBe(1);
    expect(store.positions("alice")).toEqual([{ series: seriesAddr, strikeIdx: -3, side: 0, qty: "2000000" }]);
    expect(store.positions("bob")).toEqual([]);
    expect(store.activity("trade", 10).map((r) => r.signature)).toEqual(["s2", "s1"]);
    expect(store.activity("hedge", 10)).toEqual([]);
  });
});
