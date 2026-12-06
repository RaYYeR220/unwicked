/**
 * Preview world: a deterministic, time-relative copy of the protocol's state for fixture mode.
 * Real PDAs for the real program id, Phoenix marks from a recorded 48 h snapshot that keep
 * moving, the keeper's series calendar, and positions for a preview wallet. Everything is a
 * function of the clock, so the server (keeper routes) and the browser (account reads) agree.
 */
import { type Address, getAddressDecoder, getBase58Decoder } from "@solana/kit";
import {
  type Config,
  type MarkMirror,
  type Market,
  type PhoenixContext,
  type Protocol,
  type Series,
  type Vault,
  MAX_LIVE_SERIES,
  MAX_STRIKE_SLOTS,
  PHOENIX_PROD,
  Side,
  devnetPhoenixContext,
  marketPda,
  positionMintPda,
  quoteBuy,
  seriesPda,
  shareMintPda,
  symbolBytes,
  vaultUsdcPda,
} from "@unwicked/sdk";
import { PRICE_DP } from "../format";
import { IS_DEVNET } from "../site";
import { CLOSES } from "./closes";

const DAY = 86_400;
const HOUR = 3_600;
const ZERO = "11111111111111111111111111111111" as Address;
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" as Address;

// ------------------------------------------------------------ randomness

