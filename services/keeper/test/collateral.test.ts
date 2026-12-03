import { describe, expect, it } from "vitest";
import { Side, type Series } from "@unwicked/sdk";
import {
  USDC, decideCollateral, decimalToMicro, expectedPayouts24h, parseTraderState, seriesIntrinsicUsdc, usageBps, type CollateralInput, type SubState,
} from "../src/collateral.js";

const u = (n: number) => BigInt(Math.round(n * 1_000_000));
const sub = (s: number, equity: number, margin: number): SubState => ({ sub: s, equityUsdc: u(equity), marginUsedUsdc: u(margin) });
const input = (over: Partial<CollateralInput> = {}): CollateralInput => ({
  vaultUsdc: u(1_000), pendingPayouts: 0n, intrinsicUsdc: 0n, pendingPhoenixWithdraw: 0n, subs: [sub(0, 1_000, 450)], ...over,
});

describe("collateral policy", () => {
  it("does nothing inside the band with enough idle", () => {
    const d = decideCollateral(input());
    expect(d.moves).toEqual([]);
    expect(d.needIdleUsdc).toBe(u(20));
  });

  it("usage above 60% tops up to 45%", () => {
    // margin 700 on equity 1000 = 70%; 45% needs equity 1555.56 -> +555.56 (rounded up)
    const d = decideCollateral(input({ subs: [sub(0, 1_000, 700)] }));
    expect(d.moves).toEqual([{ toPhoenix: true, sub: 0, amount: 555_555_556n, reason: "margin-high" }]);
    expect(usageBps(sub(0, 1_000, 700))).toBe(7_000n);
    // exactly 60% is inside the band
    expect(decideCollateral(input({ subs: [sub(0, 1_000, 600)] })).moves).toEqual([]);
  });

  it("usage below 30% frees the excess down to 45%", () => {
    // margin 200 on 1000 = 20%; keeps 444.44 -> withdraw 555.56 minus rounding
    const d = decideCollateral(input({ subs: [sub(0, 1_000, 200)] }));
    expect(d.moves).toEqual([{ toPhoenix: false, sub: 0, amount: 1_000_000_000n - 444_444_445n, reason: "margin-low" }]);
    expect(decideCollateral(input({ subs: [sub(0, 1_000, 300)] })).moves).toEqual([]); // 30% exactly is inside
  });

  it("ignores moves below the minimum size", () => {
    expect(decideCollateral(input({ subs: [sub(0, 11, 3)] })).moves).toEqual([]); // 27% usage, excess $4.33 is under the $5 minimum move
  });

  it("an idle subaccount keeps its floor and does not drain to zero", () => {
    const d = decideCollateral(input({ subs: [sub(0, 100, 0)] }));
    expect(d.moves).toEqual([{ toPhoenix: false, sub: 0, amount: u(75), reason: "margin-low" }]);
    expect(decideCollateral(input({ subs: [sub(0, 27, 0)] })).moves).toEqual([]); // 2 USDC above the floor: too small
  });

  it("margin with no equity left is over-used and gets collateral", () => {
    const d = decideCollateral(input({ subs: [sub(0, 0, 10)] }));
    expect(d.moves[0]).toMatchObject({ toPhoenix: true, sub: 0, reason: "margin-high" });
    expect(d.moves[0]!.amount).toBe(22_222_223n);
  });

  it("brings USDC home when idle is below the next 24 h of payouts + $20", () => {
    // idle 100, pending 40, intrinsic 300 -> needs 360; short 260; headroom of 1000/450 at 60% = 1000 - 750 = 250
    const d = decideCollateral(input({ vaultUsdc: u(100), pendingPayouts: u(40), intrinsicUsdc: u(300) }));
    expect(d.needIdleUsdc).toBe(u(360));
    expect(d.moves).toEqual([{ toPhoenix: false, sub: 0, amount: u(250), reason: "liquidity" }]);
    expect(d.notes.join(" ")).toMatch(/liquidity short by 10000000/);
  });

  it("never asks Phoenix again while an earlier withdrawal is queued", () => {
    const d = decideCollateral(input({ vaultUsdc: u(10), intrinsicUsdc: u(300), pendingPhoenixWithdraw: u(50) }));
    expect(d.moves).toEqual([]);
    expect(d.notes.join(" ")).toMatch(/already queued/);
    // an excess withdrawal is held back too, a top-up is not
    expect(decideCollateral(input({ subs: [sub(0, 1_000, 100)], pendingPhoenixWithdraw: 1n })).moves).toEqual([]);
    expect(decideCollateral(input({ subs: [sub(0, 1_000, 800)], pendingPhoenixWithdraw: 1n })).moves).toHaveLength(1);
  });

  it("margin wins over the 24 h reserve but never over pending payouts + $20", () => {
    // vault 700, pending 100, intrinsic 400: the margin top-up wants 555.56, spendable = 700 - 100 - 20 = 580 -> fully funded
    const rich = decideCollateral(input({ vaultUsdc: u(700), pendingPayouts: u(100), intrinsicUsdc: u(400), subs: [sub(0, 1_000, 700)] }));
    expect(rich.moves).toEqual([{ toPhoenix: true, sub: 0, amount: 555_555_556n, reason: "margin-high" }]);
    // vault 300, pending 100: spendable 180 -> a partial top-up and a note
    const poor = decideCollateral(input({ vaultUsdc: u(300), pendingPayouts: u(100), subs: [sub(0, 1_000, 700)] }));
    expect(poor.moves).toEqual([{ toPhoenix: true, sub: 0, amount: u(180), reason: "margin-high" }]);
    expect(poor.notes.join(" ")).toMatch(/topped up/);
    // vault below the hard floor: no top-up at all
    const broke = decideCollateral(input({ vaultUsdc: u(110), pendingPayouts: u(100), subs: [sub(0, 1_000, 700)] }));
    expect(broke.moves.filter((m) => m.toPhoenix)).toEqual([]);
  });

  it("handles several subaccounts independently, one move each", () => {
    const d = decideCollateral(input({ subs: [sub(0, 1_000, 450), sub(3, 100, 90), sub(5, 400, 40)] }));
    expect(d.moves.map((m) => [m.sub, m.toPhoenix, m.reason])).toEqual([[3, true, "margin-high"], [5, false, "margin-low"]]);
    expect(new Set(d.moves.map((m) => m.sub)).size).toBe(d.moves.length);
  });

  it("a liquidity withdrawal keeps the subaccount at or under 60%", () => {
    const d = decideCollateral(input({ vaultUsdc: 0n, intrinsicUsdc: u(10_000), subs: [sub(0, 1_000, 500), sub(2, 200, 0)] }));
    const w = d.moves.filter((m) => !m.toPhoenix);
    // sub 0 headroom: 1000 - ceil(500/0.6)= 166.67 ; sub 2 headroom: 200 - 25 = 175
    expect(w.find((m) => m.sub === 0)!.amount).toBe(1_000_000_000n - 833_333_334n);
    expect(w.find((m) => m.sub === 2)!.amount).toBe(u(175));
  });
});

