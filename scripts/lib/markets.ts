/**
 * The ten launch markets and everything derived from them. Pure: no network,
 * no chain. `init-mainnet.ts` fills in the Phoenix identity (pubkey, asset id,
 * tick size, lot decimals) at run time; `verify-onchain.ts` checks the chain
 * against this same table.
 */
import { ASSET_CLASS, SKEW_PPM } from "../../services/keeper/src/oracle.ts";

export type AssetClass = "crypto" | "equities" | "commodities" | "fx";

export interface LaunchMarket {
  symbol: string;
  /** Leverage cap Unwicked offers on daily series (weekly/event series cap at 10x in the program). */
  maxLev: number;
  /** Strike grid spacing, bps of spot. */
  spacingBps: number;
  /** Stress gap, bps of spot (the jump the vault stress-tests against). */
  gapBps: number;
  /** Phoenix subaccount the hedge lives on: 0 = cross, >0 = isolated (required when Phoenix says isolatedOnly). */
  isolatedSub: number;
  /** Cap on open option notional (USD) for this market while the vault is small. */
  maxOpenNotionalUsd: number;
  /** Hedge only when the delta gap is worth at least this (USD). */
  hedgeBandUsd: number;
  /** One hedge order moves at most this much notional (USD); converted to Phoenix lots at the live mark. */
  maxStepNotionalUsd: number;
  /** Launch sigma bounds and the starting sigma (annualised, ppm). The keeper clamps every push to these. */
  sigmaMinPpm: bigint;
  sigmaMaxPpm: bigint;
  sigmaInitPpm: bigint;
}

/** Protocol defaults copied into Config / Market at init (programs/unwicked/src/constants.rs). */
export const DEFAULTS = {
  spreadBps: 2_000,
  minFeeBps: 5,
  slippageBps: 30,
  stressCapBps: 3_000,
  markFreshSlots: 50n,
  cacheFreshSlots: 150n,
  navFreshSlots: 150n,
  paramsStaleSecs: 10_800n,
  fundingPpmPerHour: 0n,
} as const;

/** Per-market launch caps for a small vault (documented in DEPLOY.md). */
export const LAUNCH_CAPS = { maxOpenNotionalUsd: 5_000, hedgeBandUsd: 25, maxStepNotionalUsd: 1_000 } as const;

const ppm = (x: number): bigint => BigInt(Math.round(x * 1_000_000));

const row = (
  symbol: string,
  maxLev: number,
  spacingBps: number,
  gapBps: number,
  isolatedSub: number,
  sigma: [min: number, init: number, max: number],
): LaunchMarket => ({
  symbol,
  maxLev,
  spacingBps,
  gapBps,
  isolatedSub,
  ...LAUNCH_CAPS,
  sigmaMinPpm: ppm(sigma[0]),
  sigmaInitPpm: ppm(sigma[1]),
  sigmaMaxPpm: ppm(sigma[2]),
});

export const LAUNCH_MARKETS: readonly LaunchMarket[] = [
  row("BTC", 20, 50, 1500, 0, [0.3, 0.55, 1.5]),
  row("ETH", 20, 50, 1500, 0, [0.35, 0.7, 1.8]),
  row("SOL", 20, 50, 1500, 0, [0.45, 0.85, 2.0]),
  row("NVDA", 10, 50, 1200, 0, [0.25, 0.5, 1.5]),
  row("TSLA", 10, 50, 1200, 0, [0.3, 0.65, 1.8]),
  row("SPY", 10, 25, 800, 0, [0.08, 0.18, 0.6]),
  row("QQQ", 10, 25, 800, 0, [0.1, 0.22, 0.7]),
  row("GOLD", 10, 25, 800, 1, [0.1, 0.25, 0.8]),
  row("WTIOIL", 10, 50, 1200, 2, [0.15, 0.35, 0.9]),
  row("EURUSD", 20, 10, 400, 0, [0.03, 0.07, 0.25]),
];