function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function rng(seed: string): () => number {
  let a = hash32(seed);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const bytes = (seed: string, n: number) => {
  const r = rng(seed);
  return Uint8Array.from({ length: n }, () => Math.floor(r() * 256));
};
export const fakeAddress = (seed: string): Address => getAddressDecoder().decode(bytes(`addr:${seed}`, 32));
export const fakeSignature = (seed: string): string => getBase58Decoder().decode(bytes(`sig:${seed}`, 64));

/** The wallet the preview signs with. */
export const PREVIEW_OWNER: Address = fakeAddress("preview-owner");
/** Devnet preview: the test USDC mint and the keeper key that relays marks (it is also the config keeper). */
export const TEST_USDC_MINT: Address = fakeAddress("test-usdc-mint");
export const MARK_MIRROR_ACCOUNT: Address = fakeAddress("mark-mirror");

// ------------------------------------------------------------ markets

export type AssetClass = "crypto" | "equities" | "commodities" | "fx";

export interface MarketDef {
  symbol: string;
  name: string;
  cls: AssetClass;
  maxLev: number;
  spacingBps: number;
  gapBps: number;
  /** annualised ATM vol */
  sigma: number;
  isolatedSub: number;
  baseLotsDecimals: number;
  fundingPpmPerHour: number;
  maxOpenUsd: number;
}

export const MARKET_DEFS: readonly MarketDef[] = [
  { symbol: "BTC", name: "Bitcoin", cls: "crypto", maxLev: 20, spacingBps: 50, gapBps: 1500, sigma: 0.58, isolatedSub: 0, baseLotsDecimals: 4, fundingPpmPerHour: 9, maxOpenUsd: 400_000 },
  { symbol: "ETH", name: "Ether", cls: "crypto", maxLev: 20, spacingBps: 50, gapBps: 1500, sigma: 0.74, isolatedSub: 0, baseLotsDecimals: 3, fundingPpmPerHour: 11, maxOpenUsd: 250_000 },
  { symbol: "SOL", name: "Solana", cls: "crypto", maxLev: 20, spacingBps: 50, gapBps: 1500, sigma: 0.92, isolatedSub: 0, baseLotsDecimals: 2, fundingPpmPerHour: 14, maxOpenUsd: 200_000 },
  { symbol: "NVDA", name: "Nvidia", cls: "equities", maxLev: 10, spacingBps: 50, gapBps: 1200, sigma: 0.48, isolatedSub: 0, baseLotsDecimals: 2, fundingPpmPerHour: 6, maxOpenUsd: 100_000 },
  { symbol: "TSLA", name: "Tesla", cls: "equities", maxLev: 10, spacingBps: 50, gapBps: 1200, sigma: 0.62, isolatedSub: 0, baseLotsDecimals: 2, fundingPpmPerHour: 7, maxOpenUsd: 100_000 },
  { symbol: "SPY", name: "S&P 500 ETF", cls: "equities", maxLev: 10, spacingBps: 25, gapBps: 800, sigma: 0.15, isolatedSub: 0, baseLotsDecimals: 2, fundingPpmPerHour: 4, maxOpenUsd: 150_000 },
  { symbol: "QQQ", name: "Nasdaq 100 ETF", cls: "equities", maxLev: 10, spacingBps: 25, gapBps: 800, sigma: 0.19, isolatedSub: 0, baseLotsDecimals: 2, fundingPpmPerHour: 4, maxOpenUsd: 150_000 },
  { symbol: "GOLD", name: "Gold", cls: "commodities", maxLev: 10, spacingBps: 25, gapBps: 800, sigma: 0.17, isolatedSub: 1, baseLotsDecimals: 3, fundingPpmPerHour: 3, maxOpenUsd: 100_000 },
  { symbol: "WTIOIL", name: "WTI crude oil", cls: "commodities", maxLev: 10, spacingBps: 50, gapBps: 1200, sigma: 0.36, isolatedSub: 2, baseLotsDecimals: 2, fundingPpmPerHour: 5, maxOpenUsd: 80_000 },
  { symbol: "EURUSD", name: "Euro / US dollar", cls: "fx", maxLev: 20, spacingBps: 10, gapBps: 400, sigma: 0.07, isolatedSub: 0, baseLotsDecimals: 0, fundingPpmPerHour: 2, maxOpenUsd: 150_000 },
];

const SKEW: Record<AssetClass, [number, number]> = {
  crypto: [250_000, 150_000],
  equities: [200_000, 120_000],
  commodities: [150_000, 100_000],
  fx: [80_000, 80_000],
};

/** FOMC Wed 9 Dec 2026, statement 19:00 UTC, series expiry 20:00 UTC (keeper events.json). */
const FOMC = { ts: Date.UTC(2026, 11, 9, 19) / 1000, expiryOffset: 3_600 };
const FOMC_VAR_PPM: Record<string, number> = {
  QQQ: 29, GOLD: 40, WTIOIL: 40, EURUSD: 5, BTC: 87, ETH: 150, SOL: 442, NVDA: 7, TSLA: 60, SPY: 20,
};

const def = (symbol: string) => MARKET_DEFS.find((m) => m.symbol === symbol)!;

// ------------------------------------------------------------ prices

const roundTo = (v: number, dp: number) => Math.round(v * 10 ** dp) / 10 ** dp;

/** Phoenix-like mark at unix second `t`: the last recorded close plus a slow, deterministic drift. */
export function markAt(symbol: string, t: number): number {
  const closes = CLOSES[symbol]!;
  const base = closes[closes.length - 1]!;
  const d = def(symbol);
  const ph = (hash32(symbol) % 1000) / 159;
  const a = d.sigma * 0.0016;
  const f =
    0.55 * Math.sin((2 * Math.PI * t) / 97 + ph) +
    0.3 * Math.sin((2 * Math.PI * t) / 331 + 2 * ph) +
    0.15 * Math.sin((2 * Math.PI * t) / 41 + 3 * ph);
  return roundTo(base * (1 + a * f), PRICE_DP[symbol] ?? 2);
}

/** Close of the hour containing `ts`, from the snapshot (the current hour is the live mark). */
export function priceAt(symbol: string, ts: number, now: number): number {
  const closes = CLOSES[symbol]!;
  const hoursBack = Math.floor(now / HOUR) - Math.floor(ts / HOUR);
  if (hoursBack <= 0) return markAt(symbol, ts);
  const i = closes.length - 1 - hoursBack;
  return closes[Math.max(0, i)]!;
}

export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  markOpen: number;
  markHigh: number;
  markLow: number;
  markClose: number;
}

