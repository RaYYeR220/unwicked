/**
 * The keeper's HTTP API answered from the preview world. Shapes mirror services/keeper/src/api.ts
 * field for field, so the app parses exactly what the real keeper serves.
 */
import type { Address } from "@solana/kit";
import {
  ERROR_NAMES,
  Side,
  liveSeriesOf,
  marketSymbol,
  maxLeverage,
  quoteBuy,
  seriesPda,
  seriesLabel,
  strikeAt,
  type Series,
} from "@unwicked/sdk";
import {
  MARKET_DEFS,
  PREVIEW_OWNER,
  type World,
  candlesAt,
  fakeAddress,
  fakeSignature,
  findSeries,
  fp,
  lastSettledDaily,
  markAt,
  marketsAt,
  priceAt,
  rng,
  slotAt,
  world,
} from "./world";

const KIND = ["daily", "weekly", "event"] as const;
const STATUS = ["open", "settling", "settled"] as const;

export const jsonSafe = (_k: string, v: unknown) =>
  typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? undefined : v;

export interface FixtureResponse {
  status: number;
  body: unknown;
}

const ok = (body: unknown): FixtureResponse => ({ status: 200, body });
const err = (status: number, error: string, message: string): FixtureResponse => ({ status, body: { error, message } });

function seriesView(address: Address, s: Series, symbol: string) {
  return {
    address,
    market: s.market,
    symbol,
    kind: KIND[s.kind] ?? s.kind,
    label: seriesLabel(s),
    expiryTs: Number(s.expiryTs),
    eventTs: Number(s.eventTs),
    eventVarPpm: s.eventVarPpm,
    refPrice: s.refPrice,
    saleCutoffSecs: Number(s.saleCutoffSecs),
    status: STATUS[s.status] ?? s.status,
    spacingBps: s.spacingBps,
    usedSlots: s.slots.filter((x) => x.used).map((x) => ({ idx: x.idx, longQty: x.longQty, shortQty: x.shortQty })),
    liabilityUsdc: s.liabilityUsdc,
    stressUpUsdc: s.stressUpUsdc,
    stressDownUsdc: s.stressDownUsdc,
    netDeltaFp: s.netDeltaFp,
    cacheSlot: s.cacheSlot,
  };
}

function oracleRows(w: World, now: number) {
  return MARKET_DEFS.map((d, i) => {
    const r = rng(`oracle:${d.symbol}:${Math.floor(now / 900)}`);
    const at = (Math.floor(now / 900) * 900 + 40 + i * 3) * 1000;
    const iv = d.symbol === "BTC" || d.symbol === "ETH" || d.symbol === "SOL";
    const skipped = d.symbol === "EURUSD" || (d.symbol === "SPY" && r() < 0.5);
    const m = w.markets.find((x) => x.def.symbol === d.symbol)!.market;
    const pushAt = skipped ? at - 900_000 * 2 : at;
    const pushSig = fakeSignature(`oracle:${d.symbol}:${pushAt}`);
    return {
      symbol: d.symbol,
      at,
      result: skipped ? "skipped" : "pushed",
      detail: skipped ? "params under an hour old and unchanged within 1%" : `sigma ${(d.sigma * 100).toFixed(1)}%`,
      source: iv ? "realised+deribit" : "realised",
      push: { sigmaAtmPpm: m.vol.sigmaAtmPpm, skewPutPpm: m.vol.skewPutPpm, skewCallPpm: m.vol.skewCallPpm, fundingPpmPerHour: m.fundingPpmPerHour },
      pushAt,
      signature: skipped ? undefined : pushSig,
      pushSignature: pushSig,
    };
  });
}

interface ActivityRow {
  id: number;
  type: "hedge" | "refusal" | "settle" | "trade";
  name: string;
  signature: string;
  slot: number;
  blockTime: number | null;
  owner?: string;
  series?: string;
  data: Record<string, unknown>;
}

const REFUSALS: { name: (typeof ERROR_NAMES)[number]; ix: string; n: number }[] = [
  { name: "LeverageOutOfBounds", ix: "buy", n: 6 },
  { name: "SlippageExceeded", ix: "buy", n: 3 },
  { name: "InsideSaleCutoff", ix: "buy", n: 2 },
  { name: "BelowMinNotional", ix: "buy", n: 2 },
  { name: "StressCapExceeded", ix: "buy", n: 1 },
  { name: "MarkStale", ix: "close", n: 1 },
];

