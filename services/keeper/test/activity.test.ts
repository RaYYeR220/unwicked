import { describe, expect, it, vi } from "vitest";
import { type Address, getAddressDecoder } from "@solana/kit";
import { UNWICKED_PROGRAM_ID } from "@unwicked/sdk";
import idl from "@unwicked/sdk/idl" with { type: "json" };
import { createApp, normaliseIp } from "../src/api.js";
import { processTransaction } from "../src/indexer.js";
import { type Store, MemoryStore, SqliteStore, categoryOfEvent } from "../src/store.js";

const P = UNWICKED_PROGRAM_ID;
const dec = getAddressDecoder();
const key = (n: number) => {
  const b = new Uint8Array(32);
  b[0] = n;
  b[31] = 5;
  return b;
};
const A = (n: number): Address => dec.decode(key(n));

const typeDefs = Object.fromEntries((idl.types as any[]).map((t) => [t.name, t]));
const SIZE: Record<string, number> = { u8: 1, bool: 1, u16: 2, i16: 2, u32: 4, u64: 8, i64: 8, u128: 16, i128: 16 };

/** Program-data log line for `name` built straight from the IDL field list (independent of the keeper decoder). */
function eventLine(name: string, v: Record<string, any>): string {
  const ev = (idl.events as any[]).find((e) => e.name === name);
  const out: number[] = [...ev.discriminator];
  for (const f of typeDefs[name].type.fields) {
    const x = v[f.name];
    if (x === undefined) throw new Error(`${name}.${f.name} missing`);
    if (f.type === "pubkey") out.push(...(x as Uint8Array));
    else if (f.type === "bool") out.push(x ? 1 : 0);
    else {
      const n = SIZE[f.type]!;
      let b = BigInt(x);
      if (b < 0n) b += 1n << BigInt(8 * n);
      for (let i = 0; i < n; i++, b >>= 8n) out.push(Number(b & 0xffn));
    }
  }
  return `Program data: ${Buffer.from(out).toString("base64")}`;
}

const tx = (signature: string, slot: number, lines: string[], feePayer = "payer1") => ({
  signature, slot, blockTime: 1_700_000_000 + slot, err: null, feePayer,
  logs: [`Program ${P} invoke [1]`, ...lines, `Program ${P} success`],
});

const S1 = key(1);
const hedged = eventLine("Hedged", { market: key(9), before: 0, after: -42, target: -42, mark: 150n * 10n ** 12n, lots: 42, reduce_only: false, slot: 777 });
const sampled = eventLine("SampleRecorded", { series: S1, mark: 150n * 10n ** 12n, mark_slot: 123, samples: 2, bucket: 1, ts: 1_800_000_020 });
const settled = eventLine("Settled", { series: S1, settle_price: 151n * 10n ** 12n, samples: 15, total_payout: 5_000_000 });
const redeemed = eventLine("Redeemed", { series: S1, idx: -20, side: 0, qty: 40_000_000, payout: 2_000_000, settle_price: 151n * 10n ** 12n });
const bought = eventLine("Bought", { series: S1, idx: -20, side: 0, qty: 100_000_000, cost: 3_000_000, model: 2_900_000, mark: 150n * 10n ** 12n });

function load(store: Store) {
  processTransaction(store, tx("sigBuy", 10, [bought]));
  processTransaction(store, tx("sigHedge", 20, [hedged], "keeper"));
  processTransaction(store, tx("sigSample", 30, [sampled], "keeper"));
  processTransaction(store, tx("sigSettle", 40, [settled], "keeper"));
  processTransaction(store, tx("sigRedeem", 50, [redeemed]));
}