describe("expected payouts", () => {
  const k = (idx: number) => 100n * 10n ** 12n + BigInt(idx) * 5n * 10n ** 11n;
  const series = (over: Partial<Series> = {}, slots: { idx: number; long?: bigint; short?: bigint }[] = []): Series =>
    ({
      market: "M1", expiryTs: 1_000n, status: 0, refPrice: 100n * 10n ** 12n, spacingBps: 50, liabilityUsdc: 7n * USDC, slots: slots.map((s) => ({ idx: s.idx, used: true, longQty: s.long ?? 0n, shortQty: s.short ?? 0n })), ...over,
    }) as unknown as Series;

  it("intrinsic of a series is the sum of the payoffs at the mark", () => {
    // long floor at idx -20 = 90 with mark 80? floor payoff for a long call is max(settle - K, 0): mark 120 pays 30 per unit
    const s = series({}, [{ idx: -20, long: 100_000_000n, short: 100_000_000n }]);
    expect(seriesIntrinsicUsdc(s, 120n * 10n ** 12n)).toBe(30_000_000n);
    expect(seriesIntrinsicUsdc(s, 85n * 10n ** 12n)).toBe(5_000_000n);
    expect(k(0)).toBe(100n * 10n ** 12n);
    void Side;
  });

  it("only series expiring within 24 h and not settled count; no mark falls back to the cached liability", () => {
    const now = 1_000 - 3_600;
    const soon = series({}, [{ idx: -20, long: 100_000_000n }]);
    const late = series({ expiryTs: BigInt(now + 90_000) }, [{ idx: -20, long: 100_000_000n }]);
    const settled = series({ status: 2 }, [{ idx: -20, long: 100_000_000n }]);
    const list = [soon, late, settled].map((x, i) => ({ address: `s${i}`, series: x }));
    const marks = new Map([["M1", 120n * 10n ** 12n]]);
    expect(expectedPayouts24h(list, marks, now)).toBe(30_000_000n);
    expect(expectedPayouts24h(list, new Map(), now)).toBe(7n * USDC);
  });
});

describe("Phoenix REST parsing", () => {
  it("converts decimals to micro-USDC, toward zero", () => {
    expect(decimalToMicro("123.456789")).toBe(123_456_789n);
    expect(decimalToMicro("123.4567891")).toBe(123_456_789n);
    expect(decimalToMicro("0.5")).toBe(500_000n);
    expect(decimalToMicro("-12.5")).toBe(-12_500_000n);
    expect(decimalToMicro(7)).toBe(7_000_000n);
    expect(decimalToMicro(1.25)).toBe(1_250_000n);
    expect(() => decimalToMicro("abc")).toThrow();
  });
  it("reads portfolio value and initial margin per subaccount; subaccounts without margin are reported", () => {
    const r = parseTraderState({
      snapshot: {
        subaccounts: [
          { subaccountIndex: 0, margin: { portfolioValue: "1000.5", initialMargin: "300" } },
          { subaccountIndex: 2, marginError: "margin_unavailable" },
          { subaccountIndex: 3, margin: { portfolioValue: 50, initialMargin: 10 } },
        ],
      },
    });
    expect(r.states).toEqual([
      { sub: 0, equityUsdc: 1_000_500_000n, marginUsedUsdc: 300_000_000n },
      { sub: 3, equityUsdc: 50_000_000n, marginUsedUsdc: 10_000_000n },
    ]);
    expect(r.errors).toEqual([2]);
    expect(parseTraderState({})).toEqual({ states: [], errors: [] });
  });
});