async function activity(w: World, now: number): Promise<ActivityRow[]> {
  const rows: ActivityRow[] = [];
  let id = 1;
  const push = (r: Omit<ActivityRow, "id" | "slot"> & { blockTime: number }) =>
    rows.push({ ...r, id: id++, slot: slotAt(r.blockTime) });

  // hedges: one market about every 7 minutes, tracking the holders' net delta inside a band
  const step = 420;
  const top = Math.floor(now / step) * step;
  const hedgeLots: Record<string, number> = {};
  const targetLots = (sym: string) => {
    const m = w.markets.find((x) => x.def.symbol === sym)!;
    const delta = w.series.filter((x) => x.symbol === sym).reduce((acc, x) => acc + x.series.netDeltaFp, 0n);
    return Math.round((Number(delta) / 1e12) * 10 ** m.def.baseLotsDecimals);
  };
  for (let k = 40; k >= 0; k--) {
    const t = top - k * step + 11;
    const d = MARKET_DEFS[(Math.floor(t / step) * 7) % MARKET_DEFS.length]!;
    const r = rng(`hedge:${t}`);
    const target = targetLots(d.symbol);
    const before = hedgeLots[d.symbol] ?? Math.round(target * (0.82 + r() * 0.1));
    const after = Math.round(target * (0.97 + r() * 0.05));
    if (after === before) continue;
    hedgeLots[d.symbol] = after;
    const m = w.markets.find((x) => x.def.symbol === d.symbol)!;
    push({
      type: "hedge", name: "Hedged", signature: fakeSignature(`hedge:${t}`), blockTime: t, owner: w.config.keeper,
      data: { market: m.address, before: String(before), after: String(after), target: String(target), mark: fp(priceAt(d.symbol, t, now)).toString(), lots: String(Math.abs(after - before)), reduceOnly: Math.abs(after) < Math.abs(before), slot: String(slotAt(t)) },
    });
  }

  // settlements: yesterday's daily on the crypto markets (3 samples in the first buckets, then finalize)
  const exp = lastSettledDaily(now);
  for (const d of MARKET_DEFS.filter((x) => x.cls === "crypto")) {
    const m = w.markets.find((x) => x.def.symbol === d.symbol)!;
    const [sAddr] = await seriesPda(m.address, exp);
    let sum = 0n;
    for (let b = 0; b < 3; b++) {
      const t = exp + b * 20 + 1;
      const mark = fp(priceAt(d.symbol, exp, now) * (1 + (b - 1) * 0.0002));
      sum += mark;
      push({ type: "settle", name: "SampleRecorded", signature: fakeSignature(`sample:${sAddr}:${b}`), blockTime: t, owner: w.config.keeper, series: sAddr, data: { series: sAddr, mark: mark.toString(), markSlot: String(slotAt(t) - 1), samples: b + 1, bucket: String(b), ts: String(t) } });
    }
    const t = exp + 302;
    push({ type: "settle", name: "Settled", signature: fakeSignature(`settled:${sAddr}`), blockTime: t, owner: w.config.keeper, series: sAddr, data: { series: sAddr, settlePrice: (sum / 3n).toString(), samples: 3, totalPayout: String(Math.round(1_000_000 * (300 + rng(sAddr)() * 4_000))) } });
  }

  // an unused series closes at its expiry without sampling (see world.ts: yesterday's SPY daily)
  {
    const m = w.markets.find((x) => x.def.symbol === "SPY");
    if (m) {
      const [sAddr] = await seriesPda(m.address, exp);
      push({ type: "settle", name: "Settled", signature: fakeSignature(`settled:${sAddr}`), blockTime: exp + 2, owner: w.config.keeper, series: sAddr, data: { series: sAddr, settlePrice: "0", samples: 0, totalPayout: "0" } });
    }
  }

  // trades: other holders plus the preview wallet's fills
  for (let k = 0; k < 18; k++) {
    const t = now - 600 - k * 1_390;
    const r = rng(`trade:${Math.floor(t / 60)}`);
    const s = w.series[Math.floor(r() * w.series.length)]!;
    const used = s.series.slots.filter((x) => x.used);
    const slot = used[Math.floor(r() * used.length)];
    if (!slot) continue;
    const side = slot.longQty >= slot.shortQty ? Side.Long : Side.Short;
    const qty = BigInt(Math.round(r() * 4_000_000)) + 50_000n;
    const mark = fp(priceAt(s.symbol, t, now));
    const value = (qty * mark) / 100_000_000_000_000n / 6n + 2_000_000n;
    const closing = r() < 0.25;
    push({
      type: "trade", name: closing ? "Closed" : "Bought", signature: fakeSignature(`trade:${t}`), blockTime: t,
      owner: fakeAddress(`holder:${Math.floor(r() * 40)}`), series: s.address,
      data: { series: s.address, idx: slot.idx, side, qty: qty.toString(), [closing ? "proceeds" : "cost"]: value.toString(), model: value.toString(), mark: mark.toString() },
    });
  }
  for (const p of w.positions) {
    push({
      type: "trade", name: "Bought", signature: p.fill.signature, blockTime: p.fill.openedAt, owner: PREVIEW_OWNER, series: p.series,
      data: { series: p.series, idx: p.strikeIdx, side: p.side, qty: p.qty.toString(), cost: p.fill.costUsdc.toString(), model: p.fill.costUsdc.toString(), mark: p.fill.entryMark.toString() },
    });
  }

  // refusals, spread over the last two days
  let j = 0;
  for (const f of REFUSALS) {
    for (let i = 0; i < f.n; i++, j++) {
      const t = now - 900 - j * 9_377;
      push({
        type: "refusal", name: f.name, signature: fakeSignature(`refusal:${f.name}:${i}`), blockTime: t,
        owner: j % 3 === 0 ? fakeAddress("demo-wallet") : fakeAddress(`holder:${j}`),
        data: { errorCode: 6000 + ERROR_NAMES.indexOf(f.name), instruction: f.ix, detail: null },
      });
    }
  }
  return rows.sort((a, b) => b.slot - a.slot || b.id - a.id);
}