/** 48 hourly candles ending with the current (open) hour. */
export function candlesAt(symbol: string, now: number): Candle[] {
  const closes = CLOSES[symbol]!;
  const hour = Math.floor(now / HOUR) * HOUR;
  const out: Candle[] = [];
  for (let i = 0; i < closes.length; i++) {
    const t = hour - (closes.length - 1 - i) * HOUR;
    const close = i === closes.length - 1 ? markAt(symbol, now) : closes[i]!;
    const open = i === 0 ? close : closes[i - 1]!;
    const hi = Math.max(open, close) * 1.0012;
    const lo = Math.min(open, close) * 0.9988;
    out.push({ time: t * 1000, open, high: hi, low: lo, close, markOpen: open, markHigh: hi, markLow: lo, markClose: close });
  }
  return out;
}

export const fp = (price: number): bigint => BigInt(Math.round(price * 1e9)) * 1_000n;

// ------------------------------------------------------------ calendar (as the keeper's scheduler)

const dayStart = (s: number) => s - (s % DAY);
const utcDow = (s: number) => new Date(s * 1000).getUTCDay();
const nextHourOfDay = (from: number, hour: number) => {
  let t = dayStart(from) + hour * HOUR;
  if (t <= from) t += DAY;
  return t;
};
const LEAD = 3_600 + 120;
export const nextDailyExpiry = (now: number) => nextHourOfDay(now + LEAD - 1, 21);
export function nextWeeklyExpiry(now: number): number {
  let t = nextHourOfDay(now + 2 * DAY - 1, 21);
  while (utcDow(t) !== 5) t += DAY;
  return t;
}
export function weekendExpiry(now: number): number | undefined {
  let t = nextHourOfDay(now, 15);
  while (utcDow(t) !== 1) t += DAY;
  if (now < t - 66 * HOUR || t - now < LEAD) return undefined;
  return t;
}
/** The last daily 21:00 at least 10 minutes in the past (already settled). */
export function lastSettledDaily(now: number): number {
  let t = dayStart(now) + 21 * HOUR;
  if (t > now - 600) t -= DAY;
  return t;
}

const ymd = (s: number) => new Date(s * 1000).toISOString().slice(0, 10).replace(/-/g, "");
const hh = (s: number) => new Date(s * 1000).toISOString().slice(11, 13);

type Tag = "daily" | "weekly" | "event" | "weekend" | "settled";

interface PlannedSeries {
  tag: Tag;
  kind: number;
  expiryTs: number;
  eventTs: number;
  eventVarPpm: number;
  saleCutoffSecs: number;
  label: string;
  createdAt: number;
}

function plan(symbol: string, now: number): PlannedSeries[] {
  const d = def(symbol);
  const out: PlannedSeries[] = [];
  let daily = nextDailyExpiry(now);
  if (d.cls !== "crypto") while (utcDow(daily) === 6 || utcDow(daily) === 0) daily += DAY;
  out.push({ tag: "daily", kind: 0, expiryTs: daily, eventTs: 0, eventVarPpm: 0, saleCutoffSecs: 600, label: `D-${ymd(daily)}`, createdAt: Math.min(daily - 25 * HOUR, now - 4 * HOUR) });
  const weekly = nextWeeklyExpiry(now);
  if (weekly !== daily) {
    out.push({ tag: "weekly", kind: 1, expiryTs: weekly, eventTs: 0, eventVarPpm: 0, saleCutoffSecs: 1_800, label: `W-${ymd(weekly)}`, createdAt: now - 44 * HOUR });
  }
  const fomcExpiry = FOMC.ts + FOMC.expiryOffset;
  if (FOMC.ts > now && fomcExpiry >= now + LEAD && fomcExpiry <= now + 14 * DAY - 60) {
    out.push({ tag: "event", kind: 2, expiryTs: fomcExpiry, eventTs: FOMC.ts, eventVarPpm: FOMC_VAR_PPM[symbol] ?? 0, saleCutoffSecs: 1_800, label: `E-FOMC-${ymd(fomcExpiry)}T${hh(fomcExpiry)}`, createdAt: now - 40 * HOUR });
  }
  const we = weekendExpiry(now);
  if (we !== undefined && !out.some((s) => s.expiryTs === we)) {
    out.push({ tag: "weekend", kind: 1, expiryTs: we, eventTs: 0, eventVarPpm: 0, saleCutoffSecs: 1_800, label: `WKND-${ymd(we)}`, createdAt: we - 66 * HOUR });
  }
  return out.slice(0, MAX_LIVE_SERIES);
}

