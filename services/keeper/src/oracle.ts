/**
 * Risk oracle: sigma (realised vol blended with Deribit ATM IV), skews by asset
 * class, funding from Phoenix. Everything that decides a number is a pure
 * function; `OracleSource` does the (paced) HTTP.
 */
import type { Market } from "@unwicked/sdk";

export type AssetClass = "crypto" | "equities" | "commodities" | "fx";

export const ASSET_CLASS: Record<string, AssetClass> = {
  BTC: "crypto", ETH: "crypto", SOL: "crypto",
  NVDA: "equities", TSLA: "equities", SPY: "equities", QQQ: "equities",
  GOLD: "commodities", WTIOIL: "commodities",
  EURUSD: "fx",
};

/** ppm of sigma per unit |ln(K/S)|; puts price downside, calls upside. */
export const SKEW_PPM: Record<AssetClass, { put: bigint; call: bigint }> = {
  crypto: { put: 250_000n, call: 150_000n },
  equities: { put: 200_000n, call: 120_000n },
  commodities: { put: 150_000n, call: 100_000n },
  fx: { put: 80_000n, call: 80_000n },
};

// program limits (programs/unwicked/src/constants.rs)
export const SIGMA_MAX_STEP_BPS = 2_500n;
export const MAX_SKEW_PPM = 1_500_000n;
export const MAX_FUNDING_PPM_PER_HOUR = 500n;
export const DEFAULT_SPREAD_BPS = 2_000;
export const DEFAULT_MIN_FEE_BPS = 5;
export const MAX_SPREAD_BPS = 5_000;
export const MAX_MIN_FEE_BPS = 100;
/** Markets whose sigma must include Deribit IV; without it the push is skipped, not degraded. */
export const IV_SYMBOLS = new Set(["BTC", "ETH", "SOL"]);
/** Minimum hourly candles (~21 days) for a realised-vol estimate. */
export const MIN_CANDLES = 500;

const HOURS_PER_YEAR = 24 * 365;

/** Annualised realised vol from hourly closes: sample stdev of log returns * sqrt(24*365). */
export function realisedVolAnnualised(closes: number[]): number {
  const r: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) r.push(Math.log(b / a));
  }
  if (r.length < 2) return NaN;
  const mean = r.reduce((s, x) => s + x, 0) / r.length;
  const v = r.reduce((s, x) => s + (x - mean) ** 2, 0) / (r.length - 1);
  return Math.sqrt(v) * Math.sqrt(HOURS_PER_YEAR);
}

/** 50/50 with the implied vol when there is one, else realised alone. */
/** Which inputs a sigma is built from: Deribit IV only counts when it is a usable number (NaN, 0 or negative is no IV). */
export const volSource = (iv?: number): "realised+deribit" | "realised" =>
  iv !== undefined && Number.isFinite(iv) && iv > 0 ? "realised+deribit" : "realised";

export const blendVol = (realised: number, iv?: number): number =>
  iv !== undefined && Number.isFinite(iv) && iv > 0 ? 0.5 * realised + 0.5 * iv : realised;

export const toPpm = (x: number): bigint => BigInt(Math.round(x * 1_000_000));

const clamp = (x: bigint, lo: bigint, hi: bigint) => (x < lo ? lo : x > hi ? hi : x);

/**
 * Clamp `target` to within the program's +-25% step of the stored value (a
 * stored 0 means "first set": free). The result always satisfies
 * |new - old| * 10_000 <= old * 2_500.
 */
export function stepClamp(old: bigint, target: bigint, stepBps: bigint = SIGMA_MAX_STEP_BPS): bigint {
  if (old <= 0n) return target;
  const maxDiff = (old * stepBps) / 10_000n; // floor keeps us inside the bound
  return clamp(target, old - maxDiff, old + maxDiff);
}

