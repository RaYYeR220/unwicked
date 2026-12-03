/**
 * Job framework and the jobs themselves. Each job is an independent loop that
 * never overlaps itself and never takes the process down: errors are counted and
 * logged. The hedge, collateral and settlement jobs live in `ops-jobs.ts`.
 */
import type { Address, Instruction, TransactionSigner } from "@solana/kit";
import {
  MAX_STRIKE_SLOTS,
  allLiveSeries,
  liveSeriesOf,
  marketSymbol,
  packUpdateBatches,
  refreshNavIx,
  seriesIsEmpty,
  setComputeUnitLimitIx,
  updateSeriesCu,
  updateSeriesIx,
} from "@unwicked/sdk";
import type { LookupTableManager } from "./alt.js";
import type { Chain } from "./chain.js";
import type { KeeperConfig } from "./config.js";
import { type EventsFile, earningsFromMetadata, type Earnings } from "./events.js";
import type { PhoenixRest } from "./collateral.js";
import { KEEPER_CU, createSeriesIx, setRiskParamsIx } from "./ix.js";
import { type OracleSource, decideRiskParams, realisedVolAnnualised, volSource } from "./oracle.js";
import { type HedgeGate, collateralJob, hedgeJob, settleJob, sweepJob, syncHedgeJob } from "./ops-jobs.js";
import type { ClockSkew, SettleTracker } from "./settlement.js";
import { planSeries, type MarketState } from "./scheduler.js";
import type { KeeperState, OracleStatus, Snapshot } from "./state.js";
import type { Store } from "./store.js";

export interface JobContext {
  cfg: KeeperConfig;
  chain: Chain;
  state: KeeperState;
  store: Store;
  keeper: TransactionSigner;
  riskAuthority: TransactionSigner;
  lut: LookupTableManager;
  oracle: OracleSource;
  events: EventsFile;
  /** Phoenix REST reads (hedger margin, marks) for the collateral policy. */
  rest: PhoenixRest;
  hedgeGate: HedgeGate;
  /** Cluster-clock offset for the settlement bucket timing. */
  clock: ClockSkew;
  settle: SettleTracker;
  /** Count a failure that happened after the job's run returned (background sends) in the job's health status. */
  noteFailure?: (job: string, message: string) => void;
  log: (msg: string) => void;
}

export interface Job {
  name: string;
  intervalMs: number;
  enabled: boolean;
  /** Start the next run `intervalMs` after the previous one STARTED (not finished), so a slow pass does not stretch the cadence. */
  fixedRate?: boolean;
  /** Why a job is off (shown by /health). */
  disabledReason?: string;
  run(ctx: JobContext): Promise<string | void>;
}

export interface JobStatus {
  name: string;
  enabled: boolean;
  disabledReason?: string;
  intervalMs: number;
  runs: number;
  failures: number;
  lastRunAt?: number;
  lastOk?: boolean;
  lastMessage?: string;
}

export class JobRunner {
  private timers = new Map<string, NodeJS.Timeout>();
  private stats = new Map<string, JobStatus>();
  private stopped = false;

  constructor(private readonly jobs: Job[], private readonly ctx: JobContext) {
    for (const j of jobs) {
      this.stats.set(j.name, {
        name: j.name, enabled: j.enabled, disabledReason: j.disabledReason, intervalMs: j.intervalMs, runs: 0, failures: 0,
      });
    }
  }

  /** Run one job now (also what the loop calls). Never throws. */
  async runOnce(job: Job): Promise<void> {
    const s = this.stats.get(job.name)!;
    s.runs++;
    s.lastRunAt = Date.now();
    try {
      s.lastMessage = (await job.run(this.ctx)) ?? "ok";
      s.lastOk = true;
    } catch (e) {
      s.failures++;
      s.lastOk = false;
      s.lastMessage = (e as Error).message;
      this.ctx.log(`[${job.name}] ${(e as Error).message}`);
    }
  }

