/**
 * Demo signer: lets a visitor try a real trade without a wallet. Capped hard:
 * 3 per IP per UTC day, 40 per day overall, $15 margin each (DEMO_MARGIN_USDC). Also fires a
 * deliberately refused trade so the UI can show a failed signature.
 */
import {
  type Address,
  type TransactionSigner,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_NOT_FOUND,
  SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_FEE,
  isSolanaError,
} from "@solana/kit";
import {
  type BuyQuote,
  type Config,
  ERROR_MESSAGES,
  MARK_MIRROR_ADDRESS,
  type Market,
  type Series,
  Side,
  buyTx,
  errorNameFromCode,
  extractCustomErrorCode,
  fetchMarkMirror,
  isVaultBusy,
  liveSeriesOf,
  marketSymbol,
  maxCostWithSlippage,
  maxLeverage,
  mirrorEntryOf,
  mirrorMarkFp,
  positionMintExists,
  quoteBuy,
  strikeAt,
} from "@unwicked/sdk";
import type { Chain } from "./chain.js";
import type { KeeperConfig } from "./config.js";
import type { OracleSource } from "./oracle.js";
import type { KeeperState } from "./state.js";
import type { Store } from "./store.js";

export class DemoError extends Error {
  constructor(readonly status: 400 | 404 | 429 | 503, message: string, readonly code: string) {
    super(message);
  }
}

export const PRICES_REFRESHING = "prices are refreshing; try again in a few seconds";
const refreshing = () => new DemoError(503, PRICES_REFRESHING, "PricesRefreshing");
/** Refusals that only mean a mark, a series cache or the NAV is between two keeper refreshes. */
const REFRESHING = new Set<string>(["MarkStale", "CacheStale", "NavStale"]);
/** Devnet slots a demo buy needs to land: the mirror mark must still be inside the window by then. */
const LANDING_SLOTS = 5n;

/** The SPL Token (and System) custom error 1: insufficient funds. Our own codes start at 6000. */
const TOKEN_INSUFFICIENT_FUNDS = 1;

/** True when the failure, or anything it was caused by, is the kit error `code`. */
function causedBy(e: unknown, code: Parameters<typeof isSolanaError>[1]): boolean {
  for (let x = e, i = 0; x && i < 8; x = (x as { cause?: unknown }).cause, i++) if (isSolanaError(x, code)) return true;
  return false;
}

/** The transaction was refused by the node's simulation (preflight): it was never broadcast, nothing landed. */
export const isPreflightFailure = (e: unknown): boolean => causedBy(e, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE);

function logsOf(e: unknown): string[] {
  const out: string[] = [];
  for (let x = e, i = 0; x && i < 8; x = (x as { cause?: unknown }).cause, i++) {
    const logs = (x as { context?: { logs?: unknown } }).context?.logs;
    if (Array.isArray(logs)) out.push(...logs.filter((l): l is string => typeof l === "string"));
  }
  return out;
}

/**
 * Plain words for a demo buy that failed: a stale mark, cache or NAV (or a vault plan with too many stale caches)
 * is "prices are refreshing", an empty demo wallet says so, another program refusal is named with its message.
 * Undefined for anything else (the API answers with a generic, sanitised message).
 */
export function demoFailure(e: unknown): DemoError | undefined {
  if (e instanceof DemoError) return e;
  if (isVaultBusy(e)) return refreshing();
  const code = extractCustomErrorCode(e);
  const name = code === undefined ? undefined : errorNameFromCode(code);
  if (name && REFRESHING.has(name)) return refreshing();
  if (
    code === TOKEN_INSUFFICIENT_FUNDS ||
    causedBy(e, SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_FEE) ||
    causedBy(e, SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_NOT_FOUND) ||
    logsOf(e).some((l) => /insufficient (funds|lamports)/i.test(l))
  ) {
    return new DemoError(503, "the demo wallet is out of funds right now; try again later or connect a wallet", "DemoWalletEmpty");
  }
  if (name) return new DemoError(400, ERROR_MESSAGES[name], name);
  return undefined;
}

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** 3 per IP per day, 40 per day overall (both configurable); persisted in the store so a restart does not reset them. */
export class DemoLimiter {
  constructor(
    private readonly store: Store,
    private readonly perIp: number,
    private readonly global: number,
    private readonly now: () => number = Date.now,
  ) {}
  reserve(ip: string): void {
    if (!this.store.demoReserve(utcDay(this.now()), ip, this.perIp, this.global)) {
      throw new DemoError(429, `demo limit reached (${this.perIp} per IP and ${this.global} total per day, UTC)`, "RateLimited");
    }
  }
  release(ip: string): void {
    this.store.demoRelease(utcDay(this.now()), ip);
  }
}

