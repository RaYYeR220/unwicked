/**
 * Event calendar: types, loader and the small time/variance helpers shared by
 * the scheduler and the derivation script.
 */
import { readFileSync } from "node:fs";

export interface HourlyBar {
  /** Hour start, ms since epoch. */
  t: number;
  open: number;
  close: number;
}

/**
 * `event_var_ppm` for a one-hour move of `move` (a fraction, 0.02 = 2%).
 * total_variance adds `event_var_ppm * 1e6` (FP, 1e12 = 1.0) to sigma^2*T, so the
 * field is the event variance (move^2) in parts per million, with no time scaling.
 */
export function eventVarPpmFromMove(move: number): number {
  return Math.round(move * move * 1_000_000);
}

/** Log returns between consecutive hourly bars (gaps are skipped, not bridged). */
export function hourlyLogReturns(bars: HourlyBar[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const a = bars[i - 1]!;
    const b = bars[i]!;
    if (b.t - a.t !== 3_600_000 || !(a.close > 0) || !(b.close > 0)) continue;
    out.push(Math.log(b.close / a.close));
  }
  return out;
}

/** n-th (1-based) Sunday of a month, as a UTC day-of-month. */
function nthSunday(year: number, month0: number, n: number): number {
  const first = new Date(Date.UTC(year, month0, 1)).getUTCDay();
  return 1 + ((7 - first) % 7) + (n - 1) * 7;
}

/** True when the US is on daylight time at the given UTC instant (2nd Sun Mar 07:00Z .. 1st Sun Nov 06:00Z). */
export function usDstAt(ms: number): boolean {
  const y = new Date(ms).getUTCFullYear();
  const start = Date.UTC(y, 2, nthSunday(y, 2, 2), 7);
  const end = Date.UTC(y, 10, nthSunday(y, 10, 1), 6);
  return ms >= start && ms < end;
}

/** The instant (UTC) of a New York wall-clock time on `date` (YYYY-MM-DD). */
export function newYorkToUtc(date: string, hour: number, minute = 0): Date {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const asEst = Date.UTC(y, m - 1, d, hour + 5, minute);
  return new Date(usDstAt(asEst - 3_600_000) ? asEst - 3_600_000 : asEst);
}

/** FOMC statements are released at 14:00 New York time. */
export const fomcAnnouncementUtc = (date: string): Date => newYorkToUtc(date, 14);

export interface EventDef {
  id: string;
  name: string;
  /** Event instant, ISO 8601 UTC. */
  tsUtc: string;
  /** Series expiry = event + this many seconds. */
  expiryOffsetSecs: number;
  confirmed: boolean;
  source: string;
  /** Symbols the event series is created for. */
  appliesTo: string[];
  /** event_var_ppm per symbol. */
  eventVarPpm: Record<string, number>;
}

export interface EarningsConfig {
  source: string;
  /** event_var_ppm per symbol (average earnings move squared, in ppm). */
  eventVarPpm: Record<string, number>;
  /** Hours added to the earnings instant to set expiry (covers the next regular-session open). */
  expiryOffsetHoursAmc: number;
  expiryOffsetHoursBmo: number;
}

export interface EventsFile {
  version: number;
  events: EventDef[];
  cpi: { status: string; reason: string };
  earnings: EarningsConfig;
  derivation?: unknown;
}

export function parseEvents(raw: string): EventsFile {
  const j = JSON.parse(raw) as EventsFile;
  if (!Array.isArray(j.events)) throw new Error("events.json: missing events[]");
  for (const e of j.events) {
    if (Number.isNaN(Date.parse(e.tsUtc))) throw new Error(`events.json: bad tsUtc in ${e.id}`);
  }
  return j;
}

export const loadEvents = (path: string): EventsFile => parseEvents(readFileSync(path, "utf8"));

export interface Earnings {
  symbol: string;
  /** Release instant, unix seconds. */
  tsSecs: number;
  expirySecs: number;
  eventVarPpm: number;
}

/**
 * Phoenix `metadata.earningsDatesV2` entries ({date, time: "amc"|"bmo"}) to an
 * instant. amc = after the US close (16:00 NY), bmo = before the open (07:00 NY
 * as a conservative release time); expiry lands past the next regular open.
 */
export function earningsFromMetadata(
  symbol: string,
  v2: { date: string; time?: string }[],
  cfg: EarningsConfig,
  nowSecs: number,
  horizonSecs = 14 * 86_400,
): Earnings[] {
  const varPpm = cfg.eventVarPpm[symbol];
  if (varPpm === undefined) return [];
  const out: Earnings[] = [];
  for (const e of v2) {
    const amc = e.time !== "bmo";
    const at = (amc ? newYorkToUtc(e.date, 16) : newYorkToUtc(e.date, 7)).getTime() / 1000;
    const expiry = at + (amc ? cfg.expiryOffsetHoursAmc : cfg.expiryOffsetHoursBmo) * 3600;
    if (at > nowSecs && expiry <= nowSecs + horizonSecs) out.push({ symbol, tsSecs: at, expirySecs: expiry, eventVarPpm: varPpm });
  }
  return out;
}