/** Phoenix hourly funding rows ("fundingRatePercentage" per hour, in percent) to ppm per hour: mean of the last `n`, floored at 0, capped at the program max. */
export function fundingPpmFromRates(rates: { fundingRatePercentage: string }[], n = 24): bigint {
  const xs = rates.slice(-n).map((r) => Number(r.fundingRatePercentage)).filter(Number.isFinite);
  if (xs.length === 0) return 0n;
  const meanPct = xs.reduce((a, b) => a + b, 0) / xs.length;
  const ppm = BigInt(Math.max(0, Math.round(meanPct * 10_000))); // 1% = 10_000 ppm
  return ppm > MAX_FUNDING_PPM_PER_HOUR ? MAX_FUNDING_PPM_PER_HOUR : ppm;
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

export interface DeribitSummary {
  instrument_name: string;
  mark_iv?: number | null;
  underlying_price?: number | null;
}

function parseInstrument(name: string): { expiryMs: number; strike: number; type: "C" | "P" } | undefined {
  const m = /^[A-Z_]+-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/.exec(name);
  if (!m) return undefined;
  const mon = MONTHS.indexOf(m[2]!);
  if (mon < 0) return undefined;
  return {
    expiryMs: Date.UTC(2000 + Number(m[3]), mon, Number(m[1]), 8), // Deribit options expire 08:00 UTC
    strike: Number(m[4]),
    type: m[5] as "C" | "P",
  };
}

/**
 * ATM implied vol (fraction) from a book summary: the expiry at least 7 days out
 * closest to 30 days, the strike nearest that expiry's underlying, call and put
 * mark IV averaged. `prefix` filters the instrument family (e.g. "SOL_USDC").
 */
export function deribitAtmIv(summaries: DeribitSummary[], nowMs: number, prefix = ""): number | undefined {
  const rows = summaries
    .filter((s) => s.instrument_name.startsWith(prefix + "-") && typeof s.mark_iv === "number" && s.mark_iv > 0)
    .map((s) => ({ s, p: parseInstrument(s.instrument_name) }))
    .filter((x): x is { s: DeribitSummary; p: NonNullable<ReturnType<typeof parseInstrument>> } => !!x.p);
  const dayMs = 86_400_000;
  const expiries = [...new Set(rows.map((r) => r.p.expiryMs))].filter((e) => e - nowMs >= 7 * dayMs);
  if (expiries.length === 0) return undefined;
  const expiry = expiries.sort((a, b) => Math.abs(a - nowMs - 30 * dayMs) - Math.abs(b - nowMs - 30 * dayMs))[0]!;
  const atExpiry = rows.filter((r) => r.p.expiryMs === expiry);
  const spot = atExpiry.find((r) => r.s.underlying_price)?.s.underlying_price;
  if (!spot) return undefined;
  const strikes = [...new Set(atExpiry.map((r) => r.p.strike))].sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot));
  for (const k of strikes) {
    const ivs = atExpiry.filter((r) => r.p.strike === k).map((r) => r.s.mark_iv as number);
    if (ivs.length) return ivs.reduce((a, b) => a + b, 0) / ivs.length / 100;
  }
  return undefined;
}

export interface RiskInputs {
  symbol: string;
  market: Pick<Market, "vol" | "sigmaMinPpm" | "sigmaMaxPpm" | "spreadBps" | "minFeeBps" | "fundingPpmPerHour" | "paramsTs">;
  nowSecs: number;
  /** Realised annualised vol (fraction); NaN/undefined when candles were unavailable. */
  realised?: number;
  /** Hourly candles behind `realised`; fewer than MIN_CANDLES skips the market. */
  candles?: number;
  /** Deribit ATM IV (fraction), if the asset has options there. */
  iv?: number;
  /** Funding ppm/hour from Phoenix, if fetched. */
  fundingPpm?: bigint;
  /** Skip when params are younger than this and unchanged within 1%. */
  freshSecs?: number;
}

export interface RiskPush {
  symbol: string;
  sigmaAtmPpm: bigint;
  skewPutPpm: bigint;
  skewCallPpm: bigint;
  spreadBps: number;
  minFeeBps: number;
  fundingPpmPerHour: bigint;
  /** sigma before the step/bounds clamp, for logs. */
  rawSigmaPpm: bigint;
}

export type RiskDecision = { push: RiskPush } | { skip: string };

const within1pct = (a: bigint, b: bigint) =>
  a === b || (b !== 0n && ((a > b ? a - b : b - a) * 100n) / b < 1n);

export function decideRiskParams(i: RiskInputs): RiskDecision {
  const cls = ASSET_CLASS[i.symbol];
  if (!cls) return { skip: `no asset class for ${i.symbol}` };
  if (i.candles !== undefined && i.candles < MIN_CANDLES) {
    return { skip: `only ${i.candles} hourly candles (need ${MIN_CANDLES})` };
  }
  if (IV_SYMBOLS.has(i.symbol) && (i.iv === undefined || !Number.isFinite(i.iv) || i.iv <= 0)) {
    return { skip: "Deribit IV unavailable; keeping on-chain params this cycle" };
  }
  if (i.realised === undefined || !Number.isFinite(i.realised) || i.realised <= 0) {
    return { skip: "no realised vol (candles unavailable)" };
  }
  const m = i.market;
  const raw = toPpm(blendVol(i.realised, i.iv));
  const bounded = clamp(raw, m.sigmaMinPpm, m.sigmaMaxPpm);
  const sigma = stepClamp(m.vol.sigmaAtmPpm, bounded);
  const skew = SKEW_PPM[cls];
  const put = stepClamp(m.vol.skewPutPpm, skew.put);
  const call = stepClamp(m.vol.skewCallPpm, skew.call);
  const funding = i.fundingPpm ?? m.fundingPpmPerHour;
  const spread = m.spreadBps > 0 ? Math.min(m.spreadBps, MAX_SPREAD_BPS) : DEFAULT_SPREAD_BPS;
  const minFee = m.minFeeBps > 0 ? Math.min(m.minFeeBps, MAX_MIN_FEE_BPS) : DEFAULT_MIN_FEE_BPS;
  const push: RiskPush = {
    symbol: i.symbol,
    sigmaAtmPpm: sigma,
    skewPutPpm: put,
    skewCallPpm: call,
    spreadBps: spread,
    minFeeBps: minFee,
    fundingPpmPerHour: funding,
    rawSigmaPpm: raw,
  };
  const age = i.nowSecs - Number(m.paramsTs);
  const fresh = m.paramsTs > 0n && age >= 0 && age < (i.freshSecs ?? 3_600);
  const unchanged =
    within1pct(sigma, m.vol.sigmaAtmPpm) &&
    within1pct(put, m.vol.skewPutPpm) &&
    within1pct(call, m.vol.skewCallPpm) &&
    funding === m.fundingPpmPerHour &&
    spread === m.spreadBps &&
    minFee === m.minFeeBps;
  if (fresh && unchanged) return { skip: `fresh (${age}s) and unchanged within 1%` };
  return { push };
}

