/**
 * Part B jobs: hedge, sync_hedge, collateral policy, sweep and settlement. The decisions live in
 * pure modules (`settlement.ts`, `collateral.ts`); this file reads the chain, calls them and sends.
 */
import type { Address, Instruction } from "@solana/kit";
import {
  BUDGET_CU,
  MAX_STRIKE_SLOTS,
  MARK_MIRROR_ADDRESS,
  MAX_TX_CU,
  type Protocol,
  errorNameFromCode,
  extractCustomErrorCode,
  fetchMarkMirror,
  finalizeSettlementTx,
  hedgeIx,
  hedgerTokenAccounts,
  liveSeriesOf,
  marketSymbol,
  mirrorEntryOf,
  moveCollateralTx,
  recordSampleTx,
  seriesIsEmpty,
  setComputeUnitLimitIx,
  sweepCollateralTx,
  syncHedgeTx,
  updateSeriesCu,
  updateSeriesIx,
} from "@unwicked/sdk";
import type { Chain, SendOptions } from "./chain.js";
import { decideCollateral, expectedPayouts24h } from "./collateral.js";
import type { Job, JobContext } from "./cranks.js";
import { markGate, markSlotSlice, parseMarkSlot, planSettlement } from "./settlement.js";
import type { Snapshot } from "./state.js";

// ------------------------------------------------------------------ helpers

/** Never two hedge sends for one market closer than a slot, and never two at once. */
export class HedgeGate {
  private inflight = new Set<string>();
  private lastEnd = new Map<string, number>();
  constructor(private readonly minGapMs = 1_500, private readonly nowFn: () => number = Date.now) {}
  tryAcquire(market: string): boolean {
    if (this.inflight.has(market)) return false;
    if (this.nowFn() - (this.lastEnd.get(market) ?? 0) < this.minGapMs) return false;
    this.inflight.add(market);
    return true;
  }
  release(market: string): void {
    this.inflight.delete(market);
    this.lastEnd.set(market, this.nowFn());
  }
}

export const isBandRefusal = (e: unknown): boolean => {
  const code = extractCustomErrorCode(e);
  return code !== undefined && errorNameFromCode(code) === "HedgeBandNotExceeded";
};

let tablesMemo: { at: number; value: SendOptions } | undefined;

/** Lookup tables for the big transactions, memoised for a few seconds (ensure() costs RPC calls). */
async function sendOptions(ctx: JobContext, protocol: Protocol, force = false): Promise<SendOptions> {
  if (!force && tablesMemo && Date.now() - tablesMemo.at < 15_000) return tablesMemo.value;
  const t = await ctx.lut.ensure(protocol);
  const value: SendOptions = t.ready ? { lookupTables: { [t.table]: t.addresses } } : {};
  tablesMemo = { at: Date.now(), value };
  return value;
}

async function tokenBalance(chain: Chain, account: Address): Promise<bigint> {
  try {
    const r = await chain.rpc.getTokenAccountBalance(account, { commitment: "confirmed" }).send();
    return BigInt(r.value.amount);
  } catch {
    return 0n; // no such account: nothing to move
  }
}

/**
 * A market has something to hedge when it holds a recorded hedge (to steer, or unwind) or a live series with
 * positions. With only empty series and no hedge the program's target and position are both 0: nothing to
 * simulate. A series missing from the snapshot counts as holding positions.
 */
export function needsHedge(m: Protocol["markets"][number], snap: Pick<Snapshot, "series">): boolean {
  if (m.market.hedgeBaseLots !== 0n) return true;
  const bySeries = new Map(snap.series.map((s) => [s.address, s.series]));
  return liveSeriesOf(m.market).some((a) => {
    const s = bySeries.get(a);
    return s === undefined || !seriesIsEmpty(s);
  });
}

/** Slots between reading the cluster slot and a transaction landing. */
const LANDING_SLOTS = 15n;

export interface StaleUpdate {
  market: Address;
  series: Address;
  usedSlots: number;
}

/**
 * The live series of `market` holding positions whose cache would be past `cache_fresh_slots` when a
 * transaction lands: what `hedge` would refuse with `CacheStale`. Empty series never need an update; a
 * series missing from the snapshot is assumed stale with every slot used.
 */