function refusalCounts() {
  return REFUSALS.map((r) => ({ errorName: r.name, count: r.n })).sort((a, b) => b.count - a.count);
}

async function demoTry(w: World, now: number, body: { market?: unknown; side?: unknown; leverage?: unknown } | null): Promise<FixtureResponse> {
  if (!body || typeof body.market !== "string" || (body.side !== "long" && body.side !== "short") || typeof body.leverage !== "number") {
    return err(400, "BadRequest", "expected {market: string, side: 'long'|'short', leverage: number}");
  }
  const symbol = body.market.toUpperCase();
  const m = marketsAt(w, now).find((x) => x.def.symbol === symbol);
  if (!m) return err(404, "UnknownMarket", `unknown market ${symbol}`);
  const open = w.series
    .filter((s) => s.symbol === symbol && now < Number(s.series.expiryTs - s.series.saleCutoffSecs) - 90)
    .sort((a, b) => a.series.kind - b.series.kind || Number(a.series.expiryTs - b.series.expiryTs));
  const s = open[0];
  if (!s) return err(503, "NoOpenSeries", `no open series on ${symbol} right now`);
  const side = body.side === "long" ? Side.Long : Side.Short;
  const lev = Math.min(body.leverage, maxLeverage(s.series.kind, m.market.maxLev));
  const q = quoteBuy({ config: w.config, market: m.market, series: s.series, mark: fp(markAt(symbol, now)), now: BigInt(now), side, leverage: lev, marginUsdc: 2_000_000n, strict: false });
  const sig = fakeSignature(`demo:${now}:${symbol}:${body.side}`);
  return ok({
    signatures: [sig], explorer: [`https://explorer.solana.com/tx/${sig}`], market: symbol, side: body.side, series: s.address,
    strikeIdx: q.strikeIdx, floorPrice: q.floorPrice.toString(), qty: q.qty.toString(), costUsdc: q.costUsdc.toString(), marginUsdc: "2000000",
    usedExistingSlot: q.opensNewSlot ? true : undefined,
  });
}