describe.each([
  ["memory", () => new MemoryStore()],
  ["sqlite", () => new SqliteStore(":memory:")],
])("activity mapping (%s store)", (_n, make) => {
  it("Hedged is hedge, SampleRecorded and Settled are settle, Redeemed is a trade of the holder", () => {
    const store = make();
    load(store);
    const by = (t?: "hedge" | "settle" | "trade" | "refusal") => store.activity(t, 50).map((r) => r.name);
    expect(by("hedge")).toEqual(["Hedged"]);
    expect(by("settle")).toEqual(["Settled", "SampleRecorded"]);
    expect(by("trade")).toEqual(["Redeemed", "Bought"]);
    // newest first, refusals included (a bare success with no event is not a refusal, so none here)
    expect(by(undefined)).toEqual(["Redeemed", "Settled", "SampleRecorded", "Hedged", "Bought"])
    const h = store.activity("hedge", 5)[0]!;
    expect(h.data).toMatchObject({ before: "0", after: "-42", target: "-42", lots: "42", reduce_only: false, slot: "777" });
    expect(h.owner).toBe("keeper");
    const s = store.activity("settle", 5).find((r) => r.name === "SampleRecorded")!;
    expect(s.series).toBe(A(1));
    expect(s.data).toMatchObject({ samples: 2, bucket: "1", mark_slot: "123" });
  });

  it("a redeem takes the redeemed quantity off the holder's net position", () => {
    const store = make();
    load(store);
    expect(store.positions("payer1")).toEqual([{ series: A(1), strikeIdx: -20, side: 0, qty: "60000000" }]);
    processTransaction(store, tx("sigRedeem2", 70, [eventLine("Redeemed", { series: S1, idx: -20, side: 0, qty: 60_000_000, payout: 1, settle_price: 1 })]));
    expect(store.positions("payer1")).toEqual([]);
  });

  it("is idempotent: the same transaction twice stores one row", () => {
    const store = make();
    load(store);
    load(store);
    expect(store.activity("settle", 50)).toHaveLength(2);
  });
});

describe("categoryOfEvent", () => {
  it("covers the new events and leaves admin events unlisted", () => {
    expect(categoryOfEvent("Hedged")).toBe("hedge");
    expect(categoryOfEvent("HedgeSynced")).toBe("hedge");
    expect(categoryOfEvent("SampleRecorded")).toBe("settle");
    expect(categoryOfEvent("Settled")).toBe("settle");
    expect(categoryOfEvent("Redeemed")).toBe("trade");
    expect(categoryOfEvent("Bought")).toBe("trade");
    expect(categoryOfEvent("SeriesUpdated")).toBeUndefined();
    expect(categoryOfEvent("CollateralMoved")).toBeUndefined();
  });

  it("every event in the IDL decodes through the indexer path (no field type the keeper cannot read)", () => {
    for (const e of idl.events as any[]) {
      const v: Record<string, any> = {};
      for (const f of typeDefs[e.name].type.fields) v[f.name] = f.type === "pubkey" ? key(3) : f.type === "bool" ? true : 1;
      // array fields (MarketAdded.symbol) are not covered by the tiny encoder above
      if (typeDefs[e.name].type.fields.some((f: any) => typeof f.type === "object")) continue;
      const store = new MemoryStore();
      const r = processTransaction(store, tx(`sig-${e.name}`, 1, [eventLine(e.name, v)]));
      expect(r.events, e.name).toBe(1);
    }
  });
});

describe("normaliseIp", () => {
  it("malformed IPv6 is unknown, not a RangeError", () => {
    for (const bad of ["1:2:3:4:5:6:7:8::9", "1:2:3:4:5:6:7::8", "1:2:3:4:5:6:7:8:9::", "::1:2:3:4:5:6:7:8", ":::", "1::2::3", "gggg::1", "1:2:3", ""]) {
      expect(() => normaliseIp(bad), bad).not.toThrow();
      expect(normaliseIp(bad), bad).toBeUndefined();
    }
    expect(normaliseIp("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(normaliseIp("::1")).toBe("0:0:0:0::/64");
    expect(normaliseIp("1:2:3:4:5:6:7::")).toBe("1:2:3:4::/64"); // "::" = one zero group: valid
  });

  it("a malformed address in the trusted header is a 400, never a 500", async () => {
    const demo = { try: vi.fn(), tryRefused: vi.fn() };
    const app = createApp({
      cfg: { corsOrigins: ["*"], trustProxy: true, metaImageBase: "x" }, store: new MemoryStore(), getSnapshot: () => undefined,
      oracle: new Map(), jobs: () => [], demo: demo as never,
    });
    const r = await app.request("/demo/try", {
      method: "POST", body: JSON.stringify({ market: "BTC", side: "long", leverage: 10 }),
      headers: { "content-type": "application/json", "x-forwarded-for": "1:2:3:4:5:6:7:8::9" },
    });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toBe("ClientIpUnknown");
    expect(demo.try).not.toHaveBeenCalled();
  });
});
