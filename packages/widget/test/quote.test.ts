import { describe, expect, it } from "vitest";
import { maxLeverage } from "@unwicked/sdk";
import { fmtCents } from "../src/format";
import { computeQuote, quoteEvent, ceilingOf, leverageFor, BUY_SLIPPAGE_BPS } from "../src/quote";
import { parseWidgetMessage } from "../src/protocol";
import { offeredLeverages, ticketFigures } from "../src/ticket";
import { ticketFigures as appFigures, offeredLeverages as appOffered } from "../../../apps/web/lib/ticket";
import { fixtureSource } from "./fixtureSource";

const source = fixtureSource();
const now = () => Math.floor(Date.now() / 1000);
const load = async (symbol = "SOL") => {
  const data = await source.load(symbol);
  const series = data.series.find((s) => now() < s.expiryTs - s.saleCutoffSecs)!;
  return { data, series, mark: await source.mark(symbol) };
};

describe("quote -> figures", () => {
  it("max loss is margin plus fee, printed to the cent", async () => {
    const { data, series, mark } = await load();
    const marginUsdc = 100_000_000n;
    const { q, err } = computeQuote({ data, series, mark, now: now(), side: "long", leverage: 5, marginUsdc });
    expect(err).toBeUndefined();
    const fig = ticketFigures(q!, marginUsdc);
    expect(fig.maxLossCents).toBe(fig.marginCents + fig.feeCents);
    expect(fig.feeCents).toBeGreaterThan(0n);
    expect(q!.floorPrice).toBeLessThan(mark);
  });

  it("short quotes a ceiling above the mark", async () => {
    const { data, series, mark } = await load();
    const { q } = computeQuote({ data, series, mark, now: now(), side: "short", leverage: 5, marginUsdc: 100_000_000n });
    expect(q!.floorPrice).toBeGreaterThan(mark);
  });

  it("the signed ceiling is the quote plus 0.5%", async () => {
    const { data, series, mark } = await load();
    const { q } = computeQuote({ data, series, mark, now: now(), side: "long", leverage: 5, marginUsdc: 100_000_000n });
    expect(BUY_SLIPPAGE_BPS).toBe(50);
    const c = ceilingOf(q!);
    expect(c).toBeGreaterThanOrEqual(q!.costUsdc);
    expect(c * 10_000n).toBeGreaterThanOrEqual(q!.costUsdc * 10_050n);
    expect(c * 10_000n).toBeLessThanOrEqual(q!.costUsdc * 10_050n + 10_000n);
  });

  it("a tiny margin comes back below the minimum, with the minimum named", async () => {
    const { data, series, mark } = await load();
    const { q } = computeQuote({ data, series, mark, now: now(), side: "long", leverage: 5, marginUsdc: 100_000n });
    expect(q!.belowMinimum).toBe(true);
    expect(q!.minMarginUsdc).toBeGreaterThan(100_000n);
  });

  it("zero margin is refused, not thrown", async () => {
    const { data, series, mark } = await load();
    const r = computeQuote({ data, series, mark, now: now(), side: "long", leverage: 5, marginUsdc: 0n });
    expect(r.q).toBeUndefined();
    expect(r.err).toBeTruthy();
  });
});

describe("leverage caps follow the series kind", () => {
  it("weekly and event stop at 10x, daily goes to the market cap", () => {
    expect(offeredLeverages(1, 20).filter((l) => l.offered).map((l) => l.lev)).toEqual([2, 3, 5, 10]);
    expect(offeredLeverages(2, 20).find((l) => l.lev === 20)!.offered).toBe(false);
    expect(offeredLeverages(0, 20).find((l) => l.lev === 20)!.offered).toBe(true);
    expect(maxLeverage(1, 20)).toBe(10);
  });

  it("asking for 20x on a weekly runs at 10x", async () => {
    const { data } = await load("BTC");
    const weekly = data.series.find((s) => s.series.kind === 1);
    if (!weekly) return;
    expect(leverageFor(20, { data, series: weekly })).toBe(10);
  });

  it("matches the app's own ticket rules", async () => {
    const { data, series, mark } = await load();
    const marginUsdc = 250_000_000n;
    const { q } = computeQuote({ data, series, mark, now: now(), side: "long", leverage: 3, marginUsdc });
    expect(ticketFigures(q!, marginUsdc)).toEqual(appFigures(q!, marginUsdc));
    for (const k of [0, 1, 2]) expect(offeredLeverages(k, 20)).toEqual(appOffered(k, 20));
  });
});