// ------------------------------------------------------------------ HTTP

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Paced GET JSON for keyless public APIs. */
export class PacedHttp {
  private last = 0;
  constructor(
    private readonly paceMs: number,
    private readonly fetchFn: Fetch = fetch,
    private readonly sleepFn: (ms: number) => Promise<void> = sleep,
  ) {}
  async getJson<T>(url: string): Promise<T> {
    const wait = this.last + this.paceMs - Date.now();
    if (wait > 0) await this.sleepFn(wait);
    this.last = Date.now();
    const res = await this.fetchFn(url, { headers: { accept: "application/json" } });
    if (res.status === 429) {
      const ra = Number(res.headers.get("retry-after") ?? "5");
      throw new Error(`rate limited (retry after ${ra}s): ${url}`);
    }
    if (!res.ok) throw new Error(`${res.status} ${url}`);
    return (await res.json()) as T;
  }
}

export interface PhoenixCandle { time: number; close: number }
export interface PhoenixMarketMeta {
  symbol: string;
  metadata?: { assetClass?: string | null; earningsDatesV2?: { date: string; time?: string }[] };
}

export class OracleSource {
  constructor(
    private readonly phoenix: string,
    private readonly deribit: string,
    private readonly http: PacedHttp,
  ) {}

  /** 30 days of hourly closes, oldest first. */
  async hourlyCloses(symbol: string, nowMs: number, days = 30): Promise<number[]> {
    const start = nowMs - days * 86_400_000;
    const url = `${this.phoenix}/v1/candles/${encodeURIComponent(symbol)}?timeframe=1h&startTime=${start}&endTime=${nowMs}&limit=${days * 24 + 24}`;
    const rows = await this.http.getJson<PhoenixCandle[]>(url);
    return rows.sort((a, b) => a.time - b.time).map((c) => c.close);
  }

  async fundingPpm(symbol: string, nowMs: number): Promise<bigint> {
    const url = `${this.phoenix}/v1/funding/${encodeURIComponent(symbol)}/rates?startTime=${nowMs - 48 * 3_600_000}&endTime=${nowMs}`;
    const j = await this.http.getJson<{ rates: { timestamp: number; fundingRatePercentage: string }[] }>(url);
    return fundingPpmFromRates(j.rates.sort((a, b) => a.timestamp - b.timestamp));
  }

  /** Deribit ATM IV for BTC/ETH/SOL, undefined for everything else. */
  async atmIv(symbol: string, nowMs: number): Promise<number | undefined> {
    const cfg: Record<string, { currency: string; prefix: string }> = {
      BTC: { currency: "BTC", prefix: "BTC" },
      ETH: { currency: "ETH", prefix: "ETH" },
      SOL: { currency: "USDC", prefix: "SOL_USDC" }, // SOL options are USDC-settled
    };
    const c = cfg[symbol];
    if (!c) return undefined;
    const j = await this.http.getJson<{ result: DeribitSummary[] }>(
      `${this.deribit}/public/get_book_summary_by_currency?currency=${c.currency}&kind=option`,
    );
    return deribitAtmIv(j.result, nowMs, c.prefix);
  }

  async markets(): Promise<PhoenixMarketMeta[]> {
    return this.http.getJson<PhoenixMarketMeta[]>(`${this.phoenix}/v1/view/exchange/markets`);
  }

  /** Phoenix mark price (USD). */
  async markPrice(symbol: string): Promise<number> {
    const j = await this.http.getJson<{ markPrice: { price: number } }>(`${this.phoenix}/v1/market/${encodeURIComponent(symbol)}/mark-price`);
    return j.markPrice.price;
  }
}
