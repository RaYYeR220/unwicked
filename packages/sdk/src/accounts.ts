import {
  type Address,
  type Rpc,
  type GetAccountInfoApi,
  type GetMultipleAccountsApi,
  fetchEncodedAccount,
  getAddressDecoder,
} from "@solana/kit";
import { idl } from "./idl.js";
import { symbolBytes } from "./pdas.js";
import { MAX_LIVE_SERIES, MAX_MARKETS } from "./constants.js";
import { MAX_STRIKE_SLOTS } from "./math/quote.js";
import type { VolParams } from "./math/bs.js";

const addrDec = getAddressDecoder();

class Reader {
  private off = 8; // skip the account discriminator
  private view: DataView;
  constructor(private data: Uint8Array) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }
  u8() { return this.view.getUint8(this.off++); }
  i8() { return this.view.getInt8(this.off++); }
  bool() { return this.u8() !== 0; }
  u16() { const v = this.view.getUint16(this.off, true); this.off += 2; return v; }
  i16() { const v = this.view.getInt16(this.off, true); this.off += 2; return v; }
  u32() { const v = this.view.getUint32(this.off, true); this.off += 4; return v; }
  u64() { const v = this.view.getBigUint64(this.off, true); this.off += 8; return v; }
  i64() { const v = this.view.getBigInt64(this.off, true); this.off += 8; return v; }
  u128() { const lo = this.u64(); const hi = this.u64(); return (hi << 64n) | lo; }
  i128() { const lo = this.u64(); const hi = this.i64(); return (hi << 64n) | lo; }
  bytes(n: number) { const v = this.data.slice(this.off, this.off + n); this.off += n; return v; }
  pubkey(): Address { return addrDec.decode(this.bytes(32)); }
  get offset() { return this.off; }
}

const discriminators: Record<string, Uint8Array> = Object.fromEntries(
  (idl.accounts as { name: string; discriminator: number[] }[]).map((a) => [a.name, Uint8Array.from(a.discriminator)]),
);

function check(name: string, data: Uint8Array, size: number): void {
  const d = discriminators[name]!;
  if (data.length < 8 || !d.every((b, i) => data[i] === b)) {
    throw new Error(`not a ${name} account (discriminator mismatch)`);
  }
  if (data.length < size) throw new Error(`${name} account too short: ${data.length} < ${size}`);
}

const ZERO_ADDRESS = "11111111111111111111111111111111" as Address;
/** Registered markets / live series with the empty-slot placeholders removed. */
const nonEmpty = (xs: Address[]) => xs.filter((x) => x !== ZERO_ADDRESS);

export interface Config {
  admin: Address;
  riskAuthority: Address;
  keeper: Address;
  usdcMint: Address;
  paused: boolean;
  markFreshSlots: bigint;
  cacheFreshSlots: bigint;
  navFreshSlots: bigint;
  paramsStaleSecs: bigint;
  stressCapBps: number;
  /** All 12 slots as stored; empty slots are the system program address. */
  markets: Address[];
  marketCount: number;
  totalLiveSeries: number;
  bump: number;
  /** Per market slot (same index as `markets`): its Phoenix market. Empty slots are the system program address. */
  hedgeBooks: Address[];
  /** Per market slot: its isolated Phoenix subaccount (0 = cross). */
  hedgeSubs: number[];
}
export const CONFIG_SIZE = 8 + 32 * 4 + 1 + 8 * 4 + 2 + 32 * MAX_MARKETS + 1 + 2 + 1 + 32 * MAX_MARKETS + MAX_MARKETS;