const TAG_PRIORITY: Record<Tag, number> = { daily: 0, weekly: 1, event: 2, weekend: 3, settled: 4 };
/** The keeper's global cap on live series. */
const MAX_LIVE_TOTAL = 24;

/** Every market's plan, cut to the global cap by priority (daily, weekly, event, weekend), as the scheduler does. */
function plans(now: number): Map<string, PlannedSeries[]> {
  const all = MARKET_DEFS.flatMap((d, mi) => plan(d.symbol, now).map((p) => ({ symbol: d.symbol, mi, p })));
  const keep = new Set(
    all
      .slice()
      .sort((a, b) => TAG_PRIORITY[a.p.tag] - TAG_PRIORITY[b.p.tag] || a.mi - b.mi)
      .slice(0, MAX_LIVE_TOTAL),
  );
  const out = new Map<string, PlannedSeries[]>();
  for (const x of all) if (keep.has(x)) out.set(x.symbol, [...(out.get(x.symbol) ?? []), x.p]);
  return out;
}

// ------------------------------------------------------------ world

export interface WorldSeries {
  address: Address;
  marketAddress: Address;
  symbol: string;
  tag: Tag;
  series: Series;
}

export interface WorldMarket {
  address: Address;
  def: MarketDef;
  market: Market;
}

export interface Fill {
  signature: string;
  openedAt: number;
  costUsdc: bigint;
  qty: bigint;
  entryMark: bigint;
}

export interface WorldPosition {
  series: Address;
  strikeIdx: number;
  side: Side;
  qty: bigint;
  mint: Address;
  fill: Fill;
}

export interface World {
  key: string;
  config: Config;
  vault: Vault;
  phoenix: PhoenixContext;
  markets: WorldMarket[];
  series: WorldSeries[];
  /** Settled series that left the live set (positions still redeem against them). */
  retired: WorldSeries[];
  positions: WorldPosition[];
  shareSupply: bigint;
  previewShares: bigint;
  previewUsdc: bigint;
}

const emptySlots = () => Array.from({ length: MAX_STRIKE_SLOTS }, () => ({ idx: 0, used: false, longQty: 0n, shortQty: 0n }));

function addToSlot(s: Series, idx: number, side: Side, qty: bigint) {
  let slot = s.slots.find((x) => x.used && x.idx === idx);
  if (!slot) {
    slot = s.slots.find((x) => !x.used);
    if (!slot) return;
    slot.idx = idx;
    slot.used = true;
  }
  if (side === Side.Long) slot.longQty += qty;
  else slot.shortQty += qty;
}

const CONFIG_BASE: Omit<Config, "markets" | "marketCount" | "totalLiveSeries" | "hedgeBooks" | "hedgeSubs"> = {
  admin: fakeAddress("admin"),
  riskAuthority: fakeAddress("risk-authority"),
  keeper: fakeAddress("keeper"),
  usdcMint: IS_DEVNET ? TEST_USDC_MINT : USDC_MINT,
  paused: false,
  markFreshSlots: 40n,
  cacheFreshSlots: 150n,
  navFreshSlots: 150n,
  paramsStaleSecs: 10_800n,
  stressCapBps: 3_000,
  bump: 254,
};