const fpFromUsd = (price: number): bigint => BigInt(Math.round(price * 1e9)) * 1_000n;

export interface PickedQuote {
  quote: BuyQuote;
  /** True when the requested strike would open a new slot (needs $25) and a used slot was taken instead. */
  usedExistingSlot: boolean;
}

/**
 * Quote `marginUsdc` at `leverage`. A margin whose notional is under $25 cannot open a new
 * strike slot, so when the target strike is new, fall back to the used slot whose leverage is
 * closest to the request. Throws a DemoError when the series has no usable slot ("demo needs an
 * existing strike"). The default $15 clears $25 at any leverage from 2x.
 */
export function pickDemoQuote(p: {
  config: Pick<Config, "paused" | "paramsStaleSecs">;
  market: Market;
  series: Series;
  mark: bigint;
  now: bigint;
  side: Side;
  leverage: number;
  marginUsdc: bigint;
}): PickedQuote {
  const base = { config: p.config, market: p.market, series: p.series, mark: p.mark, now: p.now, side: p.side, marginUsdc: p.marginUsdc };
  const q = quoteBuy({ ...base, leverage: p.leverage, strict: false });
  if (!q.belowMinimum) return { quote: q, usedExistingSlot: false };
  if (q.opensNewSlot) {
    const cap = maxLeverage(p.series.kind, p.market.maxLev);
    const candidates = p.series.slots
      .filter((s) => s.used)
      .map((s) => {
        const k = strikeAt(p.series.refPrice, s.idx, p.series.spacingBps);
        const gap = p.side === Side.Long ? p.mark - k : k - p.mark;
        return { idx: s.idx, lev: gap > 0n ? Number((p.mark * 10_000n) / gap) / 10_000 : NaN };
      })
      .filter((c) => Number.isFinite(c.lev) && c.lev >= 2 && c.lev <= cap)
      .sort((a, b) => Math.abs(a.lev - p.leverage) - Math.abs(b.lev - p.leverage));
    for (const c of candidates) {
      try {
        // nudge leverage a hair up so the strike at idx is the highest one under the bound
        const alt = quoteBuy({ ...base, leverage: Math.ceil(c.lev * 1000 + 1) / 1000, strict: false });
        if (alt.strikeIdx === c.idx && !alt.belowMinimum) return { quote: alt, usedExistingSlot: true };
      } catch {
        // try the next slot
      }
    }
    throw new DemoError(400, "demo needs an existing strike: this series has no open slot near that leverage", "NeedsExistingStrike");
  }
  throw new DemoError(400, `margin too small for this strike (minimum ${q.minMarginUsdc} micro-USDC)`, "BelowMinNotional");
}

/** Grid index whose strike sits at the requested leverage (long: highest K <= S(1-1/L); short: lowest K >= S(1+1/L)). */
export function strikeIdxForLeverage(series: Series, mark: bigint, side: Side, leverage: number): number {
  const lnum = BigInt(Math.round(leverage * 1000));
  const lo = Math.max(-200, Math.floor(-10_000 / series.spacingBps) + 1);
  let best: number | undefined;
  for (let i = lo; i <= 200; i++) {
    const k = strikeAt(series.refPrice, i, series.spacingBps);
    const ok = side === Side.Long ? k * lnum <= mark * (lnum - 1000n) : k * lnum >= mark * (lnum + 1000n);
    if (side === Side.Long) { if (ok) best = i; } else if (ok) return i;
  }
  if (best === undefined) throw new DemoError(400, "no strike on the grid at that leverage", "NoStrike");
  return best;
}

