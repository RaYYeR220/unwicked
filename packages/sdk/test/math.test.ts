import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  Side,
  askUsdc,
  bidUsdc,
  checkLeverage,
  expFp,
  fpDiv,
  fpMul,
  fundingAddonUsdc,
  lnFp,
  mulDiv,
  normCdfFp,
  payoffUsdc,
  modelValueUsdc,
  sqrtFp,
  strikeAt,
  strikeEval,
  UnwickedError,
} from "../src/math/index.js";

const dir = resolve(__dirname, "../../../programs/unwicked/tests/vectors");
const load = (f: string) => JSON.parse(readFileSync(resolve(dir, f), "utf8")) as Record<string, any[]>;
const math = load("math.json");
const bs = load("bs.json");
const B = (s: string) => BigInt(s);

/** Run fn; return its decimal-string output, or the error name. */
function run(fn: () => bigint): { out?: string; err?: string } {
  try {
    return { out: fn().toString() };
  } catch (e) {
    if (e instanceof UnwickedError) return { err: e.errorName };
    throw e;
  }
}
function expectRow(row: any, got: { out?: string; err?: string }, label: string) {
  if (row.err) expect(got.err, `${label} ${JSON.stringify(row)}`).toBe(row.err);
  else expect(got, `${label} ${JSON.stringify(row)}`).toEqual({ out: row.out });
}

describe("math_matches_rust_vectors", () => {
  it("ln", () => math.ln!.forEach((r) => expectRow(r, run(() => lnFp(B(r.x))), "ln")));
  it("exp", () => math.exp!.forEach((r) => expectRow(r, run(() => expFp(B(r.x))), "exp")));
  it("sqrt", () => math.sqrt!.forEach((r) => expectRow(r, run(() => sqrtFp(B(r.x))), "sqrt")));
  it("norm_cdf", () => math.norm_cdf!.forEach((r) => expectRow(r, run(() => normCdfFp(B(r.x))), "cdf")));
  it("fp_mul", () => math.fp_mul!.forEach((r) => expectRow(r, run(() => fpMul(B(r.x), B(r.y))), "mul")));
  it("fp_div", () => math.fp_div!.forEach((r) => expectRow(r, run(() => fpDiv(B(r.x), B(r.y))), "div")));

  it("bs vectors (sigma, w, call, put, deltas)", () => {
    expect(bs.vectors!.length).toBeGreaterThan(100);
    for (const r of bs.vectors!) {
      const p = { sigmaAtmPpm: B(r.sigma_atm), skewPutPpm: B(r.skew_put), skewCallPpm: B(r.skew_call) };
      const e = strikeEval(p, B(r.S), B(r.K), B(r.secs), B(r.event_var_ppm), r.event_before_expiry);
      const got = {
        sigma: e.sigma.toString(),
        w: e.w.toString(),
        call: e.pair.call.toString(),
        put: e.pair.put.toString(),
        call_delta: e.pair.callDelta.toString(),
        put_delta: e.pair.putDelta.toString(),
      };
      expect(got, JSON.stringify(r)).toEqual({
        sigma: r.sigma,
        w: r.w,
        call: r.call,
        put: r.put,
        call_delta: r.call_delta,
        put_delta: r.put_delta,
      });
    }
  });

  it("strike_at", () =>
    bs.strike_at!.forEach((r) =>
      expectRow(r, run(() => strikeAt(B(r.ref_price), Number(r.idx), Number(r.spacing_bps))), "strike_at"),
    ));
  it("leverage", () =>
    bs.leverage!.forEach((r) => {
      const got = run(() => {
        checkLeverage(Number(r.side) as Side, B(r.S), B(r.K), Number(r.max_lev));
        return 1n;
      });
      expect(got.err === undefined, JSON.stringify(r)).toBe(r.ok);
      if (!r.ok) expect(got.err).toBe("LeverageOutOfBounds");
    }));
  it("model_value_usdc", () =>
    bs.model_value_usdc!.forEach((r) =>
      expectRow(r, run(() => modelValueUsdc(Number(r.side) as Side, B(r.S), B(r.K), B(r.w), B(r.qty))), "model"),
    ));
  it("ask_usdc", () =>
    bs.ask_usdc!.forEach((r) =>
      expectRow(
        r,
        run(() => askUsdc(B(r.model), B(r.intrinsic), B(r.notional_usdc), B(r.spread_bps), B(r.min_fee_bps), B(r.funding_addon_usdc))),
        "ask",
      ),
    ));
  it("bid_usdc", () =>
    bs.bid_usdc!.forEach((r) =>
      expectRow(r, run(() => bidUsdc(B(r.model), B(r.intrinsic), B(r.notional_usdc), B(r.spread_bps), B(r.min_fee_bps))), "bid"),
    ));
  it("funding_addon_usdc", () =>
    bs.funding_addon_usdc!.forEach((r) =>
      expectRow(
        r,
        run(() => fundingAddonUsdc(B(r.notional_usdc), B(r.delta_abs), B(r.rate_ppm_per_hour), B(r.secs))),
        "funding",
      ),
    ));
  it("payoff_usdc", () =>
    bs.payoff_usdc!.forEach((r) =>
      expectRow(r, run(() => payoffUsdc(Number(r.side) as Side, B(r.K), B(r.settle), B(r.qty))), "payoff"),
    ));
});

describe("mulDiv", () => {
  it("rounds and overflows like the program", () => {
    expect(mulDiv(7n, 3n, 2n, "floor")).toBe(10n);
    expect(mulDiv(7n, 3n, 2n, "ceil")).toBe(11n);
    expect(() => mulDiv(1n << 127n, 4n, 1n, "floor")).toThrow(UnwickedError);
    expect(() => mulDiv(1n, 1n, 0n, "floor")).toThrow(UnwickedError);
  });
});