export function decodeConfig(data: Uint8Array): Config {
  check("Config", data, CONFIG_SIZE);
  const r = new Reader(data);
  return {
    admin: r.pubkey(),
    riskAuthority: r.pubkey(),
    keeper: r.pubkey(),
    usdcMint: r.pubkey(),
    paused: r.bool(),
    markFreshSlots: r.u64(),
    cacheFreshSlots: r.u64(),
    navFreshSlots: r.u64(),
    paramsStaleSecs: r.i64(),
    stressCapBps: r.u16(),
    markets: Array.from({ length: MAX_MARKETS }, () => r.pubkey()),
    marketCount: r.u8(),
    totalLiveSeries: r.u16(),
    bump: r.u8(),
    hedgeBooks: Array.from({ length: MAX_MARKETS }, () => r.pubkey()),
    hedgeSubs: Array.from({ length: MAX_MARKETS }, () => r.u8()),
  };
}
/** The registered markets, in Config order (the order refresh_nav expects). */
export const registeredMarkets = (c: Config): Address[] => c.markets.slice(0, c.marketCount);

export interface Vault {
  usdc: Address;
  shareMint: Address;
  navUsdc: bigint;
  navSlot: bigint;
  navMinCacheSlot: bigint;
  pendingPayouts: bigint;
  stressLossUsdc: bigint;
  hedgerBump: number;
  bump: number;
  /**
   * Collateral asked back from Phoenix that did not arrive in the same transaction. Keeper bookkeeping only:
   * a queued withdrawal stays in Phoenix equity (and NAV) until Phoenix pays it out.
   */
  pendingPhoenixWithdrawUsdc: bigint;
}
export const VAULT_SIZE = 8 + 32 * 2 + 8 * 5 + 2 + 8;

export function decodeVault(data: Uint8Array): Vault {
  check("Vault", data, VAULT_SIZE);
  const r = new Reader(data);
  return {
    usdc: r.pubkey(),
    shareMint: r.pubkey(),
    navUsdc: r.u64(),
    navSlot: r.u64(),
    navMinCacheSlot: r.u64(),
    pendingPayouts: r.u64(),
    stressLossUsdc: r.u64(),
    hedgerBump: r.u8(),
    bump: r.u8(),
    pendingPhoenixWithdrawUsdc: r.u64(),
  };
}

export interface Market {
  /** 16 raw bytes, zero padded. Use `marketSymbol` for the string. */
  symbol: Uint8Array;
  phoenixMarket: Address;
  assetIndex: number;
  tickSize: bigint;
  baseLotsDecimals: number;
  isolatedSub: number;
  hedgeBandUsdc: bigint;
  maxHedgeStepLots: bigint;
  slippageBps: number;
  hedgeBaseLots: bigint;
  hedgeSlot: bigint;
  maxLev: number;
  spacingBps: number;
  gapBps: number;
  maxOpenNotionalUsdc: bigint;
  openNotionalUsdc: bigint;
  vol: VolParams;
  sigmaMinPpm: bigint;
  sigmaMaxPpm: bigint;
  spreadBps: number;
  minFeeBps: number;
  fundingPpmPerHour: bigint;
  paramsTs: bigint;
  /** All 4 slots as stored; empty slots are the system program address. */
  liveSeries: Address[];
  bump: number;
  /** Slot of the last order `hedge` placed: one hedge order per market per slot. */
  lastOrderSlot: bigint;
}
export const MARKET_SIZE =
  8 + 16 + 32 + 4 + 8 + 1 + 1 + 8 + 8 + 2 + 8 + 8 + 1 + 2 + 2 + 8 + 8 + 24 + 8 + 8 + 2 + 2 + 8 + 8 + 32 * MAX_LIVE_SERIES + 1 + 8;

