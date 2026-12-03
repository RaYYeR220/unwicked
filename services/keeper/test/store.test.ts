import { describe, expect, it } from "vitest";
import { getAddressEncoder, type Address } from "@solana/kit";
import { missingFromTable, parseLookupTable } from "../src/alt.js";
import { OracleSource, PacedHttp } from "../src/oracle.js";
import { SqliteStore } from "../src/store.js";

describe("sqlite store", () => {
  it("dedupes events and refusals, lists activity by type, nets positions", () => {
    const s = new SqliteStore(":memory:");
    const ev = (sig: string, name: string, qty: string, slot: number) =>
      s.addEvent({ signature: sig, index: 0, slot, blockTime: 9, name, owner: "alice", series: "S", data: { series: "S", idx: 4, side: 1, qty } });
    expect(ev("a", "Bought", "1000", 1)).toBe(true);
    expect(ev("a", "Bought", "1000", 1)).toBe(false);
    ev("b", "Closed", "400", 2);
    expect(s.addEvent({ signature: "c", index: 0, slot: 3, blockTime: null, name: "Hedged", data: { lots: "5" } })).toBe(true);
    expect(s.addEvent({ signature: "d", index: 0, slot: 4, blockTime: null, name: "SeriesCreated", data: {} })).toBe(true); // stored, not listed
    s.addRefusal({ signature: "r", slot: 5, blockTime: 9, errorCode: 6006, errorName: "LeverageOutOfBounds", instruction: "Buy", signer: "alice" });
    expect(s.addRefusal({ signature: "r", slot: 5, blockTime: 9, errorCode: 6006, errorName: "LeverageOutOfBounds", instruction: "Buy" })).toBe(false);
    expect(s.positions("alice")).toEqual([{ series: "S", strikeIdx: 4, side: 1, qty: "600" }]);
    expect(s.activity(undefined, 10).map((r) => r.signature)).toEqual(["r", "c", "b", "a"]);
    expect(s.activity("hedge", 10)[0]).toMatchObject({ name: "Hedged", data: { lots: "5" } });
    expect(s.activity("refusal", 10)[0]).toMatchObject({ name: "LeverageOutOfBounds", data: { errorCode: 6006, instruction: "Buy" } });
    expect(s.refusalCounts()).toEqual([{ errorName: "LeverageOutOfBounds", count: 1 }]);
    s.setKv("k", "v1");
    s.setKv("k", "v2");
    expect(s.getKv("k")).toBe("v2");
    expect(s.getKv("missing")).toBeUndefined();
    s.close();
  });
});

describe("lookup table", () => {
  it("parses addresses and the last-extended slot, and lists what is missing", () => {
    const enc = getAddressEncoder();
    const a = "uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG" as Address;
    const b = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as Address;
    const data = new Uint8Array(56 + 64);
    new DataView(data.buffer).setBigUint64(12, 4242n, true);
    data.set(enc.encode(a), 56);
    data.set(enc.encode(b), 88);
    const t = parseLookupTable(data);
    expect(t.addresses).toEqual([a, b]);
    expect(t.lastExtendedSlot).toBe(4242n);
    expect(missingFromTable([a, "x" as Address, b], t.addresses)).toEqual(["x"]);
  });
});

describe("oracle source", () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  it("reads candles, funding and the right Deribit currency, with pacing", async () => {
    const urls: string[] = [];
    const sleeps: number[] = [];
    const fetchFn = async (url: string) => {
      urls.push(url);
      if (url.includes("/v1/candles/")) return json([{ time: 2, close: 11 }, { time: 1, close: 10 }]);
      if (url.includes("/v1/funding/")) return json({ rates: [{ timestamp: 1, fundingRatePercentage: "0.002" }] });
      return json({ result: [{ instrument_name: "SOL_USDC-1JAN27-70-C", mark_iv: 80, underlying_price: 70 }] });
    };
    const src = new OracleSource("https://p", "https://d/api/v2", new PacedHttp(1000, fetchFn as never, async (ms) => void sleeps.push(ms)));
    expect(await src.hourlyCloses("SOL", Date.UTC(2026, 11, 3))).toEqual([10, 11]);
    expect(await src.fundingPpm("SOL", Date.now())).toBe(20n);
    expect(await src.atmIv("SOL", Date.UTC(2026, 11, 3))).toBeCloseTo(0.8);
    expect(urls[2]).toContain("currency=USDC");
    expect(await src.atmIv("NVDA", Date.now())).toBeUndefined();
    expect(sleeps.length).toBeGreaterThan(0); // calls were spaced
  });
});
