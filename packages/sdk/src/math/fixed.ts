/**
 * BigInt mirror of programs/unwicked/src/math/fixed.rs. Every function is the
 * same integer recipe as the Rust code (Q60 internals, floor shifts, signed
 * division truncating toward zero), so results match the program bit for bit.
 * Dependency-free on purpose: the widget imports this module alone.
 */
import { UnwickedError } from "./errors.js";

export const FP = 1_000_000_000_000n;
export const U64_MAX = (1n << 64n) - 1n;
export const U128_MAX = (1n << 128n) - 1n;
export const I128_MAX = (1n << 127n) - 1n;
export const I128_MIN = -(1n << 127n);

const Q60 = 1n << 60n;
const R100 = ((1n << 100n) + FP / 2n) / FP;
const R103 = ((1n << 103n) + FP / 2n) / FP;
const LN2_Q60 =
  ((69_314_718_055_994_530_942n << 60n) + 50_000_000_000_000_000_000n) / 100_000_000_000_000_000_000n;
const INV_LN2_Q60 =
  ((14_426_950_408_889_634_074n << 60n) + 5_000_000_000_000_000_000n) / 10_000_000_000_000_000_000n;
const SQRT2_Q60 =
  ((141_421_356_237_309_504_880n << 60n) + 50_000_000_000_000_000_000n) / 100_000_000_000_000_000_000n;
const CDF_CUT = 7_071_067_811_865n;

const LN_TERMS = 8;
const INV_ODD: bigint[] = Array.from({ length: LN_TERMS }, (_, n) => {
  const d = BigInt(2 * n + 1);
  return (Q60 + d / 2n) / d;
});
const EXP_DEG = 12;
const INV_FACT: bigint[] = (() => {
  const a: bigint[] = [Q60];
  let f = 1n;
  for (let n = 1; n <= EXP_DEG; n++) {
    f *= BigInt(n);
    a.push((Q60 + f / 2n) / f);
  }
  return a;
})();

export function overflow(): UnwickedError {
  return new UnwickedError("MathOverflow");
}

/** Throws MathOverflow unless 0 <= x <= u128::MAX (a checked u128 result). */
export function u128(x: bigint): bigint {
  if (x < 0n || x > U128_MAX) throw overflow();
  return x;
}
/** Throws MathOverflow unless x fits i128. */
export function i128(x: bigint): bigint {
  if (x < I128_MIN || x > I128_MAX) throw overflow();
  return x;
}
export function u64(x: bigint): bigint {
  if (x < 0n || x > U64_MAX) throw overflow();
  return x;
}
export function satU64(x: bigint): bigint {
  return x > U64_MAX ? U64_MAX : x;
}

export function bitLen(x: bigint): number {
  return x === 0n ? 0 : x.toString(2).length;
}

export function absBig(x: bigint): bigint {
  return x < 0n ? -x : x;
}

/** floor(a * b / FP); overflow of a*b -> MathOverflow. */
export function fpMul(a: bigint, b: bigint): bigint {
  return u128(a * b) / FP;
}
/** ceil(a * b / FP). */
export function fpMulCeil(a: bigint, b: bigint): bigint {
  const p = u128(a * b);
  return p / FP + (p % FP !== 0n ? 1n : 0n);
}
/** floor(a * FP / b); b == 0 or overflow -> MathOverflow. */
export function fpDiv(a: bigint, b: bigint): bigint {
  if (b === 0n) throw overflow();
  return u128(a * FP) / b;
}
/** ceil(a * FP / b). */
export function fpDivCeil(a: bigint, b: bigint): bigint {
  if (b === 0n) throw overflow();
  const n = u128(a * FP);
  return n / b + (n % b !== 0n ? 1n : 0n);
}