  /** Record a failure outside a run (a background send) in `/health`. */
  noteFailure(name: string, message: string): void {
    const s = this.stats.get(name);
    if (!s) return;
    s.failures++;
    s.lastOk = false;
    s.lastMessage = message;
  }

  start(): void {
    for (const job of this.jobs) {
      if (!job.enabled) continue;
      const tick = async () => {
        if (this.stopped) return;
        const started = Date.now();
        await this.runOnce(job);
        const wait = job.fixedRate ? Math.max(0, job.intervalMs - (Date.now() - started)) : job.intervalMs;
        if (!this.stopped) this.timers.set(job.name, setTimeout(tick, wait));
      };
      // stagger starts so the first tick does not fire everything at once
      this.timers.set(job.name, setTimeout(tick, 500 + Math.floor(Math.random() * 3_000)));
    }
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
  }

  status(): JobStatus[] {
    return [...this.stats.values()];
  }
}

// ---------------------------------------------------------------- oracle

export const oracleJob = (intervalMs: number): Job => ({
  name: "oracle",
  intervalMs,
  enabled: true,
  async run(ctx) {
    const snap = await ctx.state.refresh(0);
    const now = Date.now();
    let nPushed = 0;
    let skipped = 0;
    let failed = 0;
    for (const { address, market } of snap.protocol.markets) {
      const symbol = marketSymbol(market);
      const prev = ctx.state.oracle.get(symbol);
      // `signature` belongs to the row's own push: skipped and failed rows carry none. The last successful
      // push (with its signature) is kept in `push`/`pushAt`/`pushSignature` across cycles.
      const status = (result: string, detail: string, extra: Partial<OracleStatus> = {}) => {
        const isPush = result === "pushed";
        ctx.state.oracle.set(symbol, {
          at: now, result, detail, push: prev?.push, pushAt: prev?.pushAt, pushSignature: prev?.pushSignature, ...extra,
          ...(isPush ? { pushAt: now, pushSignature: extra.signature } : {}),
        });
      };
      try {
        const closes = await ctx.oracle.hourlyCloses(symbol, now).catch(() => []);
        const realised = closes.length >= 2 ? realisedVolAnnualised(closes) : undefined;
        const iv = await ctx.oracle.atmIv(symbol, now).catch(() => undefined);
        // a NaN or non-positive IV is no IV: label the source by what the decision can actually use
        const source = volSource(iv);
        const fundingPpm = await ctx.oracle.fundingPpm(symbol, now).catch(() => undefined);
        const d = decideRiskParams({
          symbol, market, nowSecs: Math.floor(now / 1000), realised, candles: closes.length, iv, fundingPpm,
          freshSecs: Math.min(3_600, Number(snap.protocol.config.paramsStaleSecs) / 3),
        });
        if ("skip" in d) {
          skipped++;
          status("skipped", d.skip, { source });
          continue;
        }
        const ix = await setRiskParamsIx(ctx.riskAuthority, address, {
          sigmaAtmPpm: d.push.sigmaAtmPpm, skewPutPpm: d.push.skewPutPpm, skewCallPpm: d.push.skewCallPpm,
          spreadBps: d.push.spreadBps, minFeeBps: d.push.minFeeBps, fundingPpmPerHour: d.push.fundingPpmPerHour,
        });
        const res = await ctx.chain.send([setComputeUnitLimitIx(KEEPER_CU.setRiskParams), ix], ctx.keeper);
        nPushed++;
        status("pushed", `sigma ${d.push.sigmaAtmPpm} (raw ${d.push.rawSigmaPpm}), iv ${source === "realised+deribit" ? iv : "n/a"}`, { push: d.push, signature: res.signature, source });
      } catch (e) {
        failed++;
        status("error", (e as Error).message);
        ctx.log(`[oracle] ${symbol}: ${(e as Error).message}`);
      }
    }
    await ctx.state.refresh(0);
    return `pushed ${nPushed}, skipped ${skipped}, failed ${failed}`;
  },
});

// ------------------------------------------------------------- scheduler

let earningsCache: { at: number; list: Earnings[] } | undefined;

