import { describe, expect, it } from "vitest";
import { Side, type Series } from "@unwicked/sdk";
import {
  USDC, LIQUIDITY_WARNING, decideCollateral, decimalToMicro, expectedPayouts24h, parseTraderState, seriesIntrinsicUsdc, usageBps, type CollateralInput, type SubState,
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
    // idle 100, pending 40, intrinsic 300 -> needs 360, short 260; sub at 30% usage can free 1000 - ceil(300/0.45) = 333
    const d = decideCollateral(input({ vaultUsdc: u(100), pendingPayouts: u(40), intrinsicUsdc: u(300), subs: [sub(0, 1_000, 300)] }));
    expect(d.needIdleUsdc).toBe(u(360));
    expect(d.moves).toEqual([{ toPhoenix: false, sub: 0, amount: u(260), reason: "liquidity" }]);
    expect(d.warnings).toEqual([]);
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

  it("a liquidity withdrawal never leaves a subaccount above TARGET usage", () => {
    const d = decideCollateral(input({ vaultUsdc: 0n, intrinsicUsdc: u(10_000), subs: [sub(0, 1_200, 400), sub(2, 200, 0)] }));
    const w = d.moves.filter((m) => !m.toPhoenix);
    // sub 0 gives 1200 - ceil(400/0.45) = 1200 - 888.89 = 311.11 (usage 45% after); sub 2 gives 200 - 25 = 175
    expect(w.find((m) => m.sub === 0)!.amount).toBe(1_200_000_000n - 888_888_889n);
    expect(w.find((m) => m.sub === 2)!.amount).toBe(u(175));
    // a subaccount at or above TARGET gives nothing, and the shortfall is a warning
    const stuck = decideCollateral(input({ vaultUsdc: 0n, intrinsicUsdc: u(10_000), subs: [sub(0, 1_000, 450), sub(3, 1_000, 520)] }));
    expect(stuck.moves).toEqual([]);
    expect(stuck.warnings).toEqual([LIQUIDITY_WARNING]);
    expect(LIQUIDITY_WARNING).toMatch(/cannot free funds without breaching margin target/);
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


describe("target band (hysteresis by construction)", () => {
  const apply = (state: { vault: bigint; equity: bigint }, d: ReturnType<typeof decideCollateral>) => {
    let inbound = 0n;
    let outbound = 0n;
    for (const m of d.moves) {
      if (m.toPhoenix) { state.vault -= m.amount; state.equity += m.amount; inbound += m.amount; }
      else { state.vault += m.amount; state.equity -= m.amount; outbound += m.amount; }
    }
    return { inbound, outbound };
  };

  it("the exact-target top-up reads as inside the band and nothing takes it back (fixture equity 1_555.555556 included)", () => {
    // margin 700 needs equity ceil(700/0.45) = 1555.555556 (micro: 1_555_555_556) to be at or under 45%
    const equity = 1_000_000_000n + 555_555_556n;
    const after = decideCollateral(input({ vaultUsdc: u(144.444444), pendingPayouts: 0n, intrinsicUsdc: u(800), subs: [{ sub: 0, equityUsdc: equity, marginUsedUsdc: u(700) }] }));
    expect(after.moves).toEqual([]); // idle 144 < need 820 but the sub is at target: no liquidity withdrawal
    expect(after.warnings).toEqual([LIQUIDITY_WARNING]);
    // and the top-up itself lands exactly there
    const top = decideCollateral(input({ vaultUsdc: u(700), intrinsicUsdc: u(800), subs: [sub(0, 1_000, 700)] }));
    expect(top.moves).toEqual([{ toPhoenix: true, sub: 0, amount: 555_555_556n, reason: "margin-high" }]);
  });

  it("200 cycles after an exact-target top-up, with no drift and with drift both ways: no reverse move, bounded total", () => {
    for (const drift of [() => 0n, (c: number) => (c % 2 ? 150_000n : -150_000n), (c: number) => BigInt(((c * 7919) % 11) - 5) * 100_000n]) {
      const st = { vault: u(700), equity: u(1_000) };
      let margin = u(700);
      let inbound = 0n;
      let outbound = 0n;
      for (let c = 0; c < 200; c++) {
        margin += drift(c);
        const r = apply(st, decideCollateral(input({ vaultUsdc: st.vault, intrinsicUsdc: u(800), subs: [{ sub: 0, equityUsdc: st.equity, marginUsedUsdc: margin }] })));
        inbound += r.inbound;
        outbound += r.outbound;
      }
      expect(outbound).toBe(0n);
      expect(inbound).toBeLessThan(u(600)); // the one top-up (+ at most a small follow-up)
    }
  });

  it("liquidity shortfall with every sub at or above target: no withdrawal, a warning", () => {
    const d = decideCollateral(input({ vaultUsdc: u(30), intrinsicUsdc: u(500), subs: [sub(0, 1_000, 450), sub(3, 800, 400), sub(5, 100, 45)] }));
    expect(d.moves).toEqual([]);
    expect(d.warnings).toEqual([LIQUIDITY_WARNING]);
    expect(d.notes.join(" ")).toMatch(/liquidity short by/);
  });

  it("shortfall with a sub below target: withdraws only down to target", () => {
    const d = decideCollateral(input({ vaultUsdc: u(30), intrinsicUsdc: u(1_000), subs: [sub(0, 1_000, 450), sub(3, 1_000, 320)] }));
    // sub 3 (32%) can free 1000 - ceil(320/0.45) = 288.89; need 1020 - 30 = 990 -> take all it has, warn about the rest
    expect(d.moves).toEqual([{ toPhoenix: false, sub: 3, amount: 1_000_000_000n - 711_111_112n, reason: "liquidity" }]);
    expect(d.warnings).toEqual([LIQUIDITY_WARNING]);
    // afterwards that sub is at (just under) target, so a second cycle takes nothing more
    const st = { sub: 3, equityUsdc: 711_111_112n, marginUsedUsdc: u(320) };
    expect(decideCollateral(input({ vaultUsdc: u(30) + d.moves[0]!.amount, intrinsicUsdc: u(1_000), subs: [sub(0, 1_000, 450), st] })).moves).toEqual([]);
  });

  it("between TARGET and MAX nothing happens, whatever the vault holds; exactly MAX is inside, one micro over is not", () => {
    expect(decideCollateral(input({ vaultUsdc: 0n, intrinsicUsdc: u(500), subs: [sub(0, 1_000, 550)] })).moves).toEqual([]);
    expect(decideCollateral(input({ subs: [sub(0, 1_000, 600)] })).moves).toEqual([]);
    expect(decideCollateral(input({ subs: [{ sub: 0, equityUsdc: u(1_000), marginUsedUsdc: u(600) + 1n }] })).moves).toHaveLength(1);
    // MIN: exactly 30% is inside, one micro under is not
    expect(decideCollateral(input({ subs: [sub(0, 1_000, 300)] })).moves).toEqual([]);
    expect(decideCollateral(input({ subs: [{ sub: 0, equityUsdc: u(1_000), marginUsedUsdc: u(300) - 1n }] })).moves).toHaveLength(1);
  });
});
