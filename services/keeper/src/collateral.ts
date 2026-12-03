/**
 * Collateral policy (pure) and the Phoenix REST reads that feed it.
 *
 * A target band with hysteresis by construction, per hedger subaccount, usage = initial margin / portfolio value:
 *  - usage > MAX (60%): top up, and only up to TARGET (45%);
 *  - usage < MIN (30%): free the excess, and only down to TARGET;
 *  - between TARGET and MAX nothing happens;
 *  - a liquidity withdrawal takes only what keeps the subaccount at or below TARGET usage
 *    (`equity - ceil(margin / TARGET)`), so a subaccount at or above TARGET gives nothing, and a top-up (which lands
 *    at TARGET) can never be taken back for liquidity. No records or cooldowns are needed.
 * All comparisons cross-multiply (`margin * 10_000` against `bps * equity`) with ceilings where an amount is
 * computed, so there is no floor-versus-ceil mismatch at the exact target.
 *
 * Idle vault USDC should stay >= `pending_payouts` + the intrinsic value of series expiring within 24 h + $20.
 * When both rules cannot hold, margin wins over the 24 h reserve (a liquidated hedge costs more than a delayed
 * redeem) but never over `pending_payouts` + $20, which the vault owes now. A shortfall that cannot be covered
 * without breaching the margin target is reported as a warning, not forced. A withdrawal from Phoenix is never
 * requested while an earlier one is still queued (`pending_phoenix_withdraw_usdc`): the queued amount is still in
 * Phoenix equity, so usage would look low and the keeper would ask again.
 */
import { type Series, Side, payoffUsdc, strikeAt } from "@unwicked/sdk";
import type { PacedHttp } from "./oracle.js";

export const USDC = 1_000_000n;

export interface CollateralPolicy {
  minUsageBps: bigint;
  maxUsageBps: bigint;
  targetUsageBps: bigint;
  /** Added to the expected payouts. */
  reserveUsdc: bigint;
  /** Smaller moves are skipped (fees, tx count). */
  minMoveUsdc: bigint;
  /** A subaccount with no margin in use keeps this much equity (room to open a hedge). */
  emptyEquityFloorUsdc: bigint;
}

export const DEFAULT_POLICY: CollateralPolicy = {
  minUsageBps: 3_000n,
  maxUsageBps: 6_000n,
  targetUsageBps: 4_500n,
  reserveUsdc: 20n * USDC,
  minMoveUsdc: 5n * USDC,
  emptyEquityFloorUsdc: 25n * USDC,
};

export interface SubState {
  /** 0 = cross, else an isolated subaccount. */
  sub: number;
  /** Portfolio value, micro-USDC. */
  equityUsdc: bigint;
  /** Initial margin in use, micro-USDC. */
  marginUsedUsdc: bigint;
}

export interface CollateralInput {
  /** vault-usdc balance (includes the pending payouts). */
  vaultUsdc: bigint;
  pendingPayouts: bigint;
  /** Intrinsic value of series expiring within 24 h (from `expectedPayouts24h`). */
  intrinsicUsdc: bigint;
  /** `vault.pending_phoenix_withdraw_usdc`. */
  pendingPhoenixWithdraw: bigint;
  subs: SubState[];
  policy?: Partial<CollateralPolicy>;
}

export interface Move {
  toPhoenix: boolean;
  sub: number;
  amount: bigint;
  reason: "margin-high" | "liquidity" | "margin-low";
}

export interface CollateralDecision {
  moves: Move[];
  /** Idle vault USDC the rules want. */
  needIdleUsdc: bigint;
  idleUsdc: bigint;
  /** What could not be done and why (logged, not an error). */
  notes: string[];
  /** Conditions to surface in `/health` (e.g. a liquidity shortfall the keeper cannot fix). */
  warnings: string[];
}

export const LIQUIDITY_WARNING = "liquidity shortfall: keeper cannot free funds without breaching margin target";

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const max0 = (x: bigint) => (x < 0n ? 0n : x);
const minB = (a: bigint, b: bigint) => (a < b ? a : b);

