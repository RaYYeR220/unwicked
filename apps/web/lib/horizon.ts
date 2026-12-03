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
