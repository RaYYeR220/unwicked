import { describe, expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { loadEvents } from "../src/events.js";
import { nextDailyExpiry, nextWeeklyExpiry, planSeries, weekendExpiry, type MarketState } from "../src/scheduler.js";

const ts = (iso: string) => Date.parse(iso) / 1000;
const iso = (secs: number) => new Date(secs * 1000).toISOString();
const events = loadEvents(new URL("../events.json", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

const SYMBOLS = ["BTC", "ETH", "SOL", "NVDA", "TSLA", "SPY", "QQQ", "GOLD", "WTIOIL", "EURUSD"];
const markets = (live: Record<string, { expiryTs: number; kind: number }[]> = {}): MarketState[] =>
  SYMBOLS.map((s) => ({ symbol: s, address: `addr-${s}` as Address, live: live[s] ?? [] }));

describe("scheduler", () => {
  it("series_schedule_next_daily_weekly_weekend", () => {
    // Thu 2026-12-03 10:00Z: today's 21:00 daily; the weekly is the Friday at least 48h out; no weekend yet
    const thu = ts("2026-12-03T10:00:00Z");
    expect(iso(nextDailyExpiry(thu))).toBe("2026-12-03T21:00:00.000Z");
    expect(iso(nextWeeklyExpiry(thu))).toBe("2026-12-11T21:00:00.000Z");
    expect(weekendExpiry(thu)).toBeUndefined();

    // 20:30 is under the 1h minimum lead: next daily rolls to tomorrow
    expect(iso(nextDailyExpiry(ts("2026-12-03T20:30:00Z")))).toBe("2026-12-04T21:00:00.000Z");

    // Fri 22:00Z: the weekend series (Mon 15:00Z) is on offer
    const fri = ts("2026-12-04T22:00:00Z");
    expect(iso(weekendExpiry(fri)!)).toBe("2026-12-07T15:00:00.000Z");
    expect(iso(weekendExpiry(ts("2026-12-06T12:00:00Z"))!)).toBe("2026-12-07T15:00:00.000Z");
    // before Friday 21:00 and after Monday 14:00 it is not
    expect(weekendExpiry(ts("2026-12-04T20:59:00Z"))).toBeUndefined();
    expect(weekendExpiry(ts("2026-12-07T14:30:00Z"))).toBeUndefined();

    // daily and weekly never share an expiry (series PDAs are market + expiry)
    for (let h = 0; h < 24 * 14; h++) {
      const now = thu + h * 3600;
      expect(nextDailyExpiry(now)).not.toBe(nextWeeklyExpiry(now));
    }
  });

  it("plans daily, weekly and the FOMC event for every market on a quiet Thursday", () => {
    const plan = planSeries({ now: ts("2026-12-03T10:00:00Z"), markets: markets(), events: events.events, earnings: [], totalLive: 0 });
    const btc = plan.filter((p) => p.symbol === "BTC");
    expect(btc.map((p) => p.tag)).toEqual(["daily", "weekly", "event"]);
    const fomc = btc.find((p) => p.tag === "event")!;
    expect(iso(fomc.eventTs)).toBe("2026-12-09T19:00:00.000Z");
    expect(iso(fomc.expiryTs)).toBe("2026-12-09T20:00:00.000Z");
    expect(fomc.kind).toBe(2);
    expect(fomc.eventVarPpm).toBe(events.events[0]!.eventVarPpm.BTC);
    expect(fomc.saleCutoffSecs).toBe(1800);
    expect(plan.find((p) => p.symbol === "BTC" && p.tag === "daily")!.saleCutoffSecs).toBe(600);
    for (const p of plan) expect(p.label.length).toBeLessThanOrEqual(24);
  });

  it("adds the weekend series on Friday evening and skips Sat/Sun dailies for non-crypto", () => {
    const plan = planSeries({ now: ts("2026-12-04T22:00:00Z"), markets: markets(), events: [], earnings: [], totalLive: 0 });
    const by = (s: string) => plan.filter((p) => p.symbol === s);
    expect(by("BTC").map((p) => p.tag).sort()).toEqual(["daily", "weekend", "weekly"]);
    expect(iso(by("BTC").find((p) => p.tag === "daily")!.expiryTs)).toBe("2026-12-05T21:00:00.000Z"); // Saturday, crypto trades
    expect(iso(by("NVDA").find((p) => p.tag === "daily")!.expiryTs)).toBe("2026-12-07T21:00:00.000Z"); // skips the weekend
    expect(by("NVDA").find((p) => p.tag === "weekend")!.kind).toBe(1);
  });

  it("does not recreate live series and respects the 4-per-market cap", () => {
    const now = ts("2026-12-03T10:00:00Z");
    const daily = ts("2026-12-03T21:00:00Z");
    const live = { BTC: [{ expiryTs: daily, kind: 0 }] };
    const plan = planSeries({ now, markets: markets(live), events: events.events, earnings: [], totalLive: 1 });
    expect(plan.filter((p) => p.symbol === "BTC").map((p) => p.tag)).toEqual(["weekly", "event"]);

    const full = { BTC: [daily, daily + 1, daily + 2].map((e) => ({ expiryTs: e, kind: 0 })) };
    const plan2 = planSeries({ now, markets: markets(full), events: events.events, earnings: [], totalLive: 3 });
    // the daily already exists; one slot is free, so the highest-priority missing series (the weekly) takes it
    expect(plan2.filter((p) => p.symbol === "BTC").map((p) => p.tag)).toEqual(["weekly"]);
  });

  it("respects the 24 total cap, dailies first", () => {
    const plan = planSeries({ now: ts("2026-12-03T10:00:00Z"), markets: markets(), events: events.events, earnings: [], totalLive: 12 });
    expect(plan).toHaveLength(12);
    expect(plan.slice(0, 10).every((p) => p.tag === "daily")).toBe(true);
    expect(plan.slice(10).every((p) => p.tag === "weekly")).toBe(true);
    expect(planSeries({ now: ts("2026-12-03T10:00:00Z"), markets: markets(), events: [], earnings: [], totalLive: 24 })).toHaveLength(0);
  });

  it("leaves out events more than 14 days away", () => {
    const plan = planSeries({ now: ts("2026-11-20T10:00:00Z"), markets: markets(), events: events.events, earnings: [], totalLive: 0 });
    expect(plan.some((p) => p.tag === "event")).toBe(false);
  });
});
