import { describe, expect, it } from "vitest";
import type { Address, TransactionSigner } from "@solana/kit";
import { AccountRole } from "@solana/kit";
import { PROGRAM_DATA_HEADER, SYSTEM_PROGRAM, TOKEN_PROGRAM, mintToCheckedIx, programDataAddressOf, systemTransferIx, trimExecutable } from "../src/index.js";

const signer = (a: string) => ({ address: a as Address }) as TransactionSigner;

describe("SPL and System helpers", () => {
  it("MintToChecked encodes amount and decimals, mint authority signs read-only", () => {
    const ix = mintToCheckedIx("Mint" as Address, "Dest" as Address, signer("Auth"), 1_000_000_000n, 6);
    expect(ix.programAddress).toBe(TOKEN_PROGRAM);
    expect([...ix.data!]).toEqual([14, 0, 0xCA, 0x9A, 0x3B, 0, 0, 0, 0, 6]);
    expect(ix.accounts!.map((a) => [a.address, a.role])).toEqual([
      ["Mint", AccountRole.WRITABLE],
      ["Dest", AccountRole.WRITABLE],
      ["Auth", AccountRole.READONLY_SIGNER],
    ]);
  });

  it("System transfer encodes lamports, sender signs and pays", () => {
    const ix = systemTransferIx(signer("From"), "To" as Address, 20_000_000n);
    expect(ix.programAddress).toBe(SYSTEM_PROGRAM);
    const dv = new DataView(ix.data!.buffer, ix.data!.byteOffset);
    expect(dv.getUint32(0, true)).toBe(2);
    expect(dv.getBigUint64(4, true)).toBe(20_000_000n);
    expect(ix.accounts!.map((a) => a.role)).toEqual([AccountRole.WRITABLE_SIGNER, AccountRole.WRITABLE]);
  });
});

describe("program data", () => {
  it("strips the header and the trailing zero padding", () => {
    const data = new Uint8Array(PROGRAM_DATA_HEADER + 8);
    data.set([1, 2, 0, 3], PROGRAM_DATA_HEADER);
    expect([...trimExecutable(data)]).toEqual([1, 2, 0, 3]);
    expect(() => trimExecutable(new Uint8Array(10))).toThrow(/too short/);
  });
  it("reads the ProgramData address out of the program account", () => {
    const prog = new Uint8Array(36);
    prog[0] = 2;
    prog.fill(1, 4, 36);
    expect(programDataAddressOf(prog)).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    expect(() => programDataAddressOf(new Uint8Array(10))).toThrow();
  });
});
