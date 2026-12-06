/**
 * Phoenix's on-chain PerpAssetMap, read the way the program reads it (offsets from
 * programs/unwicked/src/phoenix/read.rs). `add_market` stores the map SLOT of a market as its
 * `asset_index`, which is not Phoenix's REST `assetId`; the slot is found by scanning for the market account.
 * Market identity is immutable once added, so the script checks the entry before it adds anything.
 */
import { getAddressDecoder } from "@solana/kit";

const addrDec = getAddressDecoder();
export const MAP_HEADER_LEN = 48;
export const MAP_SLOTS_USED_OFFSET = 32;
export const MAP_ENTRY_LEN = 1584;
const ENTRY_SYMBOL = 0;
const ENTRY_MARKET_ACCOUNT = 920;
const ENTRY_TICK_SIZE = 952;
const ENTRY_ASSET_ID_LO = 960;
const ENTRY_BASE_LOT_DECIMALS = 962;
const ENTRY_ASSET_ID_HI = 964;
const ENTRY_TOMBSTONED = 1466;
const ENTRY_VARIANT = MAP_ENTRY_LEN - 1;

export interface MapEntryView {
  /** Slot in the map: what `Market.asset_index` must hold. */
  slot: number;
  symbol: string;
  marketAccount: string;
  tickSize: bigint;
  assetId: number;
  baseLotDecimals: number;
}

export function slotsUsed(data: Uint8Array): number {
  if (data.length < MAP_HEADER_LEN) throw new Error("PerpAssetMap too short");
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(MAP_SLOTS_USED_OFFSET, true);
}

export function parseEntry(data: Uint8Array, slot: number): MapEntryView | undefined {
  const start = MAP_HEADER_LEN + slot * MAP_ENTRY_LEN;
  const e = data.subarray(start, start + MAP_ENTRY_LEN);
  if (e.length < MAP_ENTRY_LEN) return undefined;
  if (e[ENTRY_TOMBSTONED] !== 0 || e[ENTRY_VARIANT] !== 0) return undefined; // dead slot or spot collection
  const dv = new DataView(e.buffer, e.byteOffset, e.byteLength);
  const sym = e.subarray(ENTRY_SYMBOL, ENTRY_SYMBOL + 16);
  const end = sym.indexOf(0);
  return {
    slot,
    symbol: new TextDecoder().decode(end < 0 ? sym : sym.subarray(0, end)),
    marketAccount: addrDec.decode(e.slice(ENTRY_MARKET_ACCOUNT, ENTRY_MARKET_ACCOUNT + 32)),
    tickSize: dv.getBigUint64(ENTRY_TICK_SIZE, true),
    assetId: dv.getUint16(ENTRY_ASSET_ID_LO, true) | (dv.getUint16(ENTRY_ASSET_ID_HI, true) << 16),
    baseLotDecimals: dv.getInt8(ENTRY_BASE_LOT_DECIMALS),
  };
}

/** Live perp entry whose market account is `market`, or undefined. */
export function findEntryByMarket(data: Uint8Array, market: string): MapEntryView | undefined {
  const n = slotsUsed(data);
  for (let i = 0; i < n; i++) {
    const e = parseEntry(data, i);
    if (e && e.marketAccount === market) return e;
  }
  return undefined;
}

export interface Expected {
  symbol: string;
  marketPubkey: string;
  tickSize: bigint;
  baseLotsDecimals: number;
  assetId: number;
}

/** Entry for `exp.marketPubkey` plus every reason it does not match what we are about to register. */
export function checkAgainstMap(data: Uint8Array, exp: Expected): { entry?: MapEntryView; problems: string[] } {
  const entry = findEntryByMarket(data, exp.marketPubkey);
  if (!entry) return { problems: [`${exp.symbol}: market ${exp.marketPubkey} is not in Phoenix's on-chain PerpAssetMap`] };
  const p: string[] = [];
  if (entry.symbol !== exp.symbol) p.push(`${exp.symbol}: on-chain symbol is "${entry.symbol}"`);
  if (entry.tickSize !== exp.tickSize) p.push(`${exp.symbol}: on-chain tick size ${entry.tickSize} vs ${exp.tickSize}`);
  if (entry.baseLotDecimals !== exp.baseLotsDecimals) p.push(`${exp.symbol}: on-chain lot decimals ${entry.baseLotDecimals} vs ${exp.baseLotsDecimals}`);
  if (entry.assetId !== exp.assetId) p.push(`${exp.symbol}: on-chain asset id ${entry.assetId} vs REST ${exp.assetId}`);
  return { entry, problems: p };
}

// ------------------------------------------------------------ mark fields (devnet relay)

/** Offsets of the mark inside one entry (programs/unwicked/src/phoenix/read.rs: `TicksAtSlot { slot, ticks }`). */
export const ENTRY_MARK_SLOT = 32;
export const ENTRY_MARK_TICKS = 40;

/** An entry with everything the devnet mirror stores: static identity plus the mark and the mainnet slot it was printed at. */
export interface MapMarkEntry extends MapEntryView {
  /** The 16 raw symbol bytes (the mirror stores them verbatim). */
  symbolBytes: Uint8Array;
  markTicks: bigint;
  /** Mainnet slot of that mark. */
  markSlot: bigint;
}

/** Byte range of one entry inside the map account: what a `dataSlice` read of a single market needs. */
export const entryRange = (slot: number): { offset: number; length: number } => ({ offset: MAP_HEADER_LEN + slot * MAP_ENTRY_LEN, length: MAP_ENTRY_LEN });

/** Parse one entry from a slice that starts at the entry (a `dataSlice` read) or from the whole map (`slot` indexes into it). */
export function parseMarkEntry(data: Uint8Array, slot: number, sliced = false): MapMarkEntry | undefined {
  const base = sliced ? 0 : MAP_HEADER_LEN + slot * MAP_ENTRY_LEN;
  const e = data.subarray(base, base + MAP_ENTRY_LEN);
  if (e.length < MAP_ENTRY_LEN) return undefined;
  // reuse the identity parser on a one-entry buffer so both paths read the same offsets
  const one = new Uint8Array(MAP_HEADER_LEN + MAP_ENTRY_LEN);
  one.set(e, MAP_HEADER_LEN);
  const id = parseEntry(one, 0);
  if (!id) return undefined;
  const dv = new DataView(e.buffer, e.byteOffset, e.byteLength);
  return {
    ...id,
    slot,
    symbolBytes: e.slice(0, 16),
    markSlot: dv.getBigUint64(ENTRY_MARK_SLOT, true),
    markTicks: dv.getBigUint64(ENTRY_MARK_TICKS, true),
  };
}