describe("quote -> event", () => {
  it("carries floor, max loss, fee, ceiling and series as decimals the host can parse", async () => {
    const { data, series, mark } = await load();
    const marginUsdc = 100_000_000n;
    const { q } = computeQuote({ data, series, mark, now: now(), side: "long", leverage: 5, marginUsdc });
    const ev = quoteEvent({ symbol: "SOL", side: "long", leverage: 5, marginUsdc, series, q: q! });
    const fig = ticketFigures(q!, marginUsdc);
    expect(ev.series).toBe(series.address);
    expect(ev.maxLoss).toBe(fmtCents(fig.maxLossCents).replace("$", "").replace(/,/g, ""));
    expect(Number(ev.maxLoss)).toBeCloseTo(Number(ev.fee) + 100, 2);
    expect(Number(ev.ceiling)).toBeGreaterThanOrEqual(Number(ev.maxLoss) - 0.01);
    expect(Number(ev.floor)).toBeLessThan(Number(mark) / 1e12);
    expect(parseWidgetMessage({ type: "unwicked:quote", ...ev })).toMatchObject({ type: "unwicked:quote", market: "SOL", side: "long" });
  });
});

import { PARAMS_STALE_SECS, Side, quoteBuy } from "@unwicked/sdk";
import { BUY_SLIPPAGE_BPS as APP_SLIPPAGE } from "../../../apps/web/lib/config";
import { effectiveLeverage as appEffective } from "../../../apps/web/lib/ticket";
import { effectiveLeverage } from "../src/ticket";

describe("parity with the app", () => {
  it("uses the app's 50 bps signed-ceiling constant", () => {
    expect(BUY_SLIPPAGE_BPS).toBe(APP_SLIPPAGE);
  });

  it("clamps leverage the same way for every kind and cap", () => {
    for (const kind of [0, 1, 2]) for (const cap of [5, 10, 20]) for (const chosen of [2, 3, 5, 10, 20]) expect(effectiveLeverage(chosen, kind, cap)).toBe(appEffective(chosen, kind, cap));
  });

  it("quotes exactly what the app's call to quoteBuy returns", async () => {
    const { data, series, mark } = await load();
    const marginUsdc = 75_000_000n;
    const t = now();
    const ours = computeQuote({ data, series, mark, now: t, side: "short", leverage: 10, marginUsdc }).q!;
    const theirs = quoteBuy({
      config: { paused: data.paused, paramsStaleSecs: BigInt(PARAMS_STALE_SECS) },
      market: data.market, series: series.series, mark, now: t, side: Side.Short,
      leverage: effectiveLeverage(10, series.series.kind, data.market.maxLev), marginUsdc, strict: false,
    });
    expect(ours).toEqual(theirs);
  });

  it("minimum notional: $25 to open a new strike, $1 to add to an existing one", async () => {
    const { data, series, mark } = await load();
    const seen = new Set<boolean>();
    for (const lev of [2, 3, 5, 10]) for (const side of ["long", "short"] as const) {
      const first = computeQuote({ data, series, mark, now: now(), side, leverage: lev, marginUsdc: 100_000n }).q!;
      expect(first.belowMinimum).toBe(true);
      const at = computeQuote({ data, series, mark, now: now(), side, leverage: lev, marginUsdc: first.minMarginUsdc }).q!;
      expect(at.belowMinimum).toBe(false);
      seen.add(at.opensNewSlot);
      expect(at.notionalUsdc).toBeGreaterThanOrEqual(at.opensNewSlot ? 25_000_000n : 1_000_000n);
      const under = computeQuote({ data, series, mark, now: now(), side, leverage: lev, marginUsdc: first.minMarginUsdc - 10_000n }).q!;
      expect(under.belowMinimum).toBe(true);
    }
    expect(seen.size).toBeGreaterThan(0);
  });
});
