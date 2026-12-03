/**
 * Series calendar. Pure planning (`planSeries`) plus the time helpers; the
 * `SchedulerService` in cranks wiring sends the create_series transactions.
 *
 * Calendar (UTC):
 *  - daily:   next 21:00 at least ~1h out (the program wants expiry >= now + 3600).
 *             Equities, commodities and fx skip Saturday/Sunday expiries: those
 *             markets are shut, the weekend series covers them.
 *  - weekly:  first Friday 21:00 at least 48h out, so it never shares an expiry
 *             with the daily (series PDAs are keyed by market + expiry).
 *  - weekend: Fri 21:00 -> Mon 15:00, created once Friday 21:00 has passed.
 *  - event:   from events.json (+ Phoenix earningsDates) when within 14 days.
 * Nothing is retired here: settlement frees slots (part B).
 */
import type { Address } from "@solana/kit";
import type { Earnings, EventDef } from "./events.js";
import { ASSET_CLASS } from "./oracle.js";

export const KIND_DAILY = 0;
export const KIND_WEEKLY = 1;
export const KIND_EVENT = 2;
export type SeriesTag = "daily" | "weekly" | "event" | "weekend";
/** Creation priority when slots are scarce: daily, weekly, event, weekend. */
export const TAG_PRIORITY: Record<SeriesTag, number> = { daily: 0, weekly: 1, event: 2, weekend: 3 };

export const MAX_LIVE_PER_MARKET = 4;
export const MAX_LIVE_TOTAL = 32;
const MIN_EXPIRY_SECS = 3_600;
const MAX_EXPIRY_SECS = 14 * 86_400;
/** Margin over the program minimum so a tx landing a few seconds late still passes. */
const LEAD_SECS = MIN_EXPIRY_SECS + 120;
const DAY = 86_400;
const SALE_CUTOFF_DAILY = 600;
const SALE_CUTOFF_LONG = 1_800;
const CLOSE_HOUR = 21;
const WEEKEND_END_HOUR = 15;

const utcDow = (secs: number) => new Date(secs * 1000).getUTCDay(); // 0 Sun .. 6 Sat
const dayStart = (secs: number) => secs - (secs % DAY);

/** Next HH:00 UTC strictly after `from`. */
const nextHourOfDay = (from: number, hour: number) => {
  let t = dayStart(from) + hour * 3600;
  if (t <= from) t += DAY;
  return t;
};

/** Next daily 21:00 UTC expiring at least `lead` seconds after `now`. */
export function nextDailyExpiry(now: number, lead = LEAD_SECS): number {
  return nextHourOfDay(now + lead - 1, CLOSE_HOUR);
}

/** Next Friday 21:00 UTC expiring at least `minAhead` seconds after `now` (default 48h). */
export function nextWeeklyExpiry(now: number, minAhead = 2 * DAY): number {
  let t = nextHourOfDay(now + minAhead - 1, CLOSE_HOUR);
  while (utcDow(t) !== 5) t += DAY;
  return t;
}

/** Monday 15:00 UTC expiry of the weekend series, when it is on offer (Fri 21:00 UTC until an hour before the expiry); otherwise undefined. */
export function weekendExpiry(now: number, lead = LEAD_SECS): number | undefined {
  let t = nextHourOfDay(now, WEEKEND_END_HOUR);
  while (utcDow(t) !== 1) t += DAY;
  const fridayClose = t - 66 * 3600; // Mon 15:00 minus 66h = Fri 21:00
  if (now < fridayClose || t - now < lead) return undefined;
  return t;
}

export interface LiveSeriesRef {
  expiryTs: number;
  kind: number;
}

export interface MarketState {
  symbol: string;
  address: Address;
  live: LiveSeriesRef[];
}

export interface PlannedSeries {
  symbol: string;
  market: Address;
  tag: SeriesTag;
  kind: number;
  expiryTs: number;
  eventTs: number;
  eventVarPpm: number;
  saleCutoffSecs: number;
  label: string;
}

function ymd(secs: number): string {
  return new Date(secs * 1000).toISOString().slice(0, 10).replace(/-/g, "");
}

/** On-chain label is 24 bytes. */
export function seriesLabelFor(tag: SeriesTag, expiryTs: number, name?: string): string {
  const base = tag === "daily" ? "D" : tag === "weekly" ? "W" : tag === "weekend" ? "WKND" : `E-${name ?? "EVT"}`;
  const hh = new Date(expiryTs * 1000).toISOString().slice(11, 13);
  const s = `${base}-${ymd(expiryTs)}${tag === "event" ? "T" + hh : ""}`;
  return s.slice(0, 24);
}