export function decodeMarket(data: Uint8Array): Market {
  check("Market", data, MARKET_SIZE);
  const r = new Reader(data);
  return {
    symbol: r.bytes(16),
    phoenixMarket: r.pubkey(),
    assetIndex: r.u32(),
    tickSize: r.u64(),
    baseLotsDecimals: r.u8(),
    isolatedSub: r.u8(),
    hedgeBandUsdc: r.u64(),
    maxHedgeStepLots: r.u64(),
    slippageBps: r.u16(),
    hedgeBaseLots: r.i64(),
    hedgeSlot: r.u64(),
    maxLev: r.u8(),
    spacingBps: r.u16(),
    gapBps: r.u16(),
    maxOpenNotionalUsdc: r.u64(),
    openNotionalUsdc: r.u64(),
    vol: { sigmaAtmPpm: r.u64(), skewPutPpm: r.u64(), skewCallPpm: r.u64() },
    sigmaMinPpm: r.u64(),
    sigmaMaxPpm: r.u64(),
    spreadBps: r.u16(),
    minFeeBps: r.u16(),
    fundingPpmPerHour: r.u64(),
    paramsTs: r.i64(),
    liveSeries: Array.from({ length: MAX_LIVE_SERIES }, () => r.pubkey()),
    bump: r.u8(),
    lastOrderSlot: r.u64(),
  };
}
export const liveSeriesOf = (m: Market): Address[] => nonEmpty(m.liveSeries);
export function marketSymbol(m: Market): string {
  const end = m.symbol.indexOf(0);
  return new TextDecoder().decode(end < 0 ? m.symbol : m.symbol.subarray(0, end));
}
export { symbolBytes };

export interface StrikeSlot {
  idx: number;
  used: boolean;
  longQty: bigint;
  shortQty: bigint;
}

export interface Series {
  market: Address;
  expiryTs: bigint;
  /** 0 daily, 1 weekly, 2 event */
  kind: number;
  label: Uint8Array;
  eventTs: bigint;
  eventVarPpm: bigint;
  refPrice: bigint;
  saleCutoffSecs: bigint;
  /** 0 open, 1 settling, 2 settled */
  status: number;
  slots: StrikeSlot[];
  netDeltaFp: bigint;
  liabilityUsdc: bigint;
  stressUpUsdc: bigint;
  stressDownUsdc: bigint;
  cacheSlot: bigint;
  samplesSum: bigint;
  sampleCount: number;
  lastSampleTs: bigint;
  settlePrice: bigint;
  spacingBps: number;
  bump: number;
  /** Settlement bucket of the last sample: `(ts - expiry) / 20`. */
  lastSampleBucket: bigint;
  /** Phoenix mark slot of the last sample; each sample needs a newer print. */
  lastSampleMarkSlot: bigint;
}
export const SERIES_SIZE = 8 + 518;

export function decodeSeries(data: Uint8Array): Series {
  check("Series", data, SERIES_SIZE);
  const r = new Reader(data);
  return {
    market: r.pubkey(),
    expiryTs: r.i64(),
    kind: r.u8(),
    label: r.bytes(24),
    eventTs: r.i64(),
    eventVarPpm: r.u64(),
    refPrice: r.u128(),
    saleCutoffSecs: r.i64(),
    status: r.u8(),
    slots: Array.from({ length: MAX_STRIKE_SLOTS }, () => ({
      idx: r.i16(),
      used: r.bool(),
      longQty: r.u64(),
      shortQty: r.u64(),
    })),
    netDeltaFp: r.i128(),
    liabilityUsdc: r.u64(),
    stressUpUsdc: r.u64(),
    stressDownUsdc: r.u64(),
    cacheSlot: r.u64(),
    samplesSum: r.u128(),
    sampleCount: r.u8(),
    lastSampleTs: r.i64(),
    settlePrice: r.u128(),
    spacingBps: r.u16(),
    bump: r.u8(),
    lastSampleBucket: r.u64(),
    lastSampleMarkSlot: r.u64(),
  };
}
/**
 * No open quantity: every strike slot has `longQty == 0` and `shortQty == 0` (the program's `Series::is_empty`).
 * Such a series owes nothing at any mark: `refresh_nav` and `hedge` count it as 0 without a fresh cache, and it
 * finalizes from its expiry on without samples.
 */
export const seriesIsEmpty = (s: Pick<Series, "slots">): boolean => s.slots.every((x) => x.longQty === 0n && x.shortQty === 0n);

export function seriesLabel(s: Series): string {
  const end = s.label.indexOf(0);
  return new TextDecoder().decode(end < 0 ? s.label : s.label.subarray(0, end));
}

// ------------------------------------------------------- mark mirror (devnet build)