export const launchSymbols = LAUNCH_MARKETS.map((m) => m.symbol);

// program limits (programs/unwicked/src/constants.rs)
const MAX_LEVERAGE = 50;
const BPS = 10_000;
const MAX_SLIPPAGE_BPS = 100;
const MAX_SPREAD_BPS = 5_000;
const MAX_MIN_FEE_BPS = 100;
const MAX_SKEW_PPM = 1_500_000n;
const MAX_FUNDING_PPM = 500n;
const MAX_MARKETS = 12;

/** Phoenix market identity, from `GET /v1/view/exchange/markets`. */
export interface PhoenixMarketInfo {
  symbol: string;
  assetId: number;
  marketPubkey: string;
  splinePubkey?: string;
  tickSize: bigint;
  baseLotsDecimals: number;
  isolatedOnly: boolean;
  marketStatus: string;
  /** Highest leverage in Phoenix's tier table. */
  maxLeverage: number;
}

interface RawMarket {
  symbol?: unknown;
  assetId?: unknown;
  marketPubkey?: unknown;
  splinePubkey?: unknown;
  tickSize?: unknown;
  baseLotsDecimals?: unknown;
  isolatedOnly?: unknown;
  marketStatus?: unknown;
  leverageTiers?: { maxLeverage?: unknown }[];
}

export function parsePhoenixMarkets(json: unknown): PhoenixMarketInfo[] {
  if (!Array.isArray(json)) throw new Error("Phoenix markets response is not an array");
  return (json as RawMarket[]).map((m) => {
    if (typeof m.symbol !== "string" || typeof m.marketPubkey !== "string") throw new Error("Phoenix market row without symbol/marketPubkey");
    const tiers = (m.leverageTiers ?? []).map((t) => Number(t.maxLeverage)).filter(Number.isFinite);
    return {
      symbol: m.symbol,
      assetId: Number(m.assetId),
      marketPubkey: m.marketPubkey,
      splinePubkey: typeof m.splinePubkey === "string" ? m.splinePubkey : undefined,
      tickSize: BigInt(m.tickSize as number | string),
      baseLotsDecimals: Number(m.baseLotsDecimals),
      isolatedOnly: m.isolatedOnly === true,
      marketStatus: String(m.marketStatus ?? ""),
      maxLeverage: tiers.length ? Math.max(...tiers) : 0,
    };
  });
}

const bySymbol = (xs: PhoenixMarketInfo[]) => new Map(xs.map((x) => [x.symbol, x]));

/**
 * Check the launch table against what Phoenix serves now and what the recon
 * snapshot saved. A mismatch between live and saved means Phoenix changed
 * something since the markets were picked: stop and look before sending.
 */