export function staleHeldSeries(market: Protocol["markets"][number], snap: Pick<Snapshot, "series" | "protocol">, currentSlot: bigint): StaleUpdate[] {
  const window = snap.protocol.config.cacheFreshSlots;
  const bySeries = new Map(snap.series.map((s) => [s.address, s.series]));
  return liveSeriesOf(market.market).flatMap((a): StaleUpdate[] => {
    const s = bySeries.get(a);
    if (s && seriesIsEmpty(s)) return [];
    if (s && currentSlot + LANDING_SLOTS - s.cacheSlot <= window) return [];
    return [{ market: market.address, series: a, usedSlots: s ? s.slots.filter((x) => x.used).length : MAX_STRIKE_SLOTS }];
  });
}

// -------------------------------------------------------------------- hedge

export type HedgeOutcome = "sent" | "band" | "gated" | "idle";

/**
 * One `hedge` for a market, simulated first and sent only when the simulation succeeds (the gap is past the
 * band); a gap inside the band is a quiet "band", not an error, and costs no fee. Any other simulation
 * failure (a stale mark, a cache that could not be carried) throws without sending. The market's series with
 * positions whose cache would be too old go in front as `update_series` (as many as fit the transaction),
 * so a cache that aged between update passes does not stall the hedge.
 */
export async function hedgeMarket(ctx: JobContext, marketAddr: Address, opts?: SendOptions): Promise<HedgeOutcome> {
  const snap = await ctx.state.refresh(2_000);
  const entry = snap.protocol.markets.find((m) => m.address === marketAddr);
  if (!entry || !needsHedge(entry, snap)) return "idle";
  if (!ctx.hedgeGate.tryAcquire(marketAddr)) return "gated";
  try {
    const currentSlot = (await ctx.chain.rpc.getSlot({ commitment: "confirmed" }).send()) as bigint;
    const ups: StaleUpdate[] = [];
    let limit = BUDGET_CU.hedge;
    for (const u of staleHeldSeries(entry, snap, currentSlot)) {
      if (limit + updateSeriesCu(u.usedSlots) > MAX_TX_CU) break;
      limit += updateSeriesCu(u.usedSlots);
      ups.push(u);
    }
    const ixs: Instruction[] = [
      setComputeUnitLimitIx(limit),
      ...(await Promise.all(ups.map((u) => updateSeriesIx(u.market, u.series, snap.protocol.phoenix)))),
      await hedgeIx(snap.protocol, marketAddr),
    ];
    const o = opts ?? (await sendOptions(ctx, snap.protocol));
    const sim = await ctx.chain.simulate(ixs, ctx.keeper.address, o);
    if (!sim.ok) {
      if (sim.errorName === "HedgeBandNotExceeded") return "band";
      throw new Error(`hedge simulation failed: ${sim.errorName ?? sim.error}`);
    }
    await ctx.chain.send(ixs, ctx.keeper, o);
    return "sent";
  } catch (e) {
    if (isBandRefusal(e)) return "band";
    throw e;
  } finally {
    ctx.hedgeGate.release(marketAddr);
  }
}

export const hedgeJob = (intervalMs: number): Job => ({
  name: "hedge",
  intervalMs,
  enabled: true,
  async run(ctx) {
    const snap = await ctx.state.refresh(2_000);
    const opts = await sendOptions(ctx, snap.protocol);
    const n = { sent: 0, band: 0, gated: 0, idle: 0, failed: 0 };
    for (const m of snap.protocol.markets) {
      try {
        n[await hedgeMarket(ctx, m.address, opts)]++;
      } catch (e) {
        n.failed++;
        ctx.log(`[hedge] ${marketSymbol(m.market)}: ${(e as Error).message}`);
      }
    }
    return `sent ${n.sent}, in band ${n.band}, idle ${n.idle}, gated ${n.gated}, failed ${n.failed}`;
  },
});

/**
 * Re-read every recorded hedge from Phoenix (a liquidation can shrink it between hedges; `refresh_nav`'s
 * stress test trusts the recorded figure, so this runs every minute). A market whose recorded hedge is 0
 * is skipped: only `hedge` opens a position there, and it records what it opened. A `hedge` also records
 * the position after its own fill, so no sync is needed after one.
 */