function makeMarket(d: MarketDef, now: number, live: Address[]): Market {
  const [put, call] = SKEW[d.cls];
  const ppm = (x: number) => BigInt(Math.round(x * 1e6));
  return {
    symbol: symbolBytes(d.symbol),
    phoenixMarket: fakeAddress(`phoenix-market:${d.symbol}`),
    assetIndex: MARKET_DEFS.indexOf(d),
    tickSize: 1n,
    baseLotsDecimals: d.baseLotsDecimals,
    isolatedSub: d.isolatedSub,
    hedgeBandUsdc: 250_000_000n,
    maxHedgeStepLots: 10_000n,
    slippageBps: 30,
    hedgeBaseLots: 0n,
    hedgeSlot: 0n,
    maxLev: d.maxLev,
    spacingBps: d.spacingBps,
    gapBps: d.gapBps,
    maxOpenNotionalUsdc: BigInt(d.maxOpenUsd) * 1_000_000n,
    openNotionalUsdc: 0n,
    vol: { sigmaAtmPpm: ppm(d.sigma), skewPutPpm: BigInt(put), skewCallPpm: BigInt(call) },
    sigmaMinPpm: ppm(d.sigma * 0.4),
    sigmaMaxPpm: ppm(d.sigma * 3),
    spreadBps: 2_000,
    minFeeBps: 5,
    fundingPpmPerHour: BigInt(d.fundingPpmPerHour),
    paramsTs: BigInt(now - 300 - (hash32(d.symbol) % 900)),
    liveSeries: [...live, ...Array<Address>(MAX_LIVE_SERIES - live.length).fill(ZERO)],
    bump: 255,
    lastOrderSlot: 0n,
  };
}

function makeSeries(marketAddress: Address, p: PlannedSeries, refPrice: bigint, spacingBps: number): Series {
  const label = new Uint8Array(24);
  label.set(new TextEncoder().encode(p.label).slice(0, 24));
  return {
    market: marketAddress,
    expiryTs: BigInt(p.expiryTs),
    kind: p.kind,
    label,
    eventTs: BigInt(p.eventTs),
    eventVarPpm: BigInt(p.eventVarPpm),
    refPrice,
    saleCutoffSecs: BigInt(p.saleCutoffSecs),
    status: 0,
    slots: emptySlots(),
    netDeltaFp: 0n,
    liabilityUsdc: 0n,
    stressUpUsdc: 0n,
    stressDownUsdc: 0n,
    cacheSlot: 0n,
    samplesSum: 0n,
    sampleCount: 0,
    lastSampleTs: 0n,
    settlePrice: 0n,
    spacingBps,
    bump: 255,
    lastSampleBucket: 0n,
    lastSampleMarkSlot: 0n,
  };
}

/** Phoenix slot at unix second `t` (about 2.5 slots a second). */
export const slotAt = (t: number) => 477_068_600 + Math.floor((t - 1_796_318_000) * 2.5);

const PREVIEW_BOOK: { symbol: string; tag: Tag[]; side: Side; leverage: number; marginUsd: number; hoursAgo: number }[] = [
  { symbol: "BTC", tag: ["daily"], side: Side.Long, leverage: 10, marginUsd: 250, hoursAgo: 3 },
  { symbol: "SOL", tag: ["weekly"], side: Side.Short, leverage: 5, marginUsd: 120, hoursAgo: 20 },
  { symbol: "ETH", tag: ["event", "weekly"], side: Side.Long, leverage: 3, marginUsd: 400, hoursAgo: 26 },
  { symbol: "BTC", tag: ["settled"], side: Side.Long, leverage: 10, marginUsd: 80, hoursAgo: 6 },
];

const cache = new Map<string, Promise<World>>();

/**
 * The world at `now` (unix seconds). Structure is cached per calendar state and clock hour (recorded closes and the preview book
 * are priced by hour, so a cache that outlived the hour would let the keeper routes and the browser disagree about strikes);
 * marks move every call.
 */