async function upcomingEarnings(ctx: JobContext, symbols: string[], nowSecs: number): Promise<Earnings[]> {
  if (earningsCache && Date.now() - earningsCache.at < 3_600_000) return earningsCache.list;
  const wanted = symbols.filter((s) => ctx.events.earnings.eventVarPpm[s] !== undefined);
  if (wanted.length === 0) return [];
  const list: Earnings[] = [];
  try {
    const metas = await ctx.oracle.markets();
    for (const m of metas) {
      if (!wanted.includes(m.symbol)) continue;
      list.push(...earningsFromMetadata(m.symbol, m.metadata?.earningsDatesV2 ?? [], ctx.events.earnings, nowSecs));
    }
    earningsCache = { at: Date.now(), list };
  } catch (e) {
    ctx.log(`[scheduler] earnings metadata: ${(e as Error).message}`);
    return earningsCache?.list ?? [];
  }
  return list;
}

export const schedulerJob = (intervalMs: number): Job => ({
  name: "scheduler",
  intervalMs,
  enabled: true,
  async run(ctx) {
    let snap = await ctx.state.refresh(0);
    const now = Math.floor(Date.now() / 1000);
    const bySeries = new Map(snap.series.map((s) => [s.address, s.series]));
    const markets: MarketState[] = snap.protocol.markets.map(({ address, market }) => ({
      symbol: marketSymbol(market),
      address,
      live: liveSeriesOf(market).flatMap((a) => {
        const s = bySeries.get(a);
        return s ? [{ expiryTs: Number(s.expiryTs), kind: s.kind }] : [];
      }),
    }));
    const plan = planSeries({
      now,
      markets,
      events: ctx.events.events,
      earnings: await upcomingEarnings(ctx, markets.map((m) => m.symbol), now),
      totalLive: snap.protocol.config.totalLiveSeries,
    });
    let created = 0;
    for (const p of plan) {
      try {
        const { ix } = await createSeriesIx(ctx.keeper, p.market, snap.protocol.phoenix, {
          expiryTs: p.expiryTs, kind: p.kind, label: p.label, eventTs: p.eventTs, eventVarPpm: p.eventVarPpm,
          saleCutoffSecs: p.saleCutoffSecs,
        });
        const res = await ctx.chain.send([setComputeUnitLimitIx(KEEPER_CU.createSeries), ix], ctx.keeper);
        created++;
        ctx.log(`[scheduler] created ${p.symbol} ${p.tag} exp ${new Date(p.expiryTs * 1000).toISOString()} ${res.signature}`);
      } catch (e) {
        ctx.log(`[scheduler] create ${p.symbol} ${p.tag} failed: ${(e as Error).message}`);
      }
    }
    if (created > 0) {
      snap = await ctx.state.refresh(0);
      await ctx.lut.ensure(snap.protocol); // the new series must be in the table before refresh_nav uses it
    }
    return `planned ${plan.length}, created ${created}`;
  },
});

// ----------------------------------------------------------------- cranks

export interface UpdateItem {
  market: Address;
  series: Address;
  usedSlots: number;
  /** Some strike slot holds an open quantity (`!seriesIsEmpty`): only such series are updated. */
  hasPositions: boolean;
  cacheSlot: bigint;
}

/** Live series with what the update order and the compute limit depend on: positions first, then most slots, then oldest cache. */
export function updateQueue(snap: Snapshot): UpdateItem[] {
  const bySeries = new Map(snap.series.map((s) => [s.address, s.series]));
  return allLiveSeries(snap.protocol.markets)
    .map((l): UpdateItem => {
      const s = bySeries.get(l.series);
      return {
        ...l,
        // series account missing from the snapshot: assume the worst so the limit still fits
        usedSlots: s ? s.slots.filter((x) => x.used).length : MAX_STRIKE_SLOTS,
        hasPositions: s ? !seriesIsEmpty(s) : true,
        cacheSlot: s?.cacheSlot ?? 0n,
      };
    })
    .sort(
      (a, b) =>
        Number(b.hasPositions) - Number(a.hasPositions) ||
        b.usedSlots - a.usedSlots ||
        Number(a.cacheSlot - b.cacheSlot),
    );
}