export interface DemoResult {
  signatures: string[];
  explorer: string[];
  market: string;
  side: "long" | "short";
  series: string;
  strikeIdx: number;
  floorPrice: string;
  qty: string;
  costUsdc: string;
  marginUsdc: string;
  usedExistingSlot?: boolean;
}

export interface RefusedResult {
  signature: string;
  explorer: string;
  expected: "LeverageOutOfBounds";
  errorName: string | null;
  errorCode: number | null;
  leverageTried: number;
  /** True when the chain refused with the expected error. */
  refusedAsExpected: boolean;
}

export class DemoService {
  constructor(
    private readonly cfg: KeeperConfig,
    private readonly chain: Chain,
    private readonly state: KeeperState,
    private readonly store: Store,
    private readonly source: Pick<OracleSource, "markPrice">,
    private readonly signer: TransactionSigner | undefined,
    readonly limiter: DemoLimiter,
    private readonly now: () => number = Date.now,
  ) {}

  private explorerLink(sig: string) {
    const c = this.cfg.explorerCluster;
    return `https://explorer.solana.com/tx/${sig}${c ? `?cluster=${c}` : ""}`;
  }

  private async context(symbol: string) {
    if (!this.cfg.demo.enabled || !this.signer) throw new DemoError(503, "demo is not enabled on this keeper", "DemoDisabled");
    const snap = await this.state.refresh(5_000);
    const m = snap.protocol.markets.find((x) => marketSymbol(x.market) === symbol);
    if (!m) throw new DemoError(404, `unknown market ${symbol}`, "UnknownMarket");
    const nowSecs = BigInt(Math.floor(this.now() / 1000));
    const bySeries = new Map(snap.series.map((s) => [s.address, s.series]));
    // open series with sale time left, daily first, then soonest expiry
    const open = liveSeriesOf(m.market)
      .flatMap((a) => (bySeries.has(a) ? [{ address: a, series: bySeries.get(a)! }] : []))
      .filter(({ series }) => series.status === 0 && nowSecs < series.expiryTs - series.saleCutoffSecs - 90n)
      .sort((a, b) => a.series.kind - b.series.kind || Number(a.series.expiryTs - b.series.expiryTs));
    if (open.length === 0) throw new DemoError(503, `no open series on ${symbol} right now`, "NoOpenSeries");
    const mark = await this.markOf(m.market, symbol, snap.protocol.config.markFreshSlots);
    return { snap, market: m, open, mark, nowSecs };
  }

  /**
   * The mark the program will price the buy at. Mainnet: Phoenix's. Devnet: the MarkMirror entry the program
   * reads, refused early ("prices are refreshing") when it would be past the mark window by the time the buy lands.
   */
  private async markOf(market: Market, symbol: string, markFreshSlots: bigint): Promise<bigint> {
    if (this.cfg.network !== "devnet") return fpFromUsd(await this.source.markPrice(symbol));
    const [mirror, slot] = await Promise.all([
      fetchMarkMirror(this.chain.rpc, MARK_MIRROR_ADDRESS),
      this.chain.rpc.getSlot({ commitment: "confirmed" }).send() as Promise<bigint>,
    ]);
    const e = mirrorEntryOf(mirror, market.assetIndex);
    if (!e || e.markTicks === 0n || slot + LANDING_SLOTS > e.postedSlot + markFreshSlots) throw refreshing();
    return mirrorMarkFp(e);
  }

