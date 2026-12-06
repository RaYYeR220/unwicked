/**
 * The devnet mark relay, pure and chain-agnostic: which Phoenix mainnet marks may be posted into the
 * program's MarkMirror (`selectPostable`) and how the PerpAssetMap entries are read with as few calls as
 * possible (`readMapMarks`). The keeper's relay job and `pnpm init:devnet` share this code.
 */
import type { Address, GetAccountInfoApi, Rpc } from "@solana/kit";
import { type MirrorEntry } from "./accounts.js";
import { CACHE_FRESH_SLOTS, MAINNET_MARK_MAX_AGE_SLOTS, MIRROR_MAX_STEP_BPS } from "./constants.js";
import { type MapMarkEntry, MAP_ENTRY_LEN, MAP_HEADER_LEN, parseMarkEntry } from "./phoenix-map.js";
import type { MarkPost } from "./tx.js";

export interface PostableInput {
  /** Launch symbols in the order they are posted. */
  symbols: readonly string[];
  /** Phoenix mainnet PerpAssetMap entries by symbol, as read now. */
  entries: ReadonlyMap<string, MapMarkEntry>;
  /** Current mainnet slot (the clock the mark's age is judged on). */
  mainnetSlot: bigint;
  /** Current devnet slot. */
  devnetSlot: bigint;
  /** The mirror's entries now (empty before the first post). */
  mirror: readonly MirrorEntry[];
  maxAgeSlots?: bigint;
}

export interface Skipped {
  symbol: string;
  reason: string;
}

export interface Postable {
  posts: { symbol: string; post: MarkPost; ageSlots: bigint }[];
  skipped: Skipped[];
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Entries `post_marks` would accept right now. An entry is left out, never posted stale or half-valid, when:
 * it is missing from the map; its mark is 0; its mainnet slot is older than `MAINNET_MARK_MAX_AGE_SLOTS`
 * (devnet freshness then lapses and sales halt, fail closed); the mark has not advanced past the mirror's
 * source slot; the mirror entry was already written in this devnet slot; the move from a mark posted within
 * `CACHE_FRESH_SLOTS` is over the 10% step bound; or a static field differs from the mirror's (immutable).
 * Leaving one out matters because the program reverts the WHOLE call when one entry is refused.
 */
export function selectPostable(i: PostableInput): Postable {
  const maxAge = i.maxAgeSlots ?? BigInt(MAINNET_MARK_MAX_AGE_SLOTS);
  const out: Postable = { posts: [], skipped: [] };
  const skip = (symbol: string, reason: string) => out.skipped.push({ symbol, reason });
  for (const symbol of i.symbols) {
    const e = i.entries.get(symbol);
    if (!e) {
      skip(symbol, "not in Phoenix's PerpAssetMap");
      continue;
    }
    if (e.markTicks === 0n) {
      skip(symbol, "mainnet mark is 0");
      continue;
    }
    const age = i.mainnetSlot - e.markSlot;
    if (age > maxAge) {
      skip(symbol, `mainnet mark is ${age} slots old (limit ${maxAge}); not posted, devnet sales for it halt`);
      continue;
    }
    const cur = i.mirror.find((m) => m.assetIndex === e.slot);
    if (cur) {
      if (cur.marketAccount !== e.marketAccount || cur.tickSize !== e.tickSize || cur.assetId !== e.assetId || cur.baseLotDecimals !== e.baseLotDecimals || !sameBytes(cur.symbol, e.symbolBytes)) {
        skip(symbol, "static fields differ from the mirror's (immutable there); needs a program decision");
        continue;
      }
      if (e.markSlot <= cur.sourceSlot) {
        skip(symbol, `mainnet mark slot ${e.markSlot} has not advanced past the mirror's ${cur.sourceSlot}`);
        continue;
      }
      if (cur.postedSlot >= i.devnetSlot) {
        skip(symbol, "the mirror entry was already written in this devnet slot");
        continue;
      }
      if (i.devnetSlot - cur.postedSlot <= BigInt(CACHE_FRESH_SLOTS)) {
        const diff = e.markTicks > cur.markTicks ? e.markTicks - cur.markTicks : cur.markTicks - e.markTicks;
        if (diff * 10_000n > cur.markTicks * BigInt(MIRROR_MAX_STEP_BPS)) {
          skip(symbol, `mark moved ${cur.markTicks} -> ${e.markTicks} ticks, past the ${MIRROR_MAX_STEP_BPS / 100}% step bound`);
          continue;
        }
      }
    }
    out.posts.push({
      symbol,
      ageSlots: age,
      post: { assetIndex: e.slot, symbol: e.symbolBytes, marketAccount: e.marketAccount as Address, tickSize: e.tickSize, assetId: e.assetId, baseLotDecimals: e.baseLotDecimals, markTicks: e.markTicks, sourceSlot: e.markSlot },
    });
  }
  return out;
}

// ------------------------------------------------------------------ reading the map

export interface MapMarkRead {
  /** Live entries by map slot. */
  entries: Map<number, MapMarkEntry>;
  /** Slots that could not be read as a live perp, with why. */
  problems: Map<number, string>;
  /** The lowest and highest `context.slot` among the reads. Undefined when nothing was read. */
  contextSlotMin?: bigint;
  contextSlotMax?: bigint;
  /** getAccountInfo calls made. */
  calls: number;
}

/**
 * Read the entries of `slots` from Phoenix's PerpAssetMap, merging neighbours into one `dataSlice`
 * read (a gap of up to `maxGapEntries` unused entries is read through rather than split). Ten launch
 * markets are a handful of calls at most, usually one. Mainnet is read-only here.
 */
export async function readMapMarks(
  rpc: Rpc<GetAccountInfoApi>,
  mapAddress: Address,
  slots: readonly number[],
  opts: { maxGapEntries?: number } = {},
): Promise<MapMarkRead> {
  const maxGap = opts.maxGapEntries ?? 8;
  const sorted = [...new Set(slots)].sort((a, b) => a - b);
  const groups: number[][] = [];
  for (const s of sorted) {
    const g = groups[groups.length - 1];
    if (g && s - g[g.length - 1]! - 1 <= maxGap) g.push(s);
    else groups.push([s]);
  }
  const out: MapMarkRead = { entries: new Map(), problems: new Map(), calls: 0 };
  for (const g of groups) {
    const first = g[0]!;
    const length = (g[g.length - 1]! - first + 1) * MAP_ENTRY_LEN;
    const res = await rpc.getAccountInfo(mapAddress, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: MAP_HEADER_LEN + first * MAP_ENTRY_LEN, length } }).send();
    out.calls++;
    if (out.contextSlotMin === undefined || res.context.slot < out.contextSlotMin) out.contextSlotMin = res.context.slot;
    if (out.contextSlotMax === undefined || res.context.slot > out.contextSlotMax) out.contextSlotMax = res.context.slot;
    if (!res.value) {
      for (const s of g) out.problems.set(s, "PerpAssetMap account missing");
      continue;
    }
    const data = Uint8Array.from(Buffer.from(res.value.data[0], "base64"));
    for (const s of g) {
      const e = parseMarkEntry(data.subarray((s - first) * MAP_ENTRY_LEN), s, true);
      if (e) out.entries.set(s, e);
      else out.problems.set(s, `map slot ${s} is not a live perp`);
    }
  }
  return out;
}