/**
 * Transactions for one update pass: only series with positions (cheap ones share a transaction, expensive
 * ones go alone). An empty series is never updated: the program counts it as 0 without its cache, and the
 * first buy into it shows up as a position on the next pass.
 */
export function updateBatches(queue: UpdateItem[]): UpdateItem[][] {
  return packUpdateBatches(queue.filter((q) => q.hasPositions));
}

/**
 * The caches of the series with positions must stay inside the program's mark window (50 slots, about 20 s)
 * for deposits and withdrawals, so each is updated once per pass and a pass starts every `intervalMs` (fixed
 * rate). Each transaction is simulated first and sent only if it would succeed; a batch that fails the
 * simulation is retried one series at a time, and a series that still fails is skipped (no fee spent).
 */
export const updateSeriesJob = (intervalMs: number): Job => ({
  name: "update_series",
  intervalMs,
  fixedRate: true,
  enabled: true,
  async run(ctx) {
    const snap = await ctx.state.refresh(0);
    const queue = updateQueue(snap);
    const empty = queue.filter((q) => !q.hasPositions).length;
    let ok = 0;
    let skipped = 0;
    let failed = 0;
    // one transaction per batch so a failing one cannot block the rest; a few at a time
    const batches = updateBatches(queue);
    await Promise.all(
      Array.from({ length: 5 }, async () => {
        for (let b = batches.shift(); b; b = batches.shift()) {
          const tag = b.map((s) => s.series).join(",");
          try {
            const ixs = [
              setComputeUnitLimitIx(b.reduce((a, s) => a + updateSeriesCu(s.usedSlots), 0)),
              ...(await Promise.all(b.map((s) => updateSeriesIx(s.market, s.series, snap.protocol.phoenix)))),
            ];
            const sim = await ctx.chain.simulate(ixs, ctx.keeper.address);
            if (!sim.ok) {
              if (b.length > 1) {
                batches.push(...b.map((s) => [s])); // find the one that fails
              } else {
                skipped++;
                ctx.log(`[update_series] ${tag}: simulation failed (${sim.errorName ?? sim.error}), skipped`);
              }
              continue;
            }
            await ctx.chain.send(ixs, ctx.keeper);
            ok += b.length;
          } catch (e) {
            failed += b.length;
            ctx.log(`[update_series] ${tag}: ${(e as Error).message}`);
          }
        }
      }),
    );
    const held = queue.length - empty;
    return `updated ${ok}/${held} with positions, ${empty} empty left alone${skipped ? `, ${skipped} skipped (simulation)` : ""}${failed ? `, ${failed} failed` : ""}`;
  },
});

export const refreshNavJob = (intervalMs: number): Job => ({
  name: "refresh_nav",
  intervalMs,
  enabled: true,
  async run(ctx) {
    const snap = await ctx.state.refresh(0);
    const t = await ctx.lut.ensure(snap.protocol);
    if (!t.ready) return "waiting for lookup table to cover every live series";
    const ix = await refreshNavIx(snap.protocol);
    const res = await ctx.chain.send([setComputeUnitLimitIx(1_400_000), ix] as Instruction[], ctx.keeper, {
      lookupTables: { [t.table]: t.addresses },
    });
    return `nav refreshed ${res.signature}`;
  },
});

export function buildJobs(cfg: KeeperConfig): Job[] {
  return [
    oracleJob(cfg.intervals.oracleMs),
    schedulerJob(cfg.intervals.schedulerMs),
    updateSeriesJob(cfg.intervals.updateSeriesMs),
    refreshNavJob(cfg.intervals.refreshNavMs),
    hedgeJob(cfg.intervals.hedgeMs),
    syncHedgeJob(cfg.intervals.syncHedgeMs),
    collateralJob(cfg.intervals.collateralMs),
    sweepJob(cfg.intervals.sweepMs),
    settleJob(cfg.intervals.settleMs),
  ];
}