export const syncHedgeJob = (intervalMs: number): Job => ({
  name: "sync_hedge",
  intervalMs,
  enabled: true,
  async run(ctx) {
    const snap = await ctx.state.refresh(2_000);
    const hedged = snap.protocol.markets.filter((m) => m.market.hedgeBaseLots !== 0n);
    if (hedged.length === 0) return `no recorded hedge, ${snap.protocol.markets.length} flat markets skipped`;
    const opts = await sendOptions(ctx, snap.protocol);
    let ok = 0;
    let failed = 0;
    for (const m of hedged) {
      try {
        await ctx.chain.send((await syncHedgeTx(snap.protocol, m.address)) as Instruction[], ctx.keeper, opts);
        ok++;
      } catch (e) {
        failed++;
        ctx.log(`[sync_hedge] ${marketSymbol(m.market)}: ${(e as Error).message}`);
      }
    }
    const flat = snap.protocol.markets.length - hedged.length;
    return `synced ${ok}/${hedged.length}${flat ? `, ${flat} flat skipped` : ""}${failed ? `, ${failed} failed` : ""}`;
  },
});

// --------------------------------------------------------------- collateral

export const collateralJob = (intervalMs: number): Job => ({
  name: "move_collateral",
  intervalMs,
  enabled: true,
  async run(ctx) {
    const snap = await ctx.state.refresh(2_000);
    const p = snap.protocol;
    const acc = await hedgerTokenAccounts(p);
    const wanted = new Set<number>([0, ...p.markets.map((m) => m.market.isolatedSub).filter((s) => s !== 0)]);
    const { states, errors } = await ctx.rest.traderStates(acc.hedger);
    const subs = states.filter((s) => wanted.has(s.sub));
    if (!subs.some((s) => s.sub === 0)) return `no margin data for the cross account (margin errors on ${errors.join(",") || "none"}), skipped`;

    const nowSecs = Math.floor(Date.now() / 1000);
    const horizon = snap.series.filter((s) => s.series.status !== 2 && Number(s.series.expiryTs) <= nowSecs + 86_400);
    const marks = new Map<string, bigint>();
    for (const m of p.markets) {
      if (!horizon.some((s) => s.series.market === m.address)) continue;
      try {
        marks.set(m.address, await ctx.rest.markFp(marketSymbol(m.market)));
      } catch (e) {
        ctx.log(`[move_collateral] mark ${marketSymbol(m.market)}: ${(e as Error).message}; using cached liability`);
      }
    }
    const decision = decideCollateral({
      vaultUsdc: await tokenBalance(ctx.chain, p.vault.usdc),
      pendingPayouts: p.vault.pendingPayouts,
      intrinsicUsdc: expectedPayouts24h(snap.series, marks, nowSecs),
      pendingPhoenixWithdraw: p.vault.pendingPhoenixWithdrawUsdc,
      subs,
    });
    for (const n of decision.notes) ctx.log(`[move_collateral] ${n}`);
    const opts = decision.moves.length ? await sendOptions(ctx, p) : {};
    let done = 0;
    for (const m of decision.moves) {
      try {
        const ixs = await moveCollateralTx({ signer: ctx.keeper, protocol: p, amount: m.amount, toPhoenix: m.toPhoenix, sub: m.sub });
        const res = await ctx.chain.send(ixs as Instruction[], ctx.keeper, opts);
        done++;
        ctx.log(`[move_collateral] ${m.toPhoenix ? "to" : "from"} Phoenix sub ${m.sub} ${m.amount} (${m.reason}) ${res.signature}`);
      } catch (e) {
        ctx.log(`[move_collateral] ${m.reason} sub ${m.sub} ${m.amount}: ${(e as Error).message}`);
      }
    }
    if (done > 0) await ctx.state.refresh(0);
    // the old top-up records (kv "collateral.topups") are ignored; the policy needs no state
    const warn = decision.warnings.map((w) => `; WARNING ${w}`).join("");
    for (const w of decision.warnings) ctx.log(`[move_collateral] WARNING ${w}`);
    return `idle ${decision.idleUsdc}/${decision.needIdleUsdc}, moves ${done}/${decision.moves.length}${warn}`;
  },
});

