/**
 * Collateral policy (pure) and the Phoenix REST reads that feed it.
 *
 * Rules:
 *  - Phoenix margin usage (initial margin / portfolio value) of every hedger subaccount stays in
 *    [30%, 60%]; a move restores it to 45%.
 *  - Idle vault USDC stays >= next-24h expected payouts + $20, where expected payouts are
 *    `pending_payouts` plus the intrinsic value of every series expiring within 24 h (or already
 *    expired and not settled).
 *
 * When both cannot hold, margin wins over the 24 h reserve (a liquidated hedge costs more than a
 * delayed redeem), but never over `pending_payouts` + $20, which the vault owes now.
 *
 * Hysteresis, so a top-up and a withdrawal never chase each other: a liquidity withdrawal frees headroom only
 * down to the target usage plus a 5-point buffer (never above 50% usage afterwards); a subaccount topped up
 * in the last 30 min is never withdrawn from; and the part of a shortfall that comes from recent top-ups is
 * never pulled back (the caller passes the top-ups it recorded). A withdrawal from
 * Phoenix is never requested while an earlier one is still queued (`pending_phoenix_withdraw_usdc`):
 * the queued amount is still in Phoenix equity, so usage would look low and the keeper would ask again.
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
  /** A liquidity withdrawal stops at target usage + this buffer (so at most 50% usage afterwards). */
  withdrawBufferBps: bigint;
  /** No withdrawal from a subaccount topped up this recently. */
  topUpCooldownMs: number;
}

export const DEFAULT_POLICY: CollateralPolicy = {
  minUsageBps: 3_000n,
  maxUsageBps: 6_000n,
  targetUsageBps: 4_500n,
  reserveUsdc: 20n * USDC,
  minMoveUsdc: 5n * USDC,
  emptyEquityFloorUsdc: 25n * USDC,
  withdrawBufferBps: 500n,
  topUpCooldownMs: 30 * 60_000,
};

/**
 * A margin top-up the keeper made (recorded in the store by the job). `amount` is the part still
 * outstanding: it stays attributed (never pulled back for liquidity) until it is consumed, see `reconcileTopUps`.
 */
export interface TopUp {
  sub: number;
  atMs: number;
  amount: bigint;
}

/**
 * Release attribution that is no longer owed. Outstanding top-ups are consumed (oldest first) when idle USDC
 * has climbed back, by the amount of the recovery: their total never exceeds the current shortfall
 * (`need - idle`). A subaccount whose usage fell below the target no longer needs its top-up for margin, so
 * its outstanding amount is dropped too.
 */
export function reconcileTopUps(topUps: TopUp[], i: { vaultUsdc: bigint; needIdleUsdc: bigint; subs: SubState[]; nowMs: number; policy?: Partial<CollateralPolicy> }): TopUp[] {
  const p = { ...DEFAULT_POLICY, ...i.policy };
  const low = new Set(i.subs.filter((s) => usageBps(s) < p.targetUsageBps).map((s) => s.sub));
  const kept = topUps.sort((a, b) => a.atMs - b.atMs).map((t) => ({ ...t, amount: low.has(t.sub) ? 0n : t.amount }));
  let excess = kept.reduce((a, t) => a + t.amount, 0n) - max0(i.needIdleUsdc - i.vaultUsdc);
  for (const t of kept) {
    if (excess <= 0n) break;
    const cut = minB(t.amount, excess);
    t.amount -= cut;
    excess -= cut;
  }
  // a consumed entry stays (with 0 outstanding) only for the withdrawal cooldown of its subaccount
  return kept.filter((t) => t.amount > 0n || i.nowMs - t.atMs < p.topUpCooldownMs);
}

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
  /** Outstanding top-ups from the store (`decision.topUps` of the previous cycles, plus the ones sent since). */
  recentTopUps?: TopUp[];
  /** Defaults to the wall clock. */
  nowMs?: number;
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
  /** What could not be done and why (reported, not an error). */
  notes: string[];
  /** The outstanding top-ups after this cycle's reconciliation (save them, then append the top-ups just sent). */
  topUps: TopUp[];
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const max0 = (x: bigint) => (x < 0n ? 0n : x);
const minB = (a: bigint, b: bigint) => (a < b ? a : b);

