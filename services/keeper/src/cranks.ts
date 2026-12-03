/**
 * Job framework and the jobs themselves. Each job is an independent loop that
 * never overlaps itself and never takes the process down: errors are counted and
 * logged. Jobs that need instructions the SDK does not have yet (hedge, collateral
 * moves, settlement) are declared here, disabled, and switch on when a builder is
 * registered with `registerPartBJob`.
 */
import type { Instruction, TransactionSigner } from "@solana/kit";
import {
  allLiveSeries,
  liveSeriesOf,
  marketSymbol,
  refreshNavIx,
  setComputeUnitLimitIx,
  updateSeriesIx,
} from "@unwicked/sdk";
import type { LookupTableManager } from "./alt.js";
import type { Chain } from "./chain.js";
import type { KeeperConfig } from "./config.js";
import { type EventsFile, earningsFromMetadata, type Earnings } from "./events.js";
import { createSeriesIx, setRiskParamsIx } from "./ix.js";
import { type OracleSource, decideRiskParams, realisedVolAnnualised } from "./oracle.js";
import { planSeries, type MarketState } from "./scheduler.js";
import type { KeeperState } from "./state.js";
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
  log: (msg: string) => void;
}

export interface Job {
  name: string;
  intervalMs: number;
  enabled: boolean;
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

  start(): void {
    for (const job of this.jobs) {
      if (!job.enabled) continue;
      const tick = async () => {
        if (this.stopped) return;
        await this.runOnce(job);
        if (!this.stopped) this.timers.set(job.name, setTimeout(tick, job.intervalMs));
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
    let pushed = 0;
    let skipped = 0;
    let failed = 0;
    for (const { address, market } of snap.protocol.markets) {
      const symbol = marketSymbol(market);
      const status = (result: string, detail: string, extra: object = {}) =>
        {
        const prev = ctx.state.oracle.get(symbol);
        const pushed = result === "pushed";
        ctx.state.oracle.set(symbol, {
          at: now, result, detail, push: prev?.push, signature: prev?.signature, pushAt: prev?.pushAt, ...extra,
          ...(pushed ? { pushAt: now } : {}),
        });
      }
      try {
        const closes = await ctx.oracle.hourlyCloses(symbol, now).catch(() => []);
        const realised = closes.length >= 2 ? realisedVolAnnualised(closes) : undefined;
        const iv = await ctx.oracle.atmIv(symbol, now).catch(() => undefined);
        const fundingPpm = await ctx.oracle.fundingPpm(symbol, now).catch(() => undefined);
        const d = decideRiskParams({
          symbol, market, nowSecs: Math.floor(now / 1000), realised, candles: closes.length, iv, fundingPpm,
          freshSecs: Math.min(3_600, Number(snap.protocol.config.paramsStaleSecs) / 3),
        });
        if ("skip" in d) {
          skipped++;
          status("skipped", d.skip, { source: iv !== undefined ? "realised+deribit" : "realised" });
          continue;
        }
        const ix = await setRiskParamsIx(ctx.riskAuthority, address, {
          sigmaAtmPpm: d.push.sigmaAtmPpm, skewPutPpm: d.push.skewPutPpm, skewCallPpm: d.push.skewCallPpm,
          spreadBps: d.push.spreadBps, minFeeBps: d.push.minFeeBps, fundingPpmPerHour: d.push.fundingPpmPerHour,
        });
        const res = await ctx.chain.send([ix], ctx.keeper);
        pushed++;
        status("pushed", `sigma ${d.push.sigmaAtmPpm} (raw ${d.push.rawSigmaPpm}), iv ${iv ?? "n/a"}`, { push: d.push, signature: res.signature, source: iv !== undefined ? "realised+deribit" : "realised" });
      } catch (e) {
        failed++;
        status("error", (e as Error).message);
        ctx.log(`[oracle] ${symbol}: ${(e as Error).message}`);
      }
    }
    await ctx.state.refresh(0);
    return `pushed ${pushed}, skipped ${skipped}, failed ${failed}`;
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
        const res = await ctx.chain.send([ix], ctx.keeper);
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

export const updateSeriesJob = (intervalMs: number): Job => ({
  name: "update_series",
  intervalMs,
  enabled: true,
  async run(ctx) {
    const snap = await ctx.state.refresh(0);
    const live = allLiveSeries(snap.protocol.markets);
    let ok = 0;
    let failed = 0;
    // one transaction per series so a failing one cannot block the rest; a few at a time
    const queue = [...live];
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let s = queue.shift(); s; s = queue.shift()) {
          try {
            const ix = await updateSeriesIx(s.market, s.series, snap.protocol.phoenix);
            await ctx.chain.send([setComputeUnitLimitIx(400_000), ix], ctx.keeper);
            ok++;
          } catch (e) {
            failed++;
            ctx.log(`[update_series] ${s.series}: ${(e as Error).message}`);
          }
        }
      }),
    );
    return `updated ${ok}/${live.length}${failed ? `, ${failed} failed` : ""}`;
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

// ------------------------------------------------------- part B (pluggable)

export const PART_B_JOBS = {
  hedge: { intervalMs: 20_000, note: "hedge every 20 s per market, ignoring HedgeBandNotExceeded" },
  sync_hedge: { intervalMs: 20_000, note: "sync_hedge after a hedge order fills" },
  move_collateral: { intervalMs: 60_000, note: "keep Phoenix margin usage in [30%, 60%] and idle >= next-24h payouts + $20" },
  sweep_collateral: { intervalMs: 300_000, note: "sweep isolated-subaccount collateral" },
  record_sample: { intervalMs: 30_000, note: "settlement samples every 30 s inside the window" },
  finalize_settlement: { intervalMs: 30_000, note: "finalize_settlement once enough samples exist" },
} as const;
export type PartBJobName = keyof typeof PART_B_JOBS;

export type PartBRunner = (ctx: JobContext) => Promise<string | void>;
const partB = new Map<PartBJobName, PartBRunner>();

/** Plug in a job once the SDK has its instruction builder. Call before `buildJobs`. */
export function registerPartBJob(name: PartBJobName, run: PartBRunner): void {
  partB.set(name, run);
}

export function partBJobs(): Job[] {
  return (Object.keys(PART_B_JOBS) as PartBJobName[]).map((name) => {
    const run = partB.get(name);
    return {
      name,
      intervalMs: PART_B_JOBS[name].intervalMs,
      enabled: !!run,
      disabledReason: run ? undefined : `disabled: needs the SDK builder (${PART_B_JOBS[name].note})`,
      run: run ?? (async () => "disabled"),
    };
  });
}

export function buildJobs(cfg: KeeperConfig): Job[] {
  return [
    oracleJob(cfg.intervals.oracleMs),
    schedulerJob(cfg.intervals.schedulerMs),
    updateSeriesJob(cfg.intervals.updateSeriesMs),
    refreshNavJob(cfg.intervals.refreshNavMs),
    ...partBJobs(),
  ];
}
