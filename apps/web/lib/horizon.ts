/** Plain names for series horizons ("Today 21:00 UTC", "Fri 11 Dec", "Through the weekend", "Through FOMC"). */
import { fmtUtc, utcDayMonth, utcDow, utcHm } from "./format";

export interface HorizonInput {
  kind: "daily" | "weekly" | "event" | number;
  label: string;
  expiryTs: number;
  eventTs?: number;
}

const EVENT_NAMES: Record<string, string> = {
  FOMC: "FOMC",
  CPI: "CPI",
  NFP: "payrolls",
  ERN: "earnings",
};

/** The release an event series is held through, from its label ("E-FOMC-20261209T20" gives "FOMC"); "the event" when it is not one we name. */
export const eventName = (label: string): string => {
  const tag = /^E-([A-Z]+)/.exec(label)?.[1] ?? "";
  return EVENT_NAMES[tag] ?? (tag || "the event");
};

const kindName = (k: HorizonInput["kind"]) => (typeof k === "number" ? (["daily", "weekly", "event"][k] ?? "daily") : k);

/** The short name on a horizon chip. */
export function horizonTitle(s: HorizonInput, now: number): string {
  const kind = kindName(s.kind);
  if (s.label.startsWith("WKND")) return "Through the weekend";
  if (kind === "event") {
    const tag = /^E-([A-Z]+)/.exec(s.label)?.[1] ?? "";
    return `Through ${EVENT_NAMES[tag] ?? (tag || "the event")}`;
  }
  if (kind === "weekly") return `${utcDow(s.expiryTs)} ${utcDayMonth(s.expiryTs)}`;
  const today = Math.floor(now / 86_400);
  const day = Math.floor(s.expiryTs / 86_400);
  if (day === today) return `Today ${utcHm(s.expiryTs)} UTC`;
  if (day === today + 1) return `Tomorrow ${utcHm(s.expiryTs)} UTC`;
  return `${utcDow(s.expiryTs)} ${utcHm(s.expiryTs)} UTC`;
}

const DAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "Wednesday 9 December 2026" (UTC). */
export function fmtLongDay(ts: number): string {
  const d = new Date(ts * 1000);
  return `${DAY_LONG[d.getUTCDay()]} ${d.getUTCDate()} ${MONTH_LONG[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** The next event series that can still be bought: open, with its sale cutoff ahead. Earliest expiry first. */
export function nextEventSeries<T extends { kind: string; status: string; label: string; expiryTs: number; eventTs: number; saleCutoffSecs: number }>(
  series: readonly T[] | undefined,
  now: number | null,
): T | undefined {
  if (!series || now === null) return undefined;
  return series
    .filter((x) => x.kind === "event" && x.status === "open" && now < x.expiryTs - x.saleCutoffSecs)
    .sort((a, b) => a.expiryTs - b.expiryTs)[0];
}

/** "Settles Thu 3 Dec, 21:00 UTC". */
export const settlesAt = (s: HorizonInput) => `Settles ${fmtUtc(s.expiryTs)}`;

/** One sentence on what the horizon covers. */
export function horizonNote(s: HorizonInput): string {
  const kind = kindName(s.kind);
  if (s.label.startsWith("WKND")) return "Holds from Friday's close through Monday 15:00 UTC, while the weekend gaps happen.";
  if (kind === "event") {
    const ev = s.eventTs ? ` The announcement is ${fmtUtc(s.eventTs)}.` : "";
    return `Settles an hour after the announcement, so the release move is inside your horizon.${ev}`;
  }
  if (kind === "weekly") return "Settles Friday 21:00 UTC. Leverage on weekly series is capped at 10×.";
  return "Settles at 21:00 UTC on an averaged Phoenix mark.";
}

/** Sort order for chips: soonest first. */
export const byExpiry = <T extends { expiryTs: number }>(a: T, b: T) => a.expiryTs - b.expiryTs;