export const sweepJob = (intervalMs: number): Job => ({
  name: "sweep_collateral",
  intervalMs,
  enabled: true,
  async run(ctx) {
    const snap = await ctx.state.refresh(2_000);
    const acc = await hedgerTokenAccounts(snap.protocol);
    const [collateral, usdc] = await Promise.all([tokenBalance(ctx.chain, acc.collateral), tokenBalance(ctx.chain, acc.usdc)]);
    if (collateral === 0n && usdc === 0n) return "nothing to sweep";
    const res = await ctx.chain.send((await sweepCollateralTx(snap.protocol)) as Instruction[], ctx.keeper, await sendOptions(ctx, snap.protocol));
    return `swept collateral ${collateral}, usdc ${usdc} ${res.signature}`;
  },
});

// --------------------------------------------------------------- settlement

/** Refresh the cluster-clock offset from a recent block time (coarse: one-second resolution). */
async function refreshClock(ctx: JobContext): Promise<void> {
  const local = Date.now();
  if (!ctx.clock.stale(local)) return;
  try {
    const slot = (await ctx.chain.rpc.getSlot({ commitment: "confirmed" }).send()) as bigint;
    const t = await ctx.chain.rpc.getBlockTime(slot - 4n).send();
    if (t !== null) ctx.clock.update(Number(t) * 1000 + 4 * 400 + 500, local);
  } catch (e) {
    ctx.log(`[settle] clock: ${(e as Error).message}`);
  }
}

/** After a finalize (ours or someone else's): rebuild the live sets and ALT, then hedge the market. */
async function afterFinalize(ctx: JobContext, marketAddr: Address): Promise<void> {
  const snap = await ctx.state.refresh(0);
  const opts = await sendOptions(ctx, snap.protocol, true);
  if (ctx.cfg.network === "devnet") return; // the devnet vault is not hedged
  try {
    await hedgeMarket(ctx, marketAddr, opts);
  } catch (e) {
    ctx.log(`[settle] post-finalize hedge: ${(e as Error).message}`);
  }
}

/**
 * The mark slot `record_sample` would see for a market now: Phoenix's on mainnet, the devnet slot the relay
 * wrote the mirror entry at on devnet (0 when there is none).
 */
async function currentMarkSlot(ctx: JobContext, snap: Snapshot, assetIndex: number): Promise<bigint> {
  if (ctx.cfg.network === "devnet") {
    return mirrorEntryOf(await fetchMarkMirror(ctx.chain.rpc, MARK_MIRROR_ADDRESS), assetIndex)?.postedSlot ?? 0n;
  }
  const r = await ctx.chain.rpc
    .getAccountInfo(snap.protocol.phoenix.perpAssetMap, { encoding: "base64", commitment: "confirmed", dataSlice: markSlotSlice(assetIndex) })
    .send();
  return r.value ? parseMarkSlot(Uint8Array.from(Buffer.from(r.value.data[0], "base64"))) : 0n;
}