/** Usage in bps (rounded down), for display only: decisions cross-multiply instead. */
export function usageBps(s: SubState): bigint {
  if (s.marginUsedUsdc <= 0n) return 0n;
  if (s.equityUsdc <= 0n) return 1_000_000n;
  return (s.marginUsedUsdc * 10_000n) / s.equityUsdc;
}

/** usage > bps, exactly: margin * 10_000 > bps * equity (margin with no equity is over every bound). */
const usageAbove = (s: SubState, bps: bigint) => s.marginUsedUsdc > 0n && (s.equityUsdc <= 0n || s.marginUsedUsdc * 10_000n > bps * s.equityUsdc);
/** usage < bps, exactly. */
const usageBelow = (s: SubState, bps: bigint) => s.equityUsdc > 0n && s.marginUsedUsdc * 10_000n < bps * s.equityUsdc;

/** Smallest equity at which `margin` is at most `bps` of it. */
const equityFor = (margin: bigint, bps: bigint) => ceilDiv(margin * 10_000n, bps);

export function decideCollateral(i: CollateralInput): CollateralDecision {
  const p = { ...DEFAULT_POLICY, ...i.policy };
  const need = i.pendingPayouts + i.intrinsicUsdc + p.reserveUsdc;
  const notes: string[] = [];
  const warnings: string[] = [];
  const moves: Move[] = [];
  const touched = new Set<number>();
  const hardFloor = i.pendingPayouts + p.reserveUsdc;
  let idle = i.vaultUsdc;

  // 1. usage above MAX: top up to TARGET (the soft 24 h reserve gives way, the hard floor does not)
  for (const s of i.subs) {
    if (!usageAbove(s, p.maxUsageBps)) continue;
    const want = max0(equityFor(s.marginUsedUsdc, p.targetUsageBps) - s.equityUsdc);
    const spendable = max0(idle - hardFloor);
    const amount = minB(want, spendable);
    if (amount < p.minMoveUsdc) {
      notes.push(`sub ${s.sub}: margin usage ${usageBps(s)} bps above max but the vault can spare only ${spendable} (wanted ${want})`);
      continue;
    }
    if (amount < want) notes.push(`sub ${s.sub}: topped up ${amount} of ${want} wanted (hard floor ${hardFloor})`);
    moves.push({ toPhoenix: true, sub: s.sub, amount, reason: "margin-high" });
    touched.add(s.sub);
    idle -= amount;
  }

  // what a subaccount can give up for liquidity while staying at or below TARGET usage: equity - ceil(margin / TARGET).
  // A subaccount at or above TARGET has none, which is also why a top-up (it lands at TARGET) is never taken back.
  const withdrawable = (s: SubState) =>
    s.marginUsedUsdc > 0n ? max0(s.equityUsdc - equityFor(s.marginUsedUsdc, p.targetUsageBps)) : max0(s.equityUsdc - p.emptyEquityFloorUsdc);

  // 2. idle below what the next 24 h can owe: bring collateral home from subaccounts with room
  if (idle < need) {
    let short = need - idle;
    if (i.pendingPhoenixWithdraw > 0n) {
      notes.push(`idle ${idle} < needed ${need}, but ${i.pendingPhoenixWithdraw} is already queued at Phoenix: sweep first`);
    } else {
      for (const s of [...i.subs].sort((a, b) => Number(withdrawable(b) - withdrawable(a)))) {
        if (short <= 0n || touched.has(s.sub)) continue;
        const amount = minB(short, withdrawable(s));
        if (amount < p.minMoveUsdc) continue;
        moves.push({ toPhoenix: false, sub: s.sub, amount, reason: "liquidity" });
        touched.add(s.sub);
        short -= amount;
        idle += amount;
      }
      if (short > 0n) {
        notes.push(`liquidity short by ${short} after moves (Phoenix margin limits)`);
        warnings.push(LIQUIDITY_WARNING);
      }
    }
  }

  // 3. usage below MIN: free the excess, down to TARGET
  if (i.pendingPhoenixWithdraw === 0n) {
    for (const s of i.subs) {
      if (touched.has(s.sub)) continue;
      const excess = s.marginUsedUsdc > 0n ? usageBelow(s, p.minUsageBps) : s.equityUsdc > p.emptyEquityFloorUsdc;
      if (!excess) continue;
      const amount = withdrawable(s);
      if (amount < p.minMoveUsdc) continue;
      moves.push({ toPhoenix: false, sub: s.sub, amount, reason: "margin-low" });
      touched.add(s.sub);
    }
  }
  return { moves, needIdleUsdc: need, idleUsdc: i.vaultUsdc, notes, warnings };
}

