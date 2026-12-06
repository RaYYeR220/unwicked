import { describe, expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { MAP_ENTRY_LEN, MAP_HEADER_LEN, readMapMarks } from "../src/index.js";

/** A PerpAssetMap account with live perp entries at `live` slots (mark slot = 1000 + slot, ticks = 100 + slot). */
function mapWith(total: number, live: number[]): Uint8Array {
  const data = new Uint8Array(MAP_HEADER_LEN + total * MAP_ENTRY_LEN);
  for (const s of live) {
    const e = data.subarray(MAP_HEADER_LEN + s * MAP_ENTRY_LEN, MAP_HEADER_LEN + (s + 1) * MAP_ENTRY_LEN);
    const dv = new DataView(e.buffer, e.byteOffset, e.byteLength);
    e.set(new TextEncoder().encode(`SYM${s}`));
    dv.setBigUint64(32, BigInt(1000 + s), true);
    dv.setBigUint64(40, BigInt(100 + s), true);
    e[920] = s + 1; // market account bytes
    dv.setBigUint64(952, 10n, true);
    dv.setUint16(960, s, true);
    e[962] = 4;
  }
  return data;
}

function fakeRpc(data: Uint8Array | null, contextSlots: bigint[]) {
  const calls: { offset: number; length: number }[] = [];
  let i = 0;
  const rpc = {
    getAccountInfo: (_a: Address, cfg: { dataSlice: { offset: number; length: number } }) => ({
      send: async () => {
        calls.push(cfg.dataSlice);
        const slot = contextSlots[Math.min(i++, contextSlots.length - 1)]!;
        if (!data) return { context: { slot }, value: null };
        const part = data.subarray(cfg.dataSlice.offset, cfg.dataSlice.offset + cfg.dataSlice.length);
        return { context: { slot }, value: { data: [Buffer.from(part).toString("base64"), "base64"] } };
      },
    }),
  };
  return { rpc: rpc as never, calls };
}

describe("readMapMarks", () => {
  it("reads neighbouring slots in one sliced call and far-apart ones in another", async () => {
    const map = mapWith(60, [1, 2, 3, 5, 40]);
    const { rpc, calls } = fakeRpc(map, [500n, 502n]);
    const r = await readMapMarks(rpc, "Map" as Address, [40, 1, 5, 2, 3]);
    expect(calls).toEqual([
      { offset: MAP_HEADER_LEN + 1 * MAP_ENTRY_LEN, length: 5 * MAP_ENTRY_LEN },
      { offset: MAP_HEADER_LEN + 40 * MAP_ENTRY_LEN, length: MAP_ENTRY_LEN },
    ]);
    expect(r.calls).toBe(2);
    expect([...r.entries.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3, 5, 40]);
    expect(r.entries.get(5)).toMatchObject({ slot: 5, symbol: "SYM5", markSlot: 1005n, markTicks: 105n, tickSize: 10n, baseLotDecimals: 4 });
    expect(r.contextSlotMin).toBe(500n);
    expect(r.contextSlotMax).toBe(502n);
  });

  it("one call for ten markets in a tight range", async () => {
    const live = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const { rpc } = fakeRpc(mapWith(20, live), [10n]);
    const r = await readMapMarks(rpc, "Map" as Address, live);
    expect(r.calls).toBe(1);
    expect(r.entries.size).toBe(10);
  });

  it("reports a dead slot and a missing account instead of returning a stale entry", async () => {
    const map = mapWith(10, [1]);
    map[MAP_HEADER_LEN + 2 * MAP_ENTRY_LEN + 1466] = 1; // tombstoned
    const dead = fakeRpc(map, [10n]);
    const r = await readMapMarks(dead.rpc, "Map" as Address, [1, 2]);
    expect(r.entries.has(1)).toBe(true);
    expect(r.problems.get(2)).toMatch(/not a live perp/);
    const gone = fakeRpc(null, [10n]);
    const g = await readMapMarks(gone.rpc, "Map" as Address, [1]);
    expect(g.entries.size).toBe(0);
    expect(g.problems.get(1)).toMatch(/missing/);
  });

  it("a slot past the end of the account is a problem, not a crash", async () => {
    const { rpc } = fakeRpc(mapWith(3, [1]), [10n]);
    const r = await readMapMarks(rpc, "Map" as Address, [1, 30]);
    expect(r.problems.get(30)).toBeDefined();
  });
});
