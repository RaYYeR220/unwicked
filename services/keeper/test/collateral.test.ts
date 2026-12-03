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
    // idle 100, pending 40, intrinsic 300 -> needs 360; short 260; headroom of 1000/450 down to 50% usage = 1000 - 900 = 100
    const d = decideCollateral(input({ vaultUsdc: u(100), pendingPayouts: u(40), intrinsicUsdc: u(300) }));
    expect(d.needIdleUsdc).toBe(u(360));
    expect(d.moves).toEqual([{ toPhoenix: false, sub: 0, amount: u(100), reason: "liquidity" }]);
    expect(d.notes.join(" ")).toMatch(/liquidity short by 160000000/);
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

  it("a liquidity withdrawal never leaves a subaccount above 50% usage", () => {
    const d = decideCollateral(input({ vaultUsdc: 0n, intrinsicUsdc: u(10_000), subs: [sub(0, 1_200, 500), sub(2, 200, 0)] }));
    const w = d.moves.filter((m) => !m.toPhoenix);
    // sub 0 headroom: 1200 - ceil(500/0.5) = 200 (usage 50% after); sub 2 headroom: 200 - 25 = 175
    expect(w.find((m) => m.sub === 0)!.amount).toBe(u(200));
    expect(usageBps(sub(0, 1_000, 500))).toBe(5_000n);
    expect(decideCollateral(input({ vaultUsdc: 0n, intrinsicUsdc: u(10_000), subs: [sub(0, 1_000, 500)] })).moves).toEqual([]);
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

describe("hysteresis", () => {
  const NOW = 10_000_000;
  it("never withdraws from a subaccount topped up in the last 30 minutes, then may", () => {
    const base = input({ vaultUsdc: 0n, intrinsicUsdc: u(500), subs: [sub(0, 2_000, 400)], nowMs: NOW });
    expect(decideCollateral({ ...base, recentTopUps: [{ sub: 0, atMs: NOW - 29 * 60_000, amount: u(100) }] }).moves).toEqual([]);
    expect(decideCollateral({ ...base, recentTopUps: [{ sub: 0, atMs: NOW - 31 * 60_000, amount: u(100) }] }).moves).toHaveLength(1);
    // the margin-low excess withdrawal respects the cooldown too
    const low = input({ subs: [sub(0, 1_000, 100)], nowMs: NOW });
    expect(decideCollateral({ ...low, recentTopUps: [{ sub: 0, atMs: NOW - 60_000, amount: 1n }] }).moves).toEqual([]);
  });

  it("a shortfall that is only the margin top-up is not pulled back, in the same cycle or the next", () => {
    // vault 700 (need 20), margin 700/1000 wants +555.56 -> idle 144 >= need 20: fine
    // make the top-up push idle under the need: need = 20 + 200 intrinsic = 220, idle after = 700 - 555.56 = 144.44 < 220
    const d = decideCollateral(input({ vaultUsdc: u(700), intrinsicUsdc: u(200), subs: [sub(0, 1_000, 700), sub(3, 2_000, 800)], nowMs: NOW }));
    expect(d.moves.map((m) => [m.sub, m.toPhoenix])).toEqual([[0, true]]); // sub 3 has headroom but is not drained for the top-up
    // next cycle: the top-up is recorded; idle is still short by exactly what was moved
    const next = decideCollateral(input({
      vaultUsdc: u(144.444444), intrinsicUsdc: u(200), subs: [sub(0, 1_555, 700), sub(3, 2_000, 800)], nowMs: NOW + 60_000,
      recentTopUps: [{ sub: 0, atMs: NOW, amount: 555_555_556n }],
    }));
    expect(next.moves).toEqual([]);
    // a genuine shortfall beyond the recorded top-up is still served: need 220, idle 44, top-up 100 -> 76 to bring home
    const more = decideCollateral(input({
      vaultUsdc: u(44), intrinsicUsdc: u(200), subs: [sub(0, 1_555, 700), sub(3, 2_000, 800)], nowMs: NOW + 60_000,
      recentTopUps: [{ sub: 0, atMs: NOW, amount: u(100) }],
    }));
    expect(more.moves).toEqual([{ toPhoenix: false, sub: 3, amount: u(76), reason: "liquidity" }]);
  });

  it("10 cycles with small margin drift: no reverse move, bounded total moved", () => {
    // closed loop: the vault holds 600, Phoenix sub 0 has equity 1000, margin drifts up ~1% a cycle and the next
    // 24 h of payouts need 580 idle. The pre-fix policy topped up to 45% then withdrew back to 60% every cycle.
    let vault = u(600);
    let equity = u(1_000);
    let margin = u(560);
    const topUps: { sub: number; atMs: number; amount: bigint }[] = [];
    const log: string[] = [];
    let moved = 0n;
    for (let c = 0; c < 10; c++) {
      const now = 1_000_000 + c * 60_000;
      margin += u(c % 3 === 0 ? 8 : -3); // small drift both ways
      const d = decideCollateral({
        vaultUsdc: vault, pendingPayouts: u(40), intrinsicUsdc: u(520), pendingPhoenixWithdraw: 0n,
        subs: [{ sub: 0, equityUsdc: equity, marginUsedUsdc: margin }], recentTopUps: topUps, nowMs: now,
      });
      for (const m of d.moves) {
        log.push(`${c}:${m.toPhoenix ? "in" : "out"}`);
        moved += m.amount;
        if (m.toPhoenix) { vault -= m.amount; equity += m.amount; topUps.push({ sub: m.sub, atMs: now, amount: m.amount }); }
        else { vault += m.amount; equity -= m.amount; }
      }
    }
    expect(log.filter((l) => l.endsWith(":out"))).toEqual([]); // never a reverse move
    expect(log.filter((l) => l.endsWith(":in")).length).toBeLessThanOrEqual(2);
    expect(moved).toBeLessThanOrEqual(u(1_000)); // bounded: one top-up of ~0.55 x margin, not 0.55 x margin x cycles
    expect(usageBps({ sub: 0, equityUsdc: equity, marginUsedUsdc: margin })).toBeLessThanOrEqual(6_000n);
  });

  it("the attribution outlives the cooldown: 120 cycles of a persistent shortfall never pull the top-up back", () => {
    // need = 20 + 800 intrinsic = 820, vault 700: the first cycle tops up 555.56 (idle 144 < need), so the shortfall
    // (676) persists for good. Past minute 30 the cooldown is over but the top-up is still attributed.
    let vault = u(700);
    let equity = u(1_000);
    let margin = u(700);
    let topUps: { sub: number; atMs: number; amount: bigint }[] = [];
    let inbound = 0n;
    for (let c = 0; c < 120; c++) {
      const now = 5_000_000 + c * 60_000;
      margin += 200_000n; // +$0.20 a cycle
      const d = decideCollateral({
        vaultUsdc: vault, pendingPayouts: 0n, intrinsicUsdc: u(800), pendingPhoenixWithdraw: 0n,
        subs: [{ sub: 0, equityUsdc: equity, marginUsedUsdc: margin }], recentTopUps: topUps, nowMs: now,
      });
      const sent: typeof topUps = [];
      for (const m of d.moves) {
        expect(m.toPhoenix, `cycle ${c}`).toBe(true);
        vault -= m.amount;
        equity += m.amount;
        inbound += m.amount;
        sent.push({ sub: m.sub, atMs: now, amount: m.amount });
      }
      topUps = [...d.topUps, ...sent];
      expect(topUps.reduce((a, t) => a + t.amount, 0n), `cycle ${c}`).toBeGreaterThan(0n);
    }
    expect(inbound).toBeLessThan(u(600)); // one top-up, not one per cycle
    expect(topUps.reduce((a, t) => a + t.amount, 0n)).toBe(inbound); // still held, undiminished
  });

  it("the attribution is released once the shortfall clears (idle recovers) or the margin no longer needs the top-up", () => {
    const held = [{ sub: 0, atMs: 1_000, amount: u(555) }];
    const now = 1_000 + 90 * 60_000;
    const common = { pendingPayouts: 0n, intrinsicUsdc: u(800), pendingPhoenixWithdraw: 0n, nowMs: now };
    // shortfall 676 -> held in full
    expect(decideCollateral(input({ ...common, vaultUsdc: u(144), subs: [sub(0, 1_555, 700)], recentTopUps: held })).topUps).toEqual(held);
    // idle recovers to 780 (shortfall 40): the held amount falls to the shortfall, oldest first
    const part = decideCollateral(input({ ...common, vaultUsdc: u(780), subs: [sub(0, 1_555, 700)], recentTopUps: held })).topUps;
    expect(part.map((t) => t.amount)).toEqual([u(40)]);
    // idle at need or above: nothing held (and, past the cooldown, no entry left)
    expect(decideCollateral(input({ ...common, vaultUsdc: u(900), subs: [sub(0, 1_555, 700)], recentTopUps: held })).topUps).toEqual([]);
    // margin usage fell below the target: the top-up is no longer needed for margin, so it may be pulled back
    const freed = decideCollateral(input({ ...common, vaultUsdc: u(144), subs: [sub(0, 1_555, 500), sub(3, 1_000, 500)], recentTopUps: held }));
    expect(freed.topUps).toEqual([]);
    expect(freed.moves.some((m) => !m.toPhoenix && m.sub === 0)).toBe(true);
    // inside the cooldown a released entry still blocks withdrawals from its subaccount
    const fresh = [{ sub: 0, atMs: now - 60_000, amount: u(555) }];
    const cool = decideCollateral(input({ ...common, vaultUsdc: u(144), subs: [sub(0, 1_555, 500)], recentTopUps: fresh }));
    expect(cool.topUps.map((t) => t.amount)).toEqual([0n]);
    expect(cool.moves).toEqual([]);
  });
});