export function crossCheckPhoenix(
  rows: readonly LaunchMarket[],
  live: PhoenixMarketInfo[],
  saved?: PhoenixMarketInfo[],
): string[] {
  const problems: string[] = [];
  const L = bySymbol(live);
  const S = saved ? bySymbol(saved) : undefined;
  const pubkeys = new Map<string, string>();
  for (const r of rows) {
    const l = L.get(r.symbol);
    if (!l) {
      problems.push(`${r.symbol}: not listed by Phoenix`);
      continue;
    }
    if (l.marketStatus !== "active") problems.push(`${r.symbol}: Phoenix status is ${l.marketStatus}, not active`);
    if (l.isolatedOnly && r.isolatedSub === 0) problems.push(`${r.symbol}: Phoenix isolatedOnly but table uses the cross account`);
    if (!l.isolatedOnly && r.isolatedSub !== 0) problems.push(`${r.symbol}: table uses isolated sub ${r.isolatedSub} but Phoenix allows cross`);
    if (l.maxLeverage > 0 && r.maxLev > l.maxLeverage) problems.push(`${r.symbol}: offered ${r.maxLev}x exceeds Phoenix max ${l.maxLeverage}x`);
    if (l.baseLotsDecimals < 0) problems.push(`${r.symbol}: negative base lot decimals (${l.baseLotsDecimals}) do not fit add_market's u8`);
    if (l.tickSize <= 0n) problems.push(`${r.symbol}: tick size ${l.tickSize}`);
    const dup = pubkeys.get(`${l.marketPubkey}:${r.isolatedSub}`);
    if (dup) problems.push(`${r.symbol}: same Phoenix book and subaccount as ${dup}`);
    pubkeys.set(`${l.marketPubkey}:${r.isolatedSub}`, r.symbol);
    const s = S?.get(r.symbol);
    if (S && !s) problems.push(`${r.symbol}: missing from the saved recon snapshot`);
    if (s) {
      if (s.assetId !== l.assetId) problems.push(`${r.symbol}: asset id ${l.assetId} live vs ${s.assetId} saved`);
      if (s.marketPubkey !== l.marketPubkey) problems.push(`${r.symbol}: market ${l.marketPubkey} live vs ${s.marketPubkey} saved`);
      if (s.tickSize !== l.tickSize) problems.push(`${r.symbol}: tick size ${l.tickSize} live vs ${s.tickSize} saved`);
      if (s.baseLotsDecimals !== l.baseLotsDecimals) problems.push(`${r.symbol}: lot decimals ${l.baseLotsDecimals} live vs ${s.baseLotsDecimals} saved`);
      if (s.isolatedOnly !== l.isolatedOnly) problems.push(`${r.symbol}: isolatedOnly ${l.isolatedOnly} live vs ${s.isolatedOnly} saved`);
    }
  }
  return problems;
}

/**
 * Phoenix lots a USD notional is worth at `markUsd`: one lot is 10^-baseLotsDecimals
 * units. At least one lot, so a market never gets a zero step (the program refuses it).
 */
export function stepLots(notionalUsd: number, markUsd: number, baseLotsDecimals: number): bigint {
  if (!(markUsd > 0) || !Number.isFinite(markUsd)) throw new Error(`bad mark price: ${markUsd}`);
  const lots = Math.floor((notionalUsd * 10 ** baseLotsDecimals) / markUsd);
  return lots < 1 ? 1n : BigInt(lots);
}

export interface AddMarketValues {
  symbol: string;
  phoenixMarket: string;
  assetIndex: number;
  tickSize: bigint;
  baseLotsDecimals: number;
  isolatedSub: number;
  hedgeBandUsdc: bigint;
  maxHedgeStepLots: bigint;
  slippageBps: number;
  maxLev: number;
  spacingBps: number;
  gapBps: number;
  maxOpenNotionalUsdc: bigint;
  sigmaAtmPpm: bigint;
  skewPutPpm: bigint;
  skewCallPpm: bigint;
  sigmaMinPpm: bigint;
  sigmaMaxPpm: bigint;
  spreadBps: number;
  minFeeBps: number;
  fundingPpmPerHour: bigint;
}

const usd = (x: number): bigint => BigInt(Math.round(x * 1_000_000));

/** `assetIndex` is the market's slot in Phoenix's on-chain PerpAssetMap (see perp-map.ts), NOT the REST assetId. */
export function buildAddMarketValues(r: LaunchMarket, p: PhoenixMarketInfo, lotsPerStep: bigint, assetIndex: number): AddMarketValues {
  const cls = ASSET_CLASS[r.symbol];
  if (!cls) throw new Error(`no asset class for ${r.symbol}`);
  const skew = SKEW_PPM[cls];
  return {
    symbol: r.symbol,
    phoenixMarket: p.marketPubkey,
    assetIndex,
    tickSize: p.tickSize,
    baseLotsDecimals: p.baseLotsDecimals,
    isolatedSub: r.isolatedSub,
    hedgeBandUsdc: usd(r.hedgeBandUsd),
    maxHedgeStepLots: lotsPerStep,
    slippageBps: DEFAULTS.slippageBps,
    maxLev: r.maxLev,
    spacingBps: r.spacingBps,
    gapBps: r.gapBps,
    maxOpenNotionalUsdc: usd(r.maxOpenNotionalUsd),
    sigmaAtmPpm: r.sigmaInitPpm,
    skewPutPpm: skew.put,
    skewCallPpm: skew.call,
    sigmaMinPpm: r.sigmaMinPpm,
    sigmaMaxPpm: r.sigmaMaxPpm,
    spreadBps: DEFAULTS.spreadBps,
    minFeeBps: DEFAULTS.minFeeBps,
    fundingPpmPerHour: DEFAULTS.fundingPpmPerHour,
  };
}

