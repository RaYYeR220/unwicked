import { describe, expect, it } from "vitest";
import {
  UNWICKED_PROGRAM_ID, configPda, hedgerPda, marketPda, positionMintPda, seriesPda, shareMintPda, symbolBytes, vaultPda, vaultUsdcPda,
} from "../src/index.js";

describe("pdas_match_pinned_addresses", () => {
  it("program id", () => expect(UNWICKED_PROGRAM_ID).toBe("uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG"));
  it("vault", async () => expect((await vaultPda())[0]).toBe("3xaFSkzrCakzaZG3mB6vGLi8HtbNXFvPzqRMYXb2hwz8"));
  it("hedger", async () => expect((await hedgerPda())[0]).toBe("FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6A"));
  it("derive consistently and distinctly", async () => {
    const all = [
      (await configPda())[0], (await vaultPda())[0], (await vaultUsdcPda())[0], (await shareMintPda())[0], (await hedgerPda())[0],
    ];
    expect(new Set(all).size).toBe(5);
    const [m] = await marketPda("BTC-PERP");
    expect((await marketPda(symbolBytes("BTC-PERP")))[0]).toBe(m);
    const [s1] = await seriesPda(m, 1_800_000_000n);
    const [s2] = await seriesPda(m, 1_800_086_400);
    expect(s1).not.toBe(s2);
    const [p0] = await positionMintPda(s1, -20, 0);
    expect(p0).not.toBe((await positionMintPda(s1, -20, 1))[0]);
    expect(p0).not.toBe((await positionMintPda(s1, -19, 0))[0]);
  });
  it("rejects symbols over 16 bytes", () => expect(() => symbolBytes("X".repeat(17))).toThrow());
});