  async try(req: { market: string; side: "long" | "short"; leverage: number; ip: string }): Promise<DemoResult> {
    if (req.side !== "long" && req.side !== "short") throw new DemoError(400, "side must be long or short", "BadRequest");
    if (!Number.isFinite(req.leverage) || req.leverage < 2) throw new DemoError(400, "leverage must be at least 2", "BadRequest");
    this.limiter.reserve(req.ip);
    // the visitor's try is spent only once a transaction may have landed: signed, and not refused by preflight
    let mayHaveLanded = false;
    try {
      const { snap, market, open, mark, nowSecs } = await this.context(req.market);
      const side = req.side === "long" ? Side.Long : Side.Short;
      let picked: PickedQuote | undefined;
      let series: { address: Address; series: Series } | undefined;
      let lastErr: unknown;
      for (const s of open) {
        try {
          picked = pickDemoQuote({
            config: snap.protocol.config, market: market.market, series: s.series, mark, now: nowSecs, side,
            leverage: Math.min(req.leverage, maxLeverage(s.series.kind, market.market.maxLev)), marginUsdc: this.cfg.demo.marginUsdc,
          });
          series = s;
          break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (!picked || !series) throw lastErr instanceof DemoError ? lastErr : new DemoError(400, (lastErr as Error)?.message ?? "no quote", "NoQuote");
      const exists = await positionMintExists(this.chain.rpc, series.address, picked.quote.strikeIdx, side);
      const ixs = await buyTx({
        buyer: this.signer!, market: market.address, series: series.address, strikeIdx: picked.quote.strikeIdx, side,
        qty: picked.quote.qty, maxCostUsdc: maxCostWithSlippage(picked.quote.costUsdc, this.cfg.demo.slippageBps),
        usdcMint: snap.protocol.config.usdcMint, phoenix: snap.protocol.phoenix, positionMintExists: exists, quote: picked.quote,
      });
      let res;
      try {
        res = await this.chain.send(ixs, this.signer!, { onSigned: () => { mayHaveLanded = true; } });
      } catch (e) {
        if (isPreflightFailure(e)) mayHaveLanded = false; // the node refused it before broadcast
        throw e;
      }
      return {
        signatures: [res.signature],
        explorer: [this.explorerLink(res.signature)],
        market: req.market, side: req.side, series: series.address,
        strikeIdx: picked.quote.strikeIdx,
        floorPrice: picked.quote.floorPrice.toString(),
        qty: picked.quote.qty.toString(),
        costUsdc: picked.quote.costUsdc.toString(),
        marginUsdc: this.cfg.demo.marginUsdc.toString(),
        usedExistingSlot: picked.usedExistingSlot || undefined,
      };
    } catch (e) {
      // nothing landed: do not burn the visitor's allowance
      if (!mayHaveLanded) this.limiter.release(req.ip);
      throw demoFailure(e) ?? e;
    }
  }

  /** Send a 21x (or cap+1) request on purpose and return the failed signature. */
  async tryRefused(req: { market: string; ip: string }): Promise<RefusedResult> {
    this.limiter.reserve(req.ip);
    let sent = false;
    try {
      const { snap, market, open, mark } = await this.context(req.market);
      // a weekly/event series (10x cap) if there is one: 21x is out of bounds there and on any daily with cap < 21
      const target = open.find((s) => maxLeverage(s.series.kind, market.market.maxLev) < 21) ?? open[0]!;
      const cap = maxLeverage(target.series.kind, market.market.maxLev);
      const leverage = Math.max(21, cap + 1);
      const side = Side.Long;
      const strikeIdx = strikeIdxForLeverage(target.series, mark, side, leverage);
      const strike = strikeAt(target.series.refPrice, strikeIdx, target.series.spacingBps);
      const gap = mark - strike;
      if (gap <= 0n) throw new DemoError(400, "no strike under the mark at that leverage", "NoStrike");
      const margin = this.cfg.demo.marginUsdc;
      const qty = (margin * 100_000_000_000_000n) / gap;
      const exists = await positionMintExists(this.chain.rpc, target.address, strikeIdx, side);
      const ixs = await buyTx({
        buyer: this.signer!, market: market.address, series: target.address, strikeIdx, side, qty,
        maxCostUsdc: margin * 5n, usdcMint: snap.protocol.config.usdcMint, phoenix: snap.protocol.phoenix, positionMintExists: exists,
        allowBelowMinimum: true,
      });
      sent = true;
      const res = await this.chain.send(ixs, this.signer!, { skipPreflight: true });
      const name = res.errorName ?? (res.errorCode !== undefined ? errorNameFromCode(res.errorCode) : undefined);
      return {
        signature: res.signature,
        explorer: this.explorerLink(res.signature),
        expected: "LeverageOutOfBounds",
        errorName: name ?? null,
        errorCode: res.errorCode ?? null,
        leverageTried: leverage,
        refusedAsExpected: !res.ok && name === "LeverageOutOfBounds",
      };
    } catch (e) {
      if (!sent) this.limiter.release(req.ip);
      throw demoFailure(e) ?? e;
    }
  }
}