export function world(now: number): Promise<World> {
  const ps = plans(now);
  const key = [lastSettledDaily(now), Math.floor(now / HOUR), ...MARKET_DEFS.flatMap((d) => (ps.get(d.symbol) ?? []).map((p) => `${d.symbol}:${p.expiryTs}`))].join("|");
  let w = cache.get(key);
  if (!w) {
    w = build(now, key);
    cache.set(key, w);
    if (cache.size > 8) cache.delete(cache.keys().next().value!);
  }
  return w;
}

async function build(now: number, key: string): Promise<World> {
  const ps = plans(now);
  const markets: WorldMarket[] = [];
  const series: WorldSeries[] = [];
  const retired: WorldSeries[] = [];
  for (const d of MARKET_DEFS) {
    const [mAddr] = await marketPda(d.symbol);
    const planned = ps.get(d.symbol) ?? [];
    const live: WorldSeries[] = [];
    for (const p of planned) {
      const [sAddr] = await seriesPda(mAddr, p.expiryTs);
      const ref = fp(priceAt(d.symbol, p.createdAt, now));
      live.push({ address: sAddr, marketAddress: mAddr, symbol: d.symbol, tag: p.tag, series: makeSeries(mAddr, p, ref, d.spacingBps) });
    }
    markets.push({ address: mAddr, def: d, market: makeMarket(d, now, live.map((s) => s.address)) });
    series.push(...live);
    if (d.cls === "crypto") {
      const exp = lastSettledDaily(now);
      const p: PlannedSeries = { tag: "settled", kind: 0, expiryTs: exp, eventTs: 0, eventVarPpm: 0, saleCutoffSecs: 600, label: `D-${ymd(exp)}`, createdAt: exp - 25 * HOUR };
      const [sAddr] = await seriesPda(mAddr, exp);
      const s = makeSeries(mAddr, p, fp(priceAt(d.symbol, p.createdAt, now)), d.spacingBps);
      s.status = 2;
      s.sampleCount = 3;
      s.settlePrice = fp(priceAt(d.symbol, exp, now));
      retired.push({ address: sAddr, marketAddress: mAddr, symbol: d.symbol, tag: "settled", series: s });
    }
    if (d.symbol === "SPY") {
      // yesterday's SPY daily found no buyer: it closed at its expiry with no samples and no price
      const exp = lastSettledDaily(now);
      const p: PlannedSeries = { tag: "settled", kind: 0, expiryTs: exp, eventTs: 0, eventVarPpm: 0, saleCutoffSecs: 600, label: `D-${ymd(exp)}`, createdAt: exp - 25 * HOUR };
      const [sAddr] = await seriesPda(mAddr, exp);
      const s = makeSeries(mAddr, p, fp(priceAt(d.symbol, p.createdAt, now)), d.spacingBps);
      s.status = 2;
      retired.push({ address: sAddr, marketAddress: mAddr, symbol: d.symbol, tag: "settled", series: s });
    }
  }

  const config: Config = {
    ...CONFIG_BASE,
    markets: [...markets.map((m) => m.address), ...Array<Address>(12 - markets.length).fill(ZERO)],
    marketCount: markets.length,
    totalLiveSeries: series.length,
    hedgeBooks: [...markets.map((m) => m.market.phoenixMarket), ...Array<Address>(12 - markets.length).fill(ZERO)],
    hedgeSubs: [...markets.map((m) => m.def.isolatedSub), ...Array<number>(12 - markets.length).fill(0)],
  };
  const quoteCfg = { paused: false, paramsStaleSecs: 10_800n };

  // other holders' strikes: a few existing floors and ceilings on every live series
  for (const s of series) {
    const m = markets.find((x) => x.address === s.marketAddress)!;
    const base = fp(CLOSES[s.symbol]!.at(-1)!);
    const cap = s.series.kind === 0 ? m.def.maxLev : Math.min(10, m.def.maxLev);
    const r = rng(`slots:${s.address}`);
    const mk = { ...m.market, paramsTs: BigInt(now) };
    for (const [side, lev] of [[Side.Long, 10], [Side.Long, 5], [Side.Long, 3], [Side.Short, 5], [Side.Short, 10]] as const) {
      if (lev > cap) continue;
      try {
        const q = quoteBuy({ config: quoteCfg, market: mk, series: s.series, mark: base, now: BigInt(now) - 7_200n, side, leverage: lev, marginUsdc: 50_000_000n, strict: false });
        const notionalUsd = 800 + Math.floor(r() * 9_000);
        const qty = BigInt(Math.round((notionalUsd / Number(CLOSES[s.symbol]!.at(-1))) * 1e8));
        addToSlot(s.series, q.strikeIdx, side, qty);
      } catch {
        // series not on sale at that time: leave it empty
      }
    }
  }

  // the preview wallet's book
  const positions: WorldPosition[] = [];
  for (const b of PREVIEW_BOOK) {
    const pool = b.tag[0] === "settled" ? retired : series;
    const target = b.tag.map((t) => pool.find((s) => s.symbol === b.symbol && s.tag === t)).find(Boolean);
    if (!target) continue;
    const m = markets.find((x) => x.address === target.marketAddress)!;
    const openedAt = b.tag[0] === "settled" ? Number(target.series.expiryTs) - b.hoursAgo * HOUR : now - b.hoursAgo * HOUR;
    const entryMark = fp(priceAt(b.symbol, openedAt, now));
    const openSeries = { ...target.series, status: 0 };
    try {
      const q = quoteBuy({
        config: quoteCfg, market: { ...m.market, paramsTs: BigInt(openedAt) }, series: openSeries, mark: entryMark,
        now: BigInt(openedAt), side: b.side, leverage: b.leverage, marginUsdc: BigInt(b.marginUsd) * 1_000_000n,
      });
      addToSlot(target.series, q.strikeIdx, b.side, q.qty);
      const [mint] = await positionMintPda(target.address, q.strikeIdx, b.side);
      positions.push({
        series: target.address, strikeIdx: q.strikeIdx, side: b.side, qty: q.qty, mint,
        fill: { signature: fakeSignature(`fill:${target.address}:${q.strikeIdx}`), openedAt, costUsdc: q.costUsdc, qty: q.qty, entryMark },
      });
    } catch {
      // that series was not on sale at the entry time
    }
  }

  // caches: liability and net delta from the slots, roughly
  for (const s of series) {
    const px = CLOSES[s.symbol]!.at(-1)!;
    let longQ = 0n;
    let shortQ = 0n;
    for (const sl of s.series.slots) {
      if (!sl.used) continue;
      longQ += sl.longQty;
      shortQ += sl.shortQty;
    }
    const notional = (q: bigint) => BigInt(Math.round((Number(q) / 1e8) * px * 1e6));
    s.series.liabilityUsdc = (notional(longQ) + notional(shortQ)) / 9n;
    // users' signed delta in FP underlying units: qty (1e-8) x delta (~0.6, FP) / 1e8
    s.series.netDeltaFp = longQ * 6_200n - shortQ * 5_800n;
    s.series.stressUpUsdc = notional(shortQ) / 5n;
    s.series.stressDownUsdc = notional(longQ) / 5n;
    s.series.cacheSlot = BigInt(slotAt(now) - 20);
  }
  for (const m of markets) {
    const open = series
      .filter((s) => s.marketAddress === m.address)
      .reduce((a, s) => a + s.series.slots.reduce((b, sl) => b + (sl.used ? sl.longQty + sl.shortQty : 0n), 0n), 0n);
    m.market.openNotionalUsdc = BigInt(Math.round((Number(open) / 1e8) * CLOSES[m.def.symbol]!.at(-1)! * 1e6));
  }

  const [shareMint] = await shareMintPda();
  const [vaultUsdc] = await vaultUsdcPda();
  const navUsdc = 48_210_552_310n;
  const shareSupply = 47_062_118_004n;
  const vault: Vault = {
    usdc: vaultUsdc,
    shareMint,
    navUsdc,
    navSlot: BigInt(slotAt(now) - 40),
    navMinCacheSlot: BigInt(slotAt(now) - 60),
    pendingPayouts: 412_880_000n,
    stressLossUsdc: 6_912_330_000n,
    hedgerBump: 253,
    bump: 252,
    pendingPhoenixWithdrawUsdc: 0n,
  };
  const phoenix: PhoenixContext = IS_DEVNET
    ? devnetPhoenixContext(config.usdcMint)
    : {
    program: PHOENIX_PROD.program,
    hawkeyeProgram: PHOENIX_PROD.hawkeyeProgram,
    logAuthority: PHOENIX_PROD.logAuthority,
    globalConfig: PHOENIX_PROD.globalConfig,
    perpAssetMap: fakeAddress("perp-asset-map"),
    collateralMint: fakeAddress("phoenix-collateral"),
    globalVault: fakeAddress("phoenix-global-vault"),
    withdrawQueue: fakeAddress("phoenix-withdraw-queue"),
    traderTail: [fakeAddress("gti-0"), fakeAddress("atb-0")],
      };
  return { key, config, vault, phoenix, markets, series, retired, positions, shareSupply, previewShares: 1_250_000_000n, previewUsdc: 2_431_180_000n };
}