/** Natural log of a positive FP value; signed FP result. x == 0 -> MathOverflow. */
export function lnFp(x: bigint): bigint {
  if (x <= 0n) throw overflow();
  u128(x);
  const b = bitLen(x);
  const xn = b <= 64 ? x << BigInt(64 - b) : x >> BigInt(b - 64);
  const q = xn * R103;
  const s = bitLen(q) - 61;
  let m = q >> BigInt(s);
  let k = s + b - 107;
  if (m > SQRT2_Q60) {
    m >>= 1n;
    k += 1;
  }
  const z = ((m - Q60) << 60n) / (m + Q60); // truncating signed division
  const z2 = (z * z) >> 60n;
  let p = INV_ODD[LN_TERMS - 1]!;
  for (let n = LN_TERMS - 2; n >= 0; n--) p = INV_ODD[n]! + ((p * z2) >> 60n);
  const sum = (z * p) >> 60n;
  const lnQ = BigInt(k) * LN2_Q60 + 2n * sum;
  return (lnQ * FP + (1n << 59n)) >> 60n;
}

/** e^x for x in Q60 (|x| <= 40) as (t, k): e^x = (t / 2^60) * 2^k. */
function expParts(xQ: bigint): [bigint, number] {
  const k = (xQ * INV_LN2_Q60 + (1n << 119n)) >> 120n;
  const r = xQ - k * LN2_Q60;
  let t = INV_FACT[EXP_DEG]!;
  for (let n = EXP_DEG - 1; n >= 0; n--) t = INV_FACT[n]! + ((t * r) >> 60n);
  return [t, Number(k)];
}

/** e^x for signed FP x. x > 40*FP -> MathOverflow; x < -40*FP -> 0. */
export function expFp(x: bigint): bigint {
  if (x > 40n * FP) throw overflow();
  if (x < -40n * FP) return 0n;
  const xQ = (x * R100 + (1n << 39n)) >> 40n;
  const [t, k] = expParts(xQ);
  const sh = BigInt(60 - k);
  return (t * FP + (1n << (sh - 1n))) >> sh;
}

/** Exact floor integer square root. */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw overflow();
  if (n < 2n) return n;
  let x = 1n << BigInt((bitLen(n) + 1) >> 1);
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** sqrt of an FP value: floor(sqrt(x * FP)). x * FP > u128::MAX -> MathOverflow. */
export function sqrtFp(x: bigint): bigint {
  return isqrt(u128(x * FP));
}

const conv40 = (a: bigint[]) => a.map((v) => ((v << 40n) + FP / 2n) / FP);
const CDF_NUM = conv40([
  35_262_496_600n,
  700_383_064_444n,
  6_373_962_203_532n,
  33_912_866_078_383n,
  112_079_291_497_871n,
  221_213_596_169_931n,
  220_206_867_912_376n,
]);
const CDF_DEN = conv40([
  88_388_347_648n,
  1_755_667_163_183n,
  16_064_177_579_207n,
  86_780_732_202_946n,
  296_564_248_779_674n,
  637_333_633_378_831n,
  793_826_512_519_948n,
  440_413_735_824_752n,
]);

/** Standard normal CDF, result in [0, FP]. */
export function normCdfFp(x: bigint): bigint {
  const a = absBig(x);
  let tail: bigint;
  if (a >= CDF_CUT) {
    tail = 0n;
  } else {
    const aQ = (a * R100 + (1n << 39n)) >> 40n;
    const h = (aQ * aQ + (1n << 60n)) >> 61n;
    const [t, k] = expParts(-h);
    const sh = BigInt(-k);
    const e = sh === 0n ? t : (t + (1n << (sh - 1n))) >> sh;
    const a40 = aQ >> 20n;
    let num = CDF_NUM[0]!;
    for (let i = 1; i < CDF_NUM.length; i++) num = ((num * a40) >> 40n) + CDF_NUM[i]!;
    let den = CDF_DEN[0]!;
    for (let i = 1; i < CDF_DEN.length; i++) den = ((den * a40) >> 40n) + CDF_DEN[i]!;
    const q60 = (e * num) / den;
    const v = (q60 * FP + (1n << 59n)) >> 60n;
    tail = v < FP / 2n ? v : FP / 2n;
  }
  return x < 0n ? tail : FP - tail;
}