export interface PlanInput {
  now: number;
  markets: MarketState[];
  events: EventDef[];
  earnings: Earnings[];
  /** Live series across all markets, as the config counts them. */
  totalLive: number;
  maxPerMarket?: number;
  maxTotal?: number;
}

function candidates(m: MarketState, now: number, events: EventDef[], earnings: Earnings[]): PlannedSeries[] {
  const cls = ASSET_CLASS[m.symbol];
  const out: PlannedSeries[] = [];
  const mk = (tag: SeriesTag, expiryTs: number, extra: Partial<PlannedSeries> = {}): PlannedSeries => ({
    symbol: m.symbol,
    market: m.address,
    tag,
    kind: tag === "daily" ? KIND_DAILY : tag === "event" ? KIND_EVENT : KIND_WEEKLY,
    expiryTs,
    eventTs: 0,
    eventVarPpm: 0,
    saleCutoffSecs: tag === "daily" ? SALE_CUTOFF_DAILY : SALE_CUTOFF_LONG,
    label: seriesLabelFor(tag, expiryTs),
    ...extra,
  });

  let d = nextDailyExpiry(now);
  if (cls !== "crypto") while (utcDow(d) === 6 || utcDow(d) === 0) d += DAY;
  out.push(mk("daily", d));
  out.push(mk("weekly", nextWeeklyExpiry(now)));

  for (const e of events) {
    if (!e.appliesTo.includes(m.symbol)) continue;
    const eventTs = Date.parse(e.tsUtc) / 1000;
    const expiryTs = eventTs + e.expiryOffsetSecs;
    if (eventTs <= now || expiryTs < now + LEAD_SECS || expiryTs > now + MAX_EXPIRY_SECS - 60) continue;
    out.push(mk("event", expiryTs, {
      eventTs,
      eventVarPpm: e.eventVarPpm[m.symbol] ?? 0,
      label: seriesLabelFor("event", expiryTs, e.id.split("-")[0]!.toUpperCase()),
    }));
  }
  for (const e of earnings) {
    if (e.symbol !== m.symbol || e.tsSecs <= now || e.expirySecs < now + LEAD_SECS || e.expirySecs > now + MAX_EXPIRY_SECS - 60) continue;
    out.push(mk("event", e.expirySecs, { eventTs: e.tsSecs, eventVarPpm: e.eventVarPpm, label: seriesLabelFor("event", e.expirySecs, "ERN") }));
  }
  const we = weekendExpiry(now);
  if (we !== undefined) out.push(mk("weekend", we));
  return out;
}

/**
 * Series to create now. Per market: candidates minus those already live (same
 * expiry), one per expiry (highest priority wins), limited by that market's free
 * slots. Then globally by priority until the 32-series cap.
 */
export function planSeries(p: PlanInput): PlannedSeries[] {
  const maxMarket = p.maxPerMarket ?? MAX_LIVE_PER_MARKET;
  const maxTotal = p.maxTotal ?? MAX_LIVE_TOTAL;
  const perMarket: PlannedSeries[][] = [];
  for (const m of p.markets) {
    const liveExpiries = new Set(m.live.map((l) => l.expiryTs));
    const byExpiry = new Map<number, PlannedSeries>();
    for (const c of candidates(m, p.now, p.events, p.earnings)) {
      if (liveExpiries.has(c.expiryTs)) continue;
      const have = byExpiry.get(c.expiryTs);
      if (!have || TAG_PRIORITY[c.tag] < TAG_PRIORITY[have.tag]) byExpiry.set(c.expiryTs, c);
    }
    const free = Math.max(0, maxMarket - m.live.length);
    perMarket.push(
      [...byExpiry.values()]
        .sort((a, b) => TAG_PRIORITY[a.tag] - TAG_PRIORITY[b.tag] || a.expiryTs - b.expiryTs)
        .slice(0, free),
    );
  }
  const all = perMarket.flat().sort((a, b) => TAG_PRIORITY[a.tag] - TAG_PRIORITY[b.tag] || a.expiryTs - b.expiryTs);
  return all.slice(0, Math.max(0, maxTotal - p.totalLive));
}