/** Markets with risk params stamped fresh at `now` (the oracle pushes every 15 minutes). */
export function marketsAt(w: World, now: number): WorldMarket[] {
  return w.markets.map((m) => ({ ...m, market: { ...m.market, paramsTs: BigInt(now - 300 - (hash32(m.def.symbol) % 900)) } }));
}

export const protocolOf = (w: World, now: number): Protocol => ({
  config: w.config,
  vault: w.vault,
  markets: marketsAt(w, now).map((m) => ({ address: m.address, market: m.market })),
  phoenix: w.phoenix,
  ...(IS_DEVNET ? { network: "devnet" as const } : {}),
});

/** Devnet slot at unix second `t` (the preview's own clock; Phoenix's mainnet slot is `slotAt`). */
export const devnetSlotAt = (t: number) => 441_000_000 + Math.floor((t - 1_796_318_000) * 2.5);
/** The relayer posts every 8 s; the preview's last post is the latest multiple of 8 s. */
const POST_EVERY = 8;

/** The MarkMirror the preview's relayer keeps (`stalled`: the relay stopped two minutes ago): every market's current mark, posted at most 8 s ago, source 2 mainnet slots behind. */
export function mirrorAt(w: World, now: number, stalled = false): MarkMirror {
  // a stalled relay last posted two minutes ago: older than any mark window
  const posted = Math.floor((stalled ? now - 120 : now) / POST_EVERY) * POST_EVERY;
  return {
    relayer: w.config.keeper,
    bump: 255,
    entries: marketsAt(w, now).map(({ def, market }) => ({
      assetIndex: market.assetIndex,
      symbol: market.symbol,
      marketAccount: market.phoenixMarket,
      tickSize: market.tickSize,
      assetId: MARKET_DEFS.indexOf(def) + 1,
      baseLotDecimals: market.baseLotsDecimals,
      // price = markTicks * tickSize * 10^decimals / 1e6 (what the program's qlpbl_to_fp does)
      markTicks: BigInt(Math.round((markAt(def.symbol, now) * 1e6) / 10 ** market.baseLotsDecimals / Number(market.tickSize))),
      sourceSlot: BigInt(slotAt(posted) - 2 - (hash32(def.symbol) % 3)),
      postedSlot: BigInt(devnetSlotAt(posted)),
    })),
  };
}

export const findSeries = (w: World, addr: string) =>
  w.series.find((s) => s.address === addr) ?? w.retired.find((s) => s.address === addr);
