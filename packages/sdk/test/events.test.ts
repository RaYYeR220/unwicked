import type { Address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  EVENT_NAMES, UNWICKED_PROGRAM_ID, decodeEvent, decodeEventLog, decodeTxEvents, eventsNamed, type HedgedEvent, type RedeemedEvent,
  type SampleRecordedEvent, type SettledEvent,
} from "../src/index.js";
import idl from "../src/idl/unwicked.devnet.json" with { type: "json" };
import { addr, encodeAccount } from "./fixtures.js";

const snake2camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
const typeDefs = Object.fromEntries((idl.types as any[]).map((t) => [t.name, t]));
const PHOENIX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";

/** Deterministic sample value per IDL type (extremes where it helps), as encoder input and expected decode. */
function sample(t: any, seed: number): { input: any; expected: any } {
  if (typeof t === "string") {
    switch (t) {
      case "u8": return { input: 200 - (seed % 50), expected: 200 - (seed % 50) };
      case "bool": return { input: seed % 2 === 0, expected: seed % 2 === 0 };
      case "u16": return { input: 65_000 - seed, expected: 65_000 - seed };
      case "i16": return { input: -300 - seed, expected: -300 - seed };
      case "u32": return { input: 4_000_000_000 - seed, expected: 4_000_000_000 - seed };
      case "u64": return { input: 2n ** 64n - 1n - BigInt(seed), expected: 2n ** 64n - 1n - BigInt(seed) };
      case "i64": return { input: -(2n ** 63n) + BigInt(seed), expected: -(2n ** 63n) + BigInt(seed) };
      case "u128": return { input: 2n ** 128n - 1n - BigInt(seed), expected: 2n ** 128n - 1n - BigInt(seed) };
      case "i128": return { input: -(2n ** 127n) + BigInt(seed), expected: -(2n ** 127n) + BigInt(seed) };
      case "pubkey": {
        const a = addr(seed + 1);
        return { input: require58(a), expected: a };
      }
    }
    throw new Error("type " + t);
  }
  if (t.array) {
    const [inner, n] = t.array;
    const items = Array.from({ length: n }, (_, i) => sample(inner, seed + i));
    return { input: items.map((x) => x.input), expected: inner === "u8" ? Uint8Array.from(items.map((x) => x.expected)) : items.map((x) => x.expected) };
  }
  if (t.vec) {
    const items = Array.from({ length: 3 }, (_, i) => sample(t.vec, seed + i));
    return { input: items.map((x) => x.input), expected: items.map((x) => x.expected) };
  }
  if (t.defined) {
    const def = typeDefs[t.defined.name];
    const input: Record<string, any> = {};
    const expected: Record<string, any> = {};
    def.type.fields.forEach((f: any, i: number) => {
      const s = sample(f.type, seed + i);
      input[f.name] = s.input;
      expected[snake2camel(f.name)] = s.expected;
    });
    return { input, expected };
  }
  throw new Error("type " + JSON.stringify(t));
}
function require58(a: Address): Uint8Array {
  // independent base58 decode (kit's decoder only goes bytes -> address)
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n;
  for (const ch of a) n = n * 58n + BigInt(alphabet.indexOf(ch));
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
  return out;
}

/** Event bytes via the same IDL-driven test encoder that builds account bytes (it prefixes an account discriminator, swap it). */
function encodeEvent(name: string, input: Record<string, any>): Uint8Array {
  const ev = (idl.events as any[]).find((e) => e.name === name);
  // reuse encodeAccount's field walker by temporarily presenting the struct as an account
  (idl.accounts as any[]).push({ name, discriminator: ev.discriminator });
  try { return encodeAccount(name, input); } finally { (idl.accounts as any[]).pop(); }
}

const line = (b: Uint8Array) => `Program data: ${Buffer.from(b).toString("base64")}`;