/** Answer one keeper request. `path` is the part after /fixture. */
export async function handleKeeper(method: string, path: string[], body: unknown, now: number, query: URLSearchParams = new URLSearchParams()): Promise<FixtureResponse> {
  const w = await world(now);
  const [a, b, c, d, e] = path;
  if (method === "GET") {
    if (a === "health") {
      const jobs = ["oracle", "scheduler", "update_series", "refresh_nav", "hedge", "sync_hedge", "move_collateral", "sweep_collateral", "settle"];
      return ok({ ok: true, snapshotAgeMs: 1_400 + (now % 7) * 300, jobs: jobs.map((name, i) => ({ name, enabled: true, intervalMs: [900_000, 60_000, 20_000, 45_000, 20_000, 60_000, 60_000, 300_000, 1_000][i], runs: 400 + i * 37, failures: i === 4 ? 2 : 0, lastRunAt: (now - 5) * 1000, lastOk: true })) });
    }
    if (a === "markets") {
      const oracle = new Map(oracleRows(w, now).map((o) => [o.symbol, o]));
      return ok(marketsAt(w, now).map(({ address, def, market }) => ({
        symbol: def.symbol, address, assetClass: def.cls, maxLev: market.maxLev, spacingBps: market.spacingBps,
        vol: market.vol, sigmaMinPpm: market.sigmaMinPpm, sigmaMaxPpm: market.sigmaMaxPpm, spreadBps: market.spreadBps,
        minFeeBps: market.minFeeBps, fundingPpmPerHour: market.fundingPpmPerHour, paramsTs: Number(market.paramsTs),
        maxOpenNotionalUsdc: market.maxOpenNotionalUsdc, openNotionalUsdc: market.openNotionalUsdc,
        liveSeries: liveSeriesOf(market), oracle: oracle.get(def.symbol) ?? null,
      })));
    }
    if (a === "oracle") {
      return ok(oracleRows(w, now).map((o) => ({
        symbol: o.symbol, at: o.at, result: o.result, source: o.source, reason: o.result === "pushed" ? null : o.detail,
        detail: o.detail, signature: o.signature ?? null,
        lastPush: { at: o.pushAt, signature: o.pushSignature, ...o.push },
      })));
    }
    if (a === "series") return ok(w.series.map((s) => seriesView(s.address, s.series, s.symbol)));
    if (a === "vault") {
      const v = w.vault;
      return ok({
        navUsdc: v.navUsdc, navSlot: v.navSlot, pendingPayouts: v.pendingPayouts, stressLossUsdc: v.stressLossUsdc,
        shareMint: v.shareMint, usdc: v.usdc, paused: w.config.paused, liveSeries: w.config.totalLiveSeries,
        markets: w.config.marketCount, refusals: refusalCounts(),
      });
    }
    if (a === "positions" && b) {
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(b)) return err(400, "bad_owner", "bad owner");
      if (b !== PREVIEW_OWNER) return ok([]);
      const symbolOf = new Map(w.markets.map((m) => [m.address as string, marketSymbol(m.market)]));
      return ok(w.positions.map((p) => {
        const live = w.series.find((s) => s.address === p.series);
        return {
          series: p.series, strikeIdx: p.strikeIdx, qty: p.qty.toString(), side: p.side === Side.Long ? "long" : "short",
          symbol: live ? symbolOf.get(live.marketAddress) : undefined,
          expiryTs: live ? Number(live.series.expiryTs) : undefined,
          status: live ? STATUS[live.series.status] : undefined,
          strike: live ? strikeAt(live.series.refPrice, p.strikeIdx, live.series.spacingBps) : undefined,
        };
      }));
    }
    if (a === "activity") {
      const t = query.get("type");
      if (t !== null && !["hedge", "refusal", "settle", "trade"].includes(t)) {
        return { status: 400, body: { error: "bad_type", allowed: ["hedge", "refusal", "settle", "trade"] } };
      }
      const limit = Math.min(200, Math.max(1, Number(query.get("limit") ?? 50) || 50));
      return ok((await activity(w, now)).filter((r) => !t || r.type === t).slice(0, limit));
    }
    if (a === "api" && b === "meta" && c) {
      const p = w.positions.find((x) => x.mint === c);
      const s = p ? findSeries(w, p.series) : undefined;
      if (!p || !s) return err(404, "unknown_mint", "unknown mint");
      const long = p.side === Side.Long;
      return ok({ name: `${s.symbol} ${long ? "floor" : "ceiling"}`, symbol: `UW-${s.symbol}-${long ? "F" : "C"}` });
    }
    if (a === "phoenix" && b === "v1" && c === "market" && d && e === "mark-price") {
      const sym = d.toUpperCase();
      if (!MARKET_DEFS.some((x) => x.symbol === sym)) return err(404, "not_found", "unknown market");
      return ok({ slot: slotAt(now), slotIndex: now % 800, symbol: sym, markPrice: { price: markAt(sym, now), slot: slotAt(now) } });
    }
    if (a === "phoenix" && b === "v1" && c === "candles" && d) {
      const sym = d.toUpperCase();
      if (!MARKET_DEFS.some((x) => x.symbol === sym)) return err(404, "not_found", "unknown market");
      return ok(candlesAt(sym, now));
    }
  }
  if (method === "POST" && a === "demo") {
    if (b === "try") return demoTry(w, now, body as Record<string, unknown> | null);
    if (b === "try-refused") {
      const bd = body as { market?: unknown } | null;
      if (!bd || typeof bd.market !== "string") return err(400, "BadRequest", "expected {market: string}");
      const sig = fakeSignature(`refused:${now}:${bd.market}`);
      return ok({ signature: sig, explorer: `https://explorer.solana.com/tx/${sig}`, expected: "LeverageOutOfBounds", errorName: "LeverageOutOfBounds", errorCode: 6006, leverageTried: 21, refusedAsExpected: true });
    }
  }
  return err(404, "not_found", `no fixture for ${method} /${path.join("/")}`);
}