/** Usage in bps; a subaccount with margin in use and no equity is infinitely over-used. */
export function usageBps(s: SubState): bigint {
  if (s.marginUsedUsdc <= 0n) return 0n;
  if (s.equityUsdc <= 0n) return 1_000_000n;
  return (s.marginUsedUsdc * 10_000n) / s.equityUsdc;
}

/** Equity at which `margin` is `bps` of it (rounded up so usage lands at or under `bps`). */
const equityFor = (margin: bigint, bps: bigint) => ceilDiv(margin * 10_000n, bps);

export function decideCollateral(i: CollateralInput): CollateralDecision {
  const p = { ...DEFAULT_POLICY, ...i.policy };
  const need = i.pendingPayouts + i.intrinsicUsdc + p.reserveUsdc;
  const notes: string[] = [];
  const moves: Move[] = [];
  const touched = new Set<number>();
  const hardFloor = i.pendingPayouts + p.reserveUsdc;
  const nowMs = i.nowMs ?? Date.now();
  const outstanding = reconcileTopUps(i.recentTopUps ?? [], { vaultUsdc: i.vaultUsdc, needIdleUsdc: need, subs: i.subs, nowMs, policy: i.policy });
  // withdrawals from a subaccount are blocked for the cooldown after its top-up; the attribution itself does not lapse
  const cooling = new Set(outstanding.filter((t) => nowMs - t.atMs < p.topUpCooldownMs).map((t) => t.sub));
  const recentTotal = outstanding.reduce((a, t) => a + t.amount, 0n);
  const heldBack = (sub: number) => outstanding.filter((t) => t.sub === sub).reduce((a, t) => a + t.amount, 0n);
  let idle = i.vaultUsdc;
  const idleBefore = idle;

  // 1. margin too high: top up (soft 24 h reserve gives way, the hard floor does not)
  for (const s of i.subs) {
    if (usageBps(s) <= p.maxUsageBps) continue;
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

  // headroom a subaccount can give up while staying at or under target + buffer usage (never above 50%)
  const withdrawBps = minB(p.targetUsageBps + p.withdrawBufferBps, p.maxUsageBps);
  const headroom = (s: SubState) =>
    s.marginUsedUsdc > 0n ? max0(s.equityUsdc - equityFor(s.marginUsedUsdc, withdrawBps)) : max0(s.equityUsdc - p.emptyEquityFloorUsdc);

  // 2. idle below what the next 24 h can owe: bring collateral home. A shortfall that exists only because of
  //    margin top-ups (this cycle's, or recorded recent ones) is not a liquidity problem and is never pulled back.
  const deposited = idleBefore - idle;
  const attributable = deposited + recentTotal;
  if (idle < need && need - idle > attributable) {
    let short = need - idle - attributable;
    if (i.pendingPhoenixWithdraw > 0n) {
      notes.push(`idle ${idle} < needed ${need}, but ${i.pendingPhoenixWithdraw} is already queued at Phoenix: sweep first`);
    } else {
      for (const s of [...i.subs].sort((a, b) => Number(headroom(b) - headroom(a)))) {
        if (short <= 0n || touched.has(s.sub) || cooling.has(s.sub)) continue;
        // an attributed top-up is never taken back for liquidity
        const amount = minB(short, max0(headroom(s) - heldBack(s.sub)));
        if (amount < p.minMoveUsdc) continue;
        moves.push({ toPhoenix: false, sub: s.sub, amount, reason: "liquidity" });
        touched.add(s.sub);
        short -= amount;
        idle += amount;
      }
      if (short > 0n) notes.push(`liquidity short by ${short} after moves (Phoenix margin limits)`);
    }
  }

  // 3. margin too low: free the excess (to the target usage)
  if (i.pendingPhoenixWithdraw === 0n) {
    for (const s of i.subs) {
      if (touched.has(s.sub) || cooling.has(s.sub) || usageBps(s) >= p.minUsageBps) continue;
      const keep = s.marginUsedUsdc > 0n ? equityFor(s.marginUsedUsdc, p.targetUsageBps) : p.emptyEquityFloorUsdc;
      const amount = max0(s.equityUsdc - keep);
      if (amount < p.minMoveUsdc) continue;
      moves.push({ toPhoenix: false, sub: s.sub, amount, reason: "margin-low" });
      touched.add(s.sub);
      idle += amount;
    }
  }
  return { moves, needIdleUsdc: need, idleUsdc: i.vaultUsdc, notes, topUps: outstanding };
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
