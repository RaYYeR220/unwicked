import { describe, expect, it } from "vitest";
import { totalVariance } from "@unwicked/sdk/math";
import { earningsFromMetadata, eventVarPpmFromMove, fomcAnnouncementUtc, hourlyLogReturns, loadEvents, newYorkToUtc } from "../src/events.js";

describe("events", () => {
  it("event_variance_units", () => {
    // a 2% one-hour move is variance 0.02^2 = 4e-4 = 400 ppm
    expect(eventVarPpmFromMove(0.02)).toBe(400);
    expect(eventVarPpmFromMove(0.01)).toBe(100);
    // and the program reads it back as total variance 4e-4 (FP 1e12) with no time scaling:
    // w = sigma^2*T + event_var_ppm * 1e6; with sigma = 0 only the event is left
    const w = totalVariance(0n, 3_600n, 400n, true);
    expect(w).toBe(400_000_000n);
    expect(Math.sqrt(Number(w) / 1e12)).toBeCloseTo(0.02, 12);
    // not counted once the event is behind us
    expect(totalVariance(0n, 3_600n, 400n, false)).toBe(0n);
    // it adds to the diffusive part: sigma 60% over one day
    const diffusive = totalVariance(600_000_000_000n, 86_400n, 0n, false);
    expect(totalVariance(600_000_000_000n, 86_400n, 400n, true)).toBe(diffusive + 400_000_000n);
  });

  it("converts New York release times with DST", () => {
    expect(fomcAnnouncementUtc("2026-12-09").toISOString()).toBe("2026-12-09T19:00:00.000Z"); // EST
    expect(fomcAnnouncementUtc("2026-07-29").toISOString()).toBe("2026-07-29T18:00:00.000Z"); // EDT
    expect(newYorkToUtc("2026-03-08", 14).toISOString()).toBe("2026-03-08T18:00:00.000Z"); // DST starts 07:00Z that day
    expect(newYorkToUtc("2026-11-01", 14).toISOString()).toBe("2026-11-01T19:00:00.000Z"); // DST ended
  });

  it("builds hourly log returns and skips gaps", () => {
    const h = 3_600_000;
    const r = hourlyLogReturns([
      { t: 0, open: 1, close: 100 },
      { t: h, open: 1, close: 110 },
      { t: 3 * h, open: 1, close: 121 }, // gap: skipped
      { t: 4 * h, open: 1, close: 121 },
    ]);
    expect(r).toHaveLength(2);
    expect(r[0]).toBeCloseTo(Math.log(1.1));
    expect(r[1]).toBe(0);
  });

  it("ships the FOMC event with a confirmed date and per-symbol variance", () => {
    const e = loadEvents(new URL("../events.json", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
    const fomc = e.events.find((x) => x.id === "fomc-2026-12-09")!;
    expect(fomc.tsUtc).toBe("2026-12-09T19:00:00Z");
    expect(fomc.confirmed).toBe(true);
    for (const s of fomc.appliesTo) expect(fomc.eventVarPpm[s]).toBeGreaterThan(0);
    expect(e.cpi.status).toBe("omitted");
  });

  it("turns Phoenix earningsDatesV2 into series events within 14 days", () => {
    const cfg = loadEvents(new URL("../events.json", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")).earnings;
    const now = Date.parse("2026-12-03T00:00:00Z") / 1000;
    const hit = earningsFromMetadata("NVDA", [{ date: "2026-12-08", time: "amc" }, { date: "2027-02-24", time: "amc" }], cfg, now);
    expect(hit).toHaveLength(1);
    expect(new Date(hit[0]!.tsSecs * 1000).toISOString()).toBe("2026-12-08T21:00:00.000Z"); // 16:00 EST
    expect(hit[0]!.expirySecs - hit[0]!.tsSecs).toBe(19 * 3600); // next day 16:00Z, past the 14:30Z open
    expect(earningsFromMetadata("AAPL", [{ date: "2026-12-08" }], cfg, now)).toEqual([]);
  });
});