export const settleJob = (intervalMs: number): Job => ({
  name: "settle",
  intervalMs,
  enabled: true,
  async run(ctx) {
    const local = Date.now();
    const snap = await ctx.state.refresh(10_000);
    const soon = Math.floor(local / 1000) + 5;
    const candidates = snap.series.filter((s) => s.series.status !== 2 && Number(s.series.expiryTs) <= soon);
    // a series we were watching that left the live set (or turned settled) was finalized by someone else, or by us
    // between ticks: rebuild and hedge once
    const current = new Set<string>(candidates.map((c) => c.address));
    for (const [seriesAddr, marketAddr] of ctx.settle.watched()) {
      if (current.has(seriesAddr)) continue;
      ctx.settle.unwatch(seriesAddr);
      if (ctx.settle.takeHousekeeping(seriesAddr)) await afterFinalize(ctx, marketAddr as Address);
    }
    for (const c of candidates) ctx.settle.watch(c.address, c.series.market);
    if (candidates.length === 0) return "idle";
    // record_sample is refused while paused; an empty series needs no sample, so it still finalizes
    const paused = snap.protocol.config.paused;
    await refreshClock(ctx);
    const now = ctx.clock.now(local);
    const fresh = await ctx.chain.loadSeries(candidates.map((c) => c.address));
    const slot = (await ctx.chain.rpc.getSlot({ commitment: "confirmed" }).send()) as bigint;
    const out: string[] = [];
    for (const { address, series } of fresh) {
      const entry = snap.protocol.markets.find((m) => m.address === series.market);
      if (!entry) continue;
      const tag = `${marketSymbol(entry.market)}@${series.expiryTs}`;
      // no open quantity: finalized right after the expiry, never sampled
      const empty = seriesIsEmpty(series);
      const plan = planSettlement(
        {
          expiryTs: Number(series.expiryTs), status: series.status, sampleCount: series.sampleCount,
          lastSampleBucket: Number(series.lastSampleBucket), lastSampleMarkSlot: series.lastSampleMarkSlot, empty,
        },
        now,
      );
      // while paused only empty series move: they need no sample (finalize itself is not paused)
      if (paused && !empty) {
        out.push(`${tag} paused: waits for unpause (sampling is refused)`);
        continue;
      }
      try {
        if (plan.kind === "sample") {
          const markSlot = await currentMarkSlot(ctx, snap, entry.market.assetIndex);
          const gate = markGate({
            markSlot, currentSlot: slot, markFreshSlots: snap.protocol.config.markFreshSlots,
            sampleCount: series.sampleCount, lastSampleMarkSlot: series.lastSampleMarkSlot,
          });
          if (!gate.ok) {
            out.push(`${tag} mark ${gate.reason}`);
          } else if (ctx.settle.isBusy(address)) {
            out.push(`${tag} previous send still in flight`);
          } else if (!ctx.settle.tryAttempt(address, plan.bucket)) {
            out.push(`${tag} bucket ${plan.bucket} retries used`);
          } else {
            // fire and confirm in the background: the tick stays free for the rest of the accept window
            const bucket = plan.bucket;
            const late = plan.late;
            const phoenix = snap.protocol.phoenix;
            ctx.settle.runInBackground(address, async () => {
              try {
                const ixs = await recordSampleTx({ sampler: ctx.keeper, market: series.market, series: address, phoenix });
                const res = await ctx.chain.send(ixs as Instruction[], ctx.keeper);
                ctx.log(`[settle] ${tag} sampled bucket ${bucket}${late ? " (late)" : ""} ${res.signature}`);
              } catch (e) {
                const code = extractCustomErrorCode(e);
                if (code !== undefined && errorNameFromCode(code) === "SampleTooSoon") ctx.settle.refund(address, bucket);
                else ctx.noteFailure?.("settle", `${tag} sample bucket ${bucket}: ${(e as Error).message}`);
                ctx.log(`[settle] ${tag} sample bucket ${bucket}: ${(e as Error).message}`);
              }
            });
            out.push(`${tag} sampling bucket ${plan.bucket}${plan.late ? " (late)" : ""}`);
          }
        } else if (plan.kind === "finalize") {
          let finalized = false;
          try {
            const res = await ctx.chain.send((await finalizeSettlementTx({ market: series.market, series: address })) as Instruction[], ctx.keeper);
            finalized = true;
            out.push(`${tag} finalized ${res.signature}`);
          } catch (e) {
            const code = extractCustomErrorCode(e);
            if (code !== undefined && errorNameFromCode(code) === "AlreadySettled") finalized = true;
            else throw e;
          }
          if (finalized && ctx.settle.takeHousekeeping(address)) await afterFinalize(ctx, series.market);
        } else if (plan.kind === "done") {
          if (ctx.settle.takeHousekeeping(address)) await afterFinalize(ctx, series.market);
        }
        // keep the expired series' cache warm so refresh_nav and hedge do not stall on it (never ahead of a sample);
        // an empty series' cache is never read
        if (!empty && (plan.kind === "sample" || plan.kind === "wait") && Number(slot - series.cacheSlot) > 75 && ctx.settle.dueForUpdate(address, local)) {
          const ix = await updateSeriesIx(series.market, address, snap.protocol.phoenix);
          await ctx.chain.send([setComputeUnitLimitIx(updateSeriesCu(series.slots.filter((x) => x.used).length)), ix], ctx.keeper);
        }
      } catch (e) {
        out.push(`${tag} ${plan.kind} failed: ${(e as Error).message}`);
        ctx.log(`[settle] ${tag} ${plan.kind}: ${(e as Error).message}`);
      }
    }
    return out.length ? out.join("; ") : `${fresh.length} expired, waiting`;
  },
});
