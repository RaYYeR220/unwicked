/**
 * The landing's thread sample, decoded: every 10x SOL long of the year that a perp closed early and
 * that was back above entry 72 hours later. All counts shown on the page are computed here from the
 * generated data (threads.data.ts), never typed.
 */
import { fmtPct, fmtUtc, utcDow, utcHm } from "../format";
import { RECORDS, SAMPLE } from "./threads.data";

/** Leverage of every position in the sample. */
export const LEVERAGE = 10;
/** Hours each position is held. */
export const HOURS = 72;
/** The protected floor: entry x (1 - 1/L), as % from entry. */
export const FLOOR_PCT = -100 / LEVERAGE;
/** Where the perp is closed: maintenance margin is half the initial margin, so half-way to the floor. */
export const CUT_PCT = FLOOR_PCT / 2;
/** The hero: one real entry, Friday 20 November 2026 15:00 UTC. */
const HERO_AT = Date.UTC(2026, 10, 20, 15);

export interface Thread {
  /** Position in time order, 0-based. */
  k: number;
  /** Entry time, ms since epoch (UTC). */
  at: number;
  /** Entry price. */
  entry: number;
  /** % from entry at the horizon. */
  ret: number;
  /** Lowest low inside the horizon, % from entry. */
  low: number;
  /** The hour (1..72) whose bar the perp was closed in. */
  cutHour: number;
  /** Vertices to draw: hours from entry and % from entry, with the intrabar wick inserted at the cut. */
  h: readonly number[];
  v: readonly number[];
  /** Fractional hour at which the thread crosses the cut level. */
  hc: number;
  hero: boolean;
}

function decode(rec: (typeof RECORDS)[number], k: number): Thread {
  const [hour, entry100, cutHour, low100, deltas] = rec;
  const at = SAMPLE.t0 + hour * 3_600_000;
  const hero = at === HERO_AT;
  const low = low100 / 100;
  const path: number[] = [];
  let acc = 0;
  for (const d of deltas.split(",")) path.push((acc += Number(d)) / 100);
  if (path.length !== HOURS || path.some((x) => !Number.isFinite(x))) throw new Error(`thread ${k}: bad path`);

  const prev = cutHour === 1 ? 0 : path[cutHour - 2]!;
  const close = path[cutHour - 1]!;
  const h = [0];
  const v = [0];
  let hc: number | undefined;
  for (let i = 1; i <= HOURS; i++) {
    if (i === cutHour && close > CUT_PCT) {
      // the cut happened on an intrabar wick: insert it half-way through the bar. Only the hero's wick depth
      // is known (its low); the others are drawn touching the cut level.
      const wick = hero ? low : CUT_PCT;
      h.push(i - 0.5);
      v.push(wick);
      hc = hero ? i - 1 + 0.5 * ((prev - CUT_PCT) / (prev - wick)) : i - 0.5;
    }
    h.push(i);
    v.push(path[i - 1]!);
  }
  if (hc === undefined) hc = cutHour - 1 + (prev - CUT_PCT) / (prev - close);
  return { k, at, entry: entry100 / 100, ret: path[HOURS - 1]!, low, cutHour, h, v, hc, hero };
}

export const THREADS: readonly Thread[] = RECORDS.map(decode);

const heroIndex = THREADS.findIndex((t) => t.hero);
if (heroIndex < 0) throw new Error("threads: the hero entry is missing from the sample");
export const HERO_INDEX = heroIndex;
export const HERO: Thread = THREADS[heroIndex]!;

/** Counts for the copy, all derived from the sample. */
export const COUNTS = {
  /** Positions opened, one per hourly close. */
  opened: SAMPLE.entries,
  /** Of those, closed early by the perp. */
  cutEarly: SAMPLE.cutStayedBelow + THREADS.length,
  /** Of those, back above entry at the horizon: the threads. */
  backAbove: THREADS.length,
  /** Threads that dipped below the protected floor on the way. */
  belowFloor: THREADS.filter((t) => t.low <= FLOOR_PCT).length,
} as const;
if (SAMPLE.neverCut + COUNTS.cutEarly !== COUNTS.opened) throw new Error("threads: sample counts do not add up");

/** First and last entry of the sample (ms). */
export const SPAN = { from: SAMPLE.t0, to: SAMPLE.t0 + (SAMPLE.entries - 1) * 3_600_000 } as const;

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const sec = (ms: number) => ms / 1000;
/** "3 Dec 2025" */
export const fmtDate = (ms: number) => {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};
/** "Wed 17 Dec 2025 · 16:00 UTC" */
export const fmtEntry = (ms: number) => `${utcDow(sec(ms))} ${fmtDate(ms)} · ${utcHm(sec(ms))} UTC`;
export const fmtPrice = (x: number) => x.toFixed(2);
const DAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MON_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** "Friday 20 November 2026" */
export const fmtLongDate = (ms: number) => {
  const d = new Date(ms);
  return `${DAY_LONG[d.getUTCDay()]} ${d.getUTCDate()} ${MON_LONG[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};

/** The hero's story, as the caption tells it. */
export const STORY = {
  /** "Fri 20 Nov, 15:00 UTC" */
  opens: fmtUtc(sec(HERO.at)),
  entry: fmtPrice(HERO.entry),
  /** "Sat 06:00" */
  cutAt: `${utcDow(sec(HERO.at) + HERO.cutHour * 3_600)} ${utcHm(sec(HERO.at) + HERO.cutHour * 3_600)}`,
  low: fmtPrice(HERO.entry * (1 + HERO.low / 100)),
  /** "Mon 15:00" */
  endsAt: `${utcDow(sec(HERO.at) + HOURS * 3_600)} ${utcHm(sec(HERO.at) + HOURS * 3_600)}`,
  settle: fmtPrice(HERO.entry * (1 + HERO.ret / 100)),
  /** "+10.7%" */
  ret: fmtPct(HERO.ret, 1, true),
} as const;

/** What the chip says about one thread. */
export function describe(t: Thread): { when: string; dipped: string; belowFloor: boolean; ret: string } {
  return { when: fmtEntry(t.at), dipped: fmtPct(t.low, 1), belowFloor: t.low <= FLOOR_PCT, ret: fmtPct(t.ret, 1, true) };
}