// ----------------------------------------------------- expected payouts

/** Intrinsic value (micro-USDC) of every outstanding position of a series at `mark` (FP). */
export function seriesIntrinsicUsdc(series: Series, mark: bigint): bigint {
  let total = 0n;
  for (const sl of series.slots) {
    if (!sl.used) continue;
    const k = strikeAt(series.refPrice, sl.idx, series.spacingBps);
    total += payoffUsdc(Side.Long, k, mark, sl.longQty) + payoffUsdc(Side.Short, k, mark, sl.shortQty);
  }
  return total;
}

/**
 * Sum of the intrinsic value of series expiring within `horizonSecs` (default 24 h), including those
 * already expired and not settled. A series without a mark falls back to its cached liability.
 */
export function expectedPayouts24h(
  series: { address: string; series: Series }[],
  marks: ReadonlyMap<string, bigint>,
  nowSecs: number,
  horizonSecs = 86_400,
): bigint {
  let total = 0n;
  for (const { series: s } of series) {
    if (s.status === 2 || Number(s.expiryTs) > nowSecs + horizonSecs) continue;
    const mark = marks.get(s.market);
    total += mark === undefined ? s.liabilityUsdc : seriesIntrinsicUsdc(s, mark);
  }
  return total;
}

// ------------------------------------------------------- Phoenix REST

/** Decimal USD (string or number, as the API sends it) to micro-USDC, rounded toward zero. */
export function decimalToMicro(x: string | number): bigint {
  const s = typeof x === "number" ? x.toFixed(9) : x.trim();
  const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m) throw new Error(`not a decimal: ${s}`);
  const whole = BigInt(m[2] || "0");
  const frac = BigInt(((m[3] ?? "") + "000000").slice(0, 6));
  const v = whole * USDC + frac;
  return m[1] ? -v : v;
}

interface TraderStateResponse {
  snapshot?: { subaccounts?: { subaccountIndex: number; margin?: { portfolioValue: string | number; initialMargin: string | number }; marginError?: string }[] };
}

/** Per-subaccount equity and initial margin of the hedger from `GET /v1/trader/state/{authority}`. */
export function parseTraderState(j: TraderStateResponse): { states: SubState[]; errors: number[] } {
  const states: SubState[] = [];
  const errors: number[] = [];
  for (const s of j.snapshot?.subaccounts ?? []) {
    if (!s.margin) {
      errors.push(s.subaccountIndex);
      continue;
    }
    states.push({ sub: s.subaccountIndex, equityUsdc: decimalToMicro(s.margin.portfolioValue), marginUsedUsdc: decimalToMicro(s.margin.initialMargin) });
  }
  return { states, errors };
}

export class PhoenixRest {
  constructor(private readonly base: string, private readonly http: PacedHttp) {}

  async traderStates(authority: string): Promise<{ states: SubState[]; errors: number[] }> {
    return parseTraderState(await this.http.getJson<TraderStateResponse>(`${this.base}/v1/trader/state/${authority}`));
  }

  /** Phoenix mark in FP (1e12 = $1). */
  async markFp(symbol: string): Promise<bigint> {
    const j = await this.http.getJson<{ markPrice: { price: number | string } }>(`${this.base}/v1/market/${encodeURIComponent(symbol)}/mark-price`);
    return decimalToMicro(j.markPrice.price) * 1_000_000n;
  }
}
