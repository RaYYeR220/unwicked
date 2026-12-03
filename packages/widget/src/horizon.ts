/** Plain names for series horizons. */
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const EVENTS: Record<string, string> = { FOMC: "FOMC", CPI: "CPI", NFP: "payrolls", ERN: "earnings" };

const dow = (ts: number) => DOW[new Date(ts * 1000).getUTCDay()]!;
const hm = (ts: number) => new Date(ts * 1000).toISOString().slice(11, 16);
const dayMonth = (ts: number) => `${new Date(ts * 1000).getUTCDate()} ${MON[new Date(ts * 1000).getUTCMonth()]}`;

export function horizonTitle(s: { kind: "daily" | "weekly" | "event"; label: string; expiryTs: number }, now: number): string {
  if (s.label.startsWith("WKND")) return "Through the weekend";
  if (s.kind === "event") {
    const tag = /^E-([A-Z]+)/.exec(s.label)?.[1] ?? "";
    return `Through ${EVENTS[tag] ?? (tag || "the event")}`;
  }
  if (s.kind === "weekly") return `${dow(s.expiryTs)} ${dayMonth(s.expiryTs)}`;
  const today = Math.floor(now / 86_400);
  const day = Math.floor(s.expiryTs / 86_400);
  if (day === today) return `Today ${hm(s.expiryTs)} UTC`;
  if (day === today + 1) return `Tomorrow ${hm(s.expiryTs)} UTC`;
  return `${dow(s.expiryTs)} ${hm(s.expiryTs)} UTC`;
}

/** "Thu 3 Dec, 21:00 UTC" */
export const fmtUtc = (ts: number) => `${dow(ts)} ${dayMonth(ts)}, ${hm(ts)} UTC`;