describe("event decoders", () => {
  it("event_decode_round_trip: every IDL event decodes what the IDL layout encodes", () => {
    expect(EVENT_NAMES.length).toBe(idl.events.length);
    for (const [ei, ev] of (idl.events as any[]).entries()) {
      const fields: any[] = typeDefs[ev.name].type.fields;
      const input: Record<string, any> = {};
      const expected: Record<string, any> = {};
      fields.forEach((f, i) => {
        const s = sample(f.type, ei * 7 + i);
        input[f.name] = s.input;
        expected[snake2camel(f.name)] = s.expected;
      });
      const bytes = encodeEvent(ev.name, input);
      expect(Buffer.from(bytes.slice(0, 8)).toString("hex")).toBe(Buffer.from(ev.discriminator).toString("hex"));
      const got = decodeEvent(bytes)!;
      expect(got.name).toBe(ev.name);
      expect(got.data, ev.name).toEqual(expected);
      expect(decodeEventLog(line(bytes))).toEqual(got);
    }
  });

  it("the settlement and hedge events have the documented shapes", () => {
    const hedged = encodeEvent("Hedged", {
      market: new Uint8Array(require58(addr(2))), before: -5n, after: 12n, target: 12n, mark: 150n * 10n ** 12n, lots: 17n, reduce_only: true, slot: 999n,
    });
    expect(decodeEvent(hedged)!.data).toEqual<HedgedEvent>({
      market: addr(2), before: -5n, after: 12n, target: 12n, mark: 150n * 10n ** 12n, lots: 17n, reduceOnly: true, slot: 999n,
    });
    const sampled = encodeEvent("SampleRecorded", { series: new Uint8Array(require58(addr(3))), mark: 7n, mark_slot: 8n, samples: 2, bucket: 3n, ts: 1_800_000_060n });
    expect(decodeEvent(sampled)!.data).toEqual<SampleRecordedEvent>({ series: addr(3), mark: 7n, markSlot: 8n, samples: 2, bucket: 3n, ts: 1_800_000_060n });
    const settled = encodeEvent("Settled", { series: new Uint8Array(require58(addr(3))), settle_price: 101n * 10n ** 12n, samples: 15, total_payout: 123n });
    expect(decodeEvent(settled)!.data).toEqual<SettledEvent>({ series: addr(3), settlePrice: 101n * 10n ** 12n, samples: 15, totalPayout: 123n });
    const redeemed = encodeEvent("Redeemed", { series: new Uint8Array(require58(addr(3))), idx: -4, side: 1, qty: 9n, payout: 5n, settle_price: 6n });
    expect(decodeEvent(redeemed)!.data).toEqual<RedeemedEvent>({ series: addr(3), idx: -4, side: 1, qty: 9n, payout: 5n, settlePrice: 6n });
  });

  it("ignores foreign discriminators and truncated data", () => {
    expect(decodeEvent(new Uint8Array(40))).toBeUndefined();
    expect(decodeEvent(new Uint8Array(3))).toBeUndefined();
    const ok = encodeEvent("HedgeSynced", { market: new Uint8Array(require58(addr(2))), base_lots: 1n, slot: 2n });
    expect(decodeEvent(ok)).toBeDefined();
    expect(() => decodeEvent(ok.slice(0, ok.length - 3))).toThrow();
    expect(decodeEventLog(line(ok.slice(0, ok.length - 3)))).toBeUndefined();
    expect(decodeEventLog("Program log: hi")).toBeUndefined();
    expect(decodeEventLog("Program data: !!!")).toBeUndefined();
  });

  it("decodeTxEvents keeps only the program's own events, in order, with log indexes", () => {
    const a = encodeEvent("HedgeSynced", { market: new Uint8Array(require58(addr(2))), base_lots: 1n, slot: 2n });
    const b = encodeEvent("CollateralSwept", { unwrapped: 1n, returned: 2n, pending_withdraw_usdc: 3n });
    const logs = [
      `Program ${UNWICKED_PROGRAM_ID} invoke [1]`,
      "Program log: Instruction: SyncHedge",
      `Program ${PHOENIX} invoke [2]`,
      line(a), // a foreign program printing something that happens to decode: not ours
      `Program ${PHOENIX} success`,
      line(a),
      line(b),
      `Program ${UNWICKED_PROGRAM_ID} success`,
    ];
    const evs = decodeTxEvents(logs);
    expect(evs.map((e) => e.name)).toEqual(["HedgeSynced", "CollateralSwept"]);
    expect(evs.map((e) => e.index)).toEqual([5, 6]);
    expect(eventsNamed(evs, "CollateralSwept")).toEqual([{ unwrapped: 1n, returned: 2n, pendingWithdrawUsdc: 3n }]);
  });
});