/** One mirrored Phoenix PerpAssetMap entry (programs/unwicked/src/state/mirror.rs). */
export interface MirrorEntry {
  /** Slot of the market in Phoenix mainnet's PerpAssetMap: `Market.assetIndex`. */
  assetIndex: number;
  /** 16 raw bytes, zero padded. */
  symbol: Uint8Array;
  marketAccount: Address;
  /** Quote lots per base lot per tick. */
  tickSize: bigint;
  assetId: number;
  baseLotDecimals: number;
  markTicks: bigint;
  /** Mainnet slot of the Phoenix mark. */
  sourceSlot: bigint;
  /** Devnet slot of the post: the mark slot every freshness rule uses. */
  postedSlot: bigint;
}

export interface MarkMirror {
  relayer: Address;
  bump: number;
  /** Entries in use only (`entries[..count]`). */
  entries: MirrorEntry[];
}
export const MIRROR_ENTRY_LEN = 89;
export const MARK_MIRROR_SIZE = 8 + 32 + 1 + 1 + MIRROR_ENTRY_LEN * MAX_MARKETS;

export function decodeMarkMirror(data: Uint8Array): MarkMirror {
  check("MarkMirror", data, MARK_MIRROR_SIZE);
  const r = new Reader(data);
  const relayer = r.pubkey();
  const bump = r.u8();
  const count = r.u8();
  if (count > MAX_MARKETS) throw new Error(`MarkMirror count ${count} exceeds ${MAX_MARKETS}`);
  const entries: MirrorEntry[] = Array.from({ length: count }, () => ({
    assetIndex: r.u32(),
    symbol: r.bytes(16),
    marketAccount: r.pubkey(),
    tickSize: r.u64(),
    assetId: r.u32(),
    baseLotDecimals: r.i8(),
    markTicks: r.u64(),
    sourceSlot: r.u64(),
    postedSlot: r.u64(),
  }));
  return { relayer, bump, entries };
}
export const mirrorEntryOf = (m: MarkMirror, assetIndex: number): MirrorEntry | undefined =>
  m.entries.find((e) => e.assetIndex === assetIndex);
export function mirrorSymbol(e: Pick<MirrorEntry, "symbol">): string {
  const end = e.symbol.indexOf(0);
  return new TextDecoder().decode(end < 0 ? e.symbol : e.symbol.subarray(0, end));
}
/** Mark in FP (USD per unit, 1e12), exactly as the program converts it (`qlpbl_to_fp(mark_ticks * tick_size, decimals)`). */
export function mirrorMarkFp(e: Pick<MirrorEntry, "markTicks" | "tickSize" | "baseLotDecimals">): bigint {
  const p = e.markTicks * e.tickSize * 1_000_000n;
  const scale = 10n ** BigInt(Math.abs(e.baseLotDecimals));
  return e.baseLotDecimals >= 0 ? p * scale : p / scale;
}

/** Fetch + decode helpers (any Kit RPC with getAccountInfo). */
async function fetchDecoded<T>(
  rpc: Rpc<GetAccountInfoApi>,
  addr: Address,
  name: string,
  decode: (d: Uint8Array) => T,
): Promise<T> {
  const acc = await fetchEncodedAccount(rpc, addr);
  if (!acc.exists) throw new Error(`${name} account ${addr} does not exist`);
  return decode(acc.data);
}
export const fetchConfig = (rpc: Rpc<GetAccountInfoApi>, a: Address) => fetchDecoded(rpc, a, "Config", decodeConfig);
export const fetchVault = (rpc: Rpc<GetAccountInfoApi>, a: Address) => fetchDecoded(rpc, a, "Vault", decodeVault);
export const fetchMarket = (rpc: Rpc<GetAccountInfoApi>, a: Address) => fetchDecoded(rpc, a, "Market", decodeMarket);
export const fetchMarkMirror = (rpc: Rpc<GetAccountInfoApi>, a: Address) => fetchDecoded(rpc, a, "MarkMirror", decodeMarkMirror);
export const fetchSeries = (rpc: Rpc<GetAccountInfoApi>, a: Address) => fetchDecoded(rpc, a, "Series", decodeSeries);
export type { GetMultipleAccountsApi };