/** Mirror of the on-chain bounds in `add_market`; returns what would be refused. */
export function validateAddMarket(a: AddMarketValues): string[] {
  const e: string[] = [];
  const sym = new TextEncoder().encode(a.symbol);
  if (sym.length === 0 || sym.length > 16 || !/^[A-Z0-9]+$/.test(a.symbol)) e.push("symbol must be 1-16 chars of A-Z0-9");
  if (a.tickSize <= 0n) e.push("tick size must be > 0");
  if (a.maxLev < 1 || a.maxLev > MAX_LEVERAGE) e.push(`max leverage ${a.maxLev} outside 1..${MAX_LEVERAGE}`);
  if (a.spacingBps <= 0 || a.spacingBps > BPS) e.push("spacing bps outside 1..10000");
  if (a.gapBps > BPS) e.push("gap bps above 10000");
  if (a.slippageBps > MAX_SLIPPAGE_BPS) e.push(`slippage ${a.slippageBps} above ${MAX_SLIPPAGE_BPS}`);
  if (a.sigmaMinPpm <= 0n || a.sigmaMinPpm > a.sigmaMaxPpm) e.push("sigma bounds must satisfy 0 < min <= max");
  if (a.sigmaAtmPpm < a.sigmaMinPpm || a.sigmaAtmPpm > a.sigmaMaxPpm) e.push("starting sigma outside its bounds");
  if (a.skewPutPpm > MAX_SKEW_PPM || a.skewCallPpm > MAX_SKEW_PPM) e.push("skew above program max");
  if (a.fundingPpmPerHour > MAX_FUNDING_PPM) e.push("funding above program max");
  if (a.spreadBps > MAX_SPREAD_BPS) e.push("spread above program max");
  if (a.minFeeBps > MAX_MIN_FEE_BPS) e.push("min fee above program max");
  if (a.maxHedgeStepLots <= 0n) e.push("max hedge step must be at least 1 lot");
  if (a.hedgeBandUsdc <= 0n) e.push("hedge band must be > 0");
  if (a.maxOpenNotionalUsdc <= 0n) e.push("max open notional must be > 0");
  return e;
}

/** Table-level sanity: counts, uniqueness of (symbol), isolated subs distinct. */
export function validateTable(rows: readonly LaunchMarket[]): string[] {
  const e: string[] = [];
  if (rows.length > MAX_MARKETS) e.push(`${rows.length} markets exceed the program's ${MAX_MARKETS}`);
  const seen = new Set<string>();
  const subs = new Set<number>();
  for (const r of rows) {
    if (seen.has(r.symbol)) e.push(`duplicate symbol ${r.symbol}`);
    seen.add(r.symbol);
    if (r.isolatedSub > 0) {
      if (subs.has(r.isolatedSub)) e.push(`isolated subaccount ${r.isolatedSub} used twice`);
      subs.add(r.isolatedSub);
    }
    if (!ASSET_CLASS[r.symbol]) e.push(`${r.symbol}: no asset class in the keeper oracle table`);
  }
  return e;
}

/** Distinct isolated subaccounts of the table, ascending, with one market using each. */
export const isolatedSubsOf = (rows: readonly LaunchMarket[]): { sub: number; symbol: string }[] =>
  rows
    .filter((r) => r.isolatedSub > 0)
    .map((r) => ({ sub: r.isolatedSub, symbol: r.symbol }))
    .sort((a, b) => a.sub - b.sub);
