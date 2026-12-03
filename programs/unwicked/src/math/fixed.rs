//! Deterministic integer fixed-point math (no floats), scale `FP` = 1e12.
//!
//! The TypeScript SDK re-implements these exact integer algorithms with
//! BigInt. Internally everything runs in binary fixed point (Q60 = 2^60 is
//! 1.0; Q40 for the cdf polynomials) so that rescaling is a multiply + shift
//! instead of a 128-bit division (software-emulated and expensive on SBF).
//! Conventions: `>>` on signed values is an arithmetic (floor) shift; signed
//! `/` truncates toward zero; unsigned `/` floors. Decimal -> binary
//! conversion multiplies by a precomputed rounded reciprocal of FP
//! (`R100 = round(2^100 / FP)`, `R103 = round(2^103 / FP)`).
use anchor_lang::prelude::*;

use crate::errors::UnwickedError;

/// Fixed-point unit: 1.0 == 1e12.
pub const FP: u128 = 1_000_000_000_000;

const FP_I: i128 = FP as i128;
/// 1.0 in Q60.
const Q60: i128 = 1 << 60;
/// round(2^100 / FP) and round(2^103 / FP).
const R100: u128 = ((1u128 << 100) + FP / 2) / FP;
const R103: u128 = ((1u128 << 103) + FP / 2) / FP;
/// ln(2) in Q60 (from ln2 * 1e20 = 69314718055994530942).
const LN2_Q60: i128 = (((69_314_718_055_994_530_942u128 << 60) + 50_000_000_000_000_000_000)
    / 100_000_000_000_000_000_000) as i128;
/// 1/ln(2) in Q60 (from 1.4426950408889634074 * 1e19).
const INV_LN2_Q60: i128 = (((14_426_950_408_889_634_074u128 << 60) + 5_000_000_000_000_000_000)
    / 10_000_000_000_000_000_000) as i128;
/// sqrt(2) in Q60 (from 1.41421356237309504880 * 1e20).
const SQRT2_Q60: i128 = (((141_421_356_237_309_504_880u128 << 60) + 50_000_000_000_000_000_000)
    / 100_000_000_000_000_000_000) as i128;
/// |x| from which the normal tail is below 1.3e-12 (7.071067811865 at 1e12).
const CDF_CUT: u128 = 7_071_067_811_865;

/// round(2^60 / (2n+1)) for n = 0..8 (atanh series coefficients).
const LN_TERMS: usize = 8;
const INV_ODD: [i128; LN_TERMS] = {
    let mut a = [0i128; LN_TERMS];
    let mut n = 0;
    while n < LN_TERMS {
        let d = (2 * n + 1) as i128;
        a[n] = (Q60 + d / 2) / d;
        n += 1;
    }
    a
};
/// round(2^60 / n!) for n = 0..=12 (Taylor coefficients).
const EXP_DEG: usize = 12;
const INV_FACT: [i128; EXP_DEG + 1] = {
    let mut a = [Q60; EXP_DEG + 1];
    let mut f: i128 = 1;
    let mut n = 1;
    while n <= EXP_DEG {
        f *= n as i128;
        a[n] = (Q60 + f / 2) / f;
        n += 1;
    }
    a
};

fn overflow() -> Error {
    error!(UnwickedError::MathOverflow)
}

/// Unchecked 128-bit multiplies for the hot paths. The release profile has
/// `overflow-checks = true`, which turns every `*` into a slow checked 128-bit
/// multiply on SBF. Every call site is range-bounded (see the doc comments);
/// host debug builds assert no overflow happens.
#[inline(always)]
fn wm(a: i128, b: i128) -> i128 {
    debug_assert!(a.checked_mul(b).is_some());
    a.wrapping_mul(b)
}
#[inline(always)]
fn wmu(a: u128, b: u128) -> u128 {
    debug_assert!(a.checked_mul(b).is_some());
    a.wrapping_mul(b)
}

/// floor(a * b / FP). Overflow of `a * b` -> MathOverflow.
pub fn fp_mul(a: u128, b: u128) -> Result<u128> {
    Ok(a.checked_mul(b).ok_or_else(overflow)? / FP)
}

/// ceil(a * b / FP). Overflow of `a * b` -> MathOverflow.
pub fn fp_mul_ceil(a: u128, b: u128) -> Result<u128> {
    let p = a.checked_mul(b).ok_or_else(overflow)?;
    Ok(p / FP + (p % FP != 0) as u128)
}

/// floor(a * FP / b). `b == 0` or overflow of `a * FP` -> MathOverflow.
pub fn fp_div(a: u128, b: u128) -> Result<u128> {
    if b == 0 {
        return Err(overflow());
    }
    Ok(a.checked_mul(FP).ok_or_else(overflow)? / b)
}

/// ceil(a * FP / b). `b == 0` or overflow of `a * FP` -> MathOverflow.
pub fn fp_div_ceil(a: u128, b: u128) -> Result<u128> {
    if b == 0 {
        return Err(overflow());
    }
    let n = a.checked_mul(FP).ok_or_else(overflow)?;
    Ok(n / b + (n % b != 0) as u128)
}

/// Natural log of a positive FP value; result is signed FP.
///
/// Algorithm (one 128-bit division in total):
/// 1. b = bitlen(x); x_n = x << (64-b) or x >> (b-64) (top 64 bits, in
///    [2^63, 2^64)). q = x_n * R103 (< 2^128), sq = bitlen(q), s = sq - 61,
///    m = q >> s in [2^60, 2^61) i.e. m/2^60 in [1,2), exponent
///    k = s + b - 107 so that x/FP = (m/2^60) * 2^k. If m > SQRT2_Q60 then
///    m >>= 1, k += 1 (m/2^60 in [sqrt2/2, sqrt2]).
/// 2. z = ((m - Q60) * 2^60) / (m + Q60) (truncating signed division, Q60),
///    z2 = (z*z) >> 60. ln(m) = 2 * z * P(z2) with the 8-term atanh series
///    P(w) = 1 + w/3 + w^2/5 + ... + w^7/15 by Horner:
///    p = INV_ODD[7]; for n = 6..=0: p = INV_ODD[n] + ((p*z2) >> 60);
///    sum = (z*p) >> 60.
/// 3. ln_q = k * LN2_Q60 + 2*sum; result = (ln_q * FP + 2^59) >> 60.
/// `x == 0` -> MathOverflow.
pub fn ln_fp(x: u128) -> Result<i128> {
    if x == 0 {
        return Err(overflow());
    }
    let b = 128 - x.leading_zeros() as i32;
    let xn = if b <= 64 {
        x << (64 - b)
    } else {
        x >> (b - 64)
    };
    let q = wmu(xn, R103);
    let s = 128 - q.leading_zeros() as i32 - 61;
    let mut m = (q >> s) as i128;
    let mut k = s + b - 107;
    if m > SQRT2_Q60 {
        m >>= 1;
        k += 1;
    }
    let z = ((m - Q60) << 60) / (m + Q60);
    let z2 = wm(z, z) >> 60;
    let mut p = INV_ODD[LN_TERMS - 1];
    for n in (0..LN_TERMS - 1).rev() {
        p = INV_ODD[n] + (wm(p, z2) >> 60);
    }
    let sum = wm(z, p) >> 60;
    let ln_q = wm(k as i128, LN2_Q60) + 2 * sum;
    Ok((wm(ln_q, FP_I) + (1 << 59)) >> 60)
}

/// e^x for x in Q60 (|x| <= 40) as (t, k) with e^x = (t / 2^60) * 2^k.
/// k = (x*INV_LN2 + 2^119) >> 120 (nearest integer to x/ln2), r = x - k*LN2
/// (|r| ~<= ln2/2), t = degree-12 Taylor of e^r by Horner:
/// t = INV_FACT[12]; for n = 11..=0: t = INV_FACT[n] + ((t*r) >> 60).
fn exp_parts(x_q: i128) -> (i128, i32) {
    let k = ((wm(x_q, INV_LN2_Q60) + (1i128 << 119)) >> 120) as i32;
    let r = x_q - wm(k as i128, LN2_Q60);
    let mut t = INV_FACT[EXP_DEG];
    for n in (0..EXP_DEG).rev() {
        t = INV_FACT[n] + (wm(t, r) >> 60);
    }
    (t, k)
}

/// e^x for signed FP x; result is FP. No division.
///
/// x_q = (x * R100 + 2^39) >> 40 (Q60), then `exp_parts`; result =
/// (t * FP + 2^(sh-1)) >> sh with sh = 60 - k (rounds half up).
/// `x > 40 * FP` -> MathOverflow; `x < -40 * FP` -> 0.
pub fn exp_fp(x: i128) -> Result<u128> {
    if x > 40 * FP_I {
        return Err(overflow());
    }
    if x < -40 * FP_I {
        return Ok(0);
    }
    let x_q = (wm(x, R100 as i128) + (1i128 << 39)) >> 40;
    let (t, k) = exp_parts(x_q);
    // |x| <= 40 => k in [-58, 58] => sh in [2, 118]
    let sh = (60 - k) as u32;
    Ok((wmu(t as u128, FP) + (1u128 << (sh - 1))) >> sh)
}

/// Exact floor sqrt of a u64, digit-by-digit (shift/subtract, native 64-bit
/// ops, at most 32 iterations).
fn isqrt64(mut n: u64) -> u64 {
    if n == 0 {
        return 0;
    }
    let mut res = 0u64;
    let mut bit = 1u64 << ((63 - n.leading_zeros()) & !1);
    while bit != 0 {
        if n >= res + bit {
            n -= res + bit;
            res = (res >> 1) + bit;
        } else {
            res >>= 1;
        }
        bit >>= 2;
    }
    res
}

/// Exact floor integer square root of a u128 (the result is the exact floor,
/// so any implementation, e.g. a BigInt Newton loop, gives the same value).
/// Algorithm: if n < 2^64 use `isqrt64`. Otherwise s = ceil((bitlen-64)/2),
/// r0 = isqrt64(n >> 2s) << s (relative error < 2^-31), one Newton step
/// y = (r0 + n / r0) >> 1 (y is floor(sqrt n) or floor(sqrt n) + 1), then
/// decrement y while y*y > n.
fn isqrt(n: u128) -> u128 {
    let nb = 128 - n.leading_zeros();
    if nb <= 64 {
        return isqrt64(n as u64) as u128;
    }
    let s = (nb - 64 + 1) / 2;
    let r0 = (isqrt64((n >> (2 * s)) as u64) as u128) << s;
    let mut y = (r0 + n / r0) >> 1;
    while y.checked_mul(y).map_or(true, |sq| sq > n) {
        y -= 1;
    }
    y
}

/// sqrt of an FP value: floor(sqrt(x * FP)) (exact for perfect squares).
/// `x * FP` overflowing u128 (x > ~3.4e26 raw) -> MathOverflow.
pub fn sqrt_fp(x: u128) -> Result<u128> {
    Ok(isqrt(x.checked_mul(FP).ok_or_else(overflow)?))
}

const fn conv40<const N: usize>(a: [u128; N]) -> [u128; N] {
    let mut o = [0u128; N];
    let mut i = 0;
    while i < N {
        o[i] = ((a[i] << 40) + FP / 2) / FP;
        i += 1;
    }
    o
}

// Hart (1968) / West double-precision coefficients, rounded to 1e12 and then
// converted to Q40 at compile time.
const CDF_NUM: [u128; 7] = conv40([
    35_262_496_600,
    700_383_064_444,
    6_373_962_203_532,
    33_912_866_078_383,
    112_079_291_497_871,
    221_213_596_169_931,
    220_206_867_912_376,
]);
const CDF_DEN: [u128; 8] = conv40([
    88_388_347_648,
    1_755_667_163_183,
    16_064_177_579_207,
    86_780_732_202_946,
    296_564_248_779_674,
    637_333_633_378_831,
    793_826_512_519_948,
    440_413_735_824_752,
]);

/// Standard normal CDF, result in [0, FP]. No u128 division except one.
///
/// Algorithm: Hart/West rational approximation of the upper tail
/// Q(a) = exp(-a^2/2) * P6(a) / P7(a), a = |x|:
/// a_q = (a*R100 + 2^39) >> 40 (Q60); h = (a_q^2 + 2^60) >> 61 (= a^2/2,
/// Q60); e = exp_parts(-h) rounded to Q60 (k <= 0 because -h <= 0, so the
/// right shift is by at most 36 bits); P6/P7 by Horner in Q40 with
/// a40 = a_q >> 20: p = ((p*a40) >> 40) + c; q60 = e * P6 / P7 (the only
/// division); tail = (q60 * FP + 2^59) >> 60, clamped to FP/2. cdf = tail for
/// x < 0 and FP - tail for x >= 0 (cdf(x) + cdf(-x) == FP exactly). For
/// a >= 7.071067811865 the tail is < 1.3e-12 and the result is 0 / FP.
pub fn norm_cdf_fp(x: i128) -> u128 {
    let a = x.unsigned_abs();
    let tail = if a >= CDF_CUT {
        0
    } else {
        let a_q = (wmu(a, R100) + (1u128 << 39)) >> 40;
        let h = ((wmu(a_q, a_q) + (1u128 << 60)) >> 61) as i128;
        let (t, k) = exp_parts(-h);
        debug_assert!((-36..=0).contains(&k));
        let sh = (-k) as u32;
        let e = if sh == 0 {
            t as u128
        } else {
            ((t as u128) + (1u128 << (sh - 1))) >> sh
        };
        let a40 = a_q >> 20;
        let mut num = CDF_NUM[0];
        for c in &CDF_NUM[1..] {
            num = (wmu(num, a40) >> 40) + c;
        }
        let mut den = CDF_DEN[0];
        for c in &CDF_DEN[1..] {
            den = (wmu(den, a40) >> 40) + c;
        }
        let q60 = wmu(e, num) / den;
        ((wmu(q60, FP) + (1u128 << 59)) >> 60).min(FP / 2)
    };
    if x < 0 {
        tail
    } else {
        FP - tail
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const F: f64 = 1e12;

    fn cdf_ref(x: f64) -> f64 {
        0.5 * libm::erfc(-x / core::f64::consts::SQRT_2)
    }

    #[test]
    fn ln_matches_f64() {
        let mut max_rel = 0f64;
        for i in 0..200 {
            let e = -6.0 + 12.0 * (i as f64) / 199.0;
            let raw = (libm::pow(10.0, e) * F).round() as u128;
            let want = libm::log(raw as f64 / F) * F;
            let got = ln_fp(raw).unwrap() as f64;
            let err = (got - want).abs();
            let rel = err / want.abs().max(1.0);
            max_rel = max_rel.max(rel);
            assert!(
                rel <= 1e-10 || err <= 2.0,
                "ln raw={raw} got={got} want={want}"
            );
        }
        println!("ln max rel err {max_rel:e}");
        assert_eq!(ln_fp(FP).unwrap(), 0);
        assert!(ln_fp(0).is_err());
    }

    #[test]
    fn ln_extremes_no_overflow() {
        for raw in [
            1u128,
            2,
            3,
            FP - 1,
            FP + 1,
            1u128 << 64,
            (1u128 << 64) + 1,
            1u128 << 100,
            (1u128 << 100) + 1,
            u128::MAX / 3,
            u128::MAX,
        ] {
            let want = libm::log(raw as f64 / F) * F;
            let got = ln_fp(raw).unwrap() as f64;
            assert!(
                (got - want).abs() <= 1e-10 * want.abs().max(1.0) + 2.0,
                "ln raw={raw} got={got} want={want}"
            );
        }
    }
    #[test]
    fn exp_matches_f64() {
        let mut max_rel = 0f64;
        let mut max_abs = 0f64;
        for i in -3000..=3000i128 {
            let raw = i * (FP as i128) / 100;
            let want = libm::exp(raw as f64 / F) * F;
            let got = exp_fp(raw).unwrap() as f64;
            let err = (got - want).abs();
            let rel = err / want.max(1.0);
            max_abs = max_abs.max(err);
            if want >= 1e12 {
                max_rel = max_rel.max(rel);
            }
            assert!(
                rel <= 1e-10 || err <= 1.0,
                "exp raw={raw} got={got} want={want}"
            );
        }
        println!("exp max rel err (outputs >= 1.0) {max_rel:e}; max abs err {max_abs:.3} raw");
        assert_eq!(exp_fp(0).unwrap(), FP);
        assert_eq!(exp_fp(-100 * FP as i128).unwrap(), 0);
        assert!(exp_fp(41 * FP as i128).is_err());
        assert!(exp_fp(40 * FP as i128).is_ok());
    }

    #[test]
    fn isqrt_exact_floor() {
        let mut s: u64 = 12345;
        let mut rnd = move || {
            s ^= s >> 12;
            s ^= s << 25;
            s ^= s >> 27;
            s.wrapping_mul(0x2545_F491_4F6C_DD1D)
        };
        let mut cases: Vec<u128> = vec![
            0,
            1,
            2,
            3,
            4,
            15,
            16,
            u64::MAX as u128,
            (u64::MAX as u128) + 1,
            u128::MAX,
            u128::MAX - 1,
            1u128 << 127,
            (1u128 << 126) - 1,
        ];
        for _ in 0..20000 {
            let bits = 1 + rnd() % 128;
            let v = (((rnd() as u128) << 64) | rnd() as u128) >> (128 - bits);
            cases.push(v);
        }
        for n in cases {
            let r = isqrt(n);
            assert!(r.checked_mul(r).map_or(false, |sq| sq <= n), "too big {n}");
            assert!(
                (r + 1).checked_mul(r + 1).map_or(true, |sq| sq > n),
                "too small {n}"
            );
        }
    }
    #[test]
    fn sqrt_exact_squares() {
        assert_eq!(sqrt_fp(4 * FP).unwrap(), 2 * FP);
        assert_eq!(sqrt_fp(0).unwrap(), 0);
        assert_eq!(sqrt_fp(FP).unwrap(), FP);
        assert_eq!(sqrt_fp(2 * FP).unwrap(), 1_414_213_562_373);
        for k in [1u128, 3, 7, 1000, 123_456] {
            assert_eq!(sqrt_fp(k * k * FP).unwrap(), k * FP);
        }
        // huge input does not panic
        assert!(sqrt_fp(u128::MAX).is_err());
        assert!(sqrt_fp(u128::MAX / FP).is_ok());
    }

    #[test]
    fn cdf_matches_f64() {
        let mut max_abs = 0f64;
        for i in -800..=800i128 {
            let raw = i * (FP as i128) / 100;
            let want = cdf_ref(raw as f64 / F);
            let got = norm_cdf_fp(raw) as f64 / F;
            let err = (got - want).abs();
            max_abs = max_abs.max(err);
            assert!(err <= 1e-8, "cdf raw={raw} got={got} want={want}");
        }
        println!("cdf max abs err {max_abs:e}");
        let half = norm_cdf_fp(0) as i128;
        assert!((half - (FP / 2) as i128).abs() <= 1);
        assert_eq!(norm_cdf_fp(-40 * FP as i128), 0);
        assert_eq!(norm_cdf_fp(40 * FP as i128), FP);
        assert_eq!(norm_cdf_fp(i128::MIN), 0);
        assert_eq!(norm_cdf_fp(i128::MAX), FP);
    }

    #[test]
    fn cdf_monotone() {
        let mut prev = 0u128;
        // 1e-3 steps over [-9, 9]
        for i in -9000..=9000i128 {
            let v = norm_cdf_fp(i * (FP as i128) / 1000);
            assert!(v >= prev, "not monotone at {i}: {v} < {prev}");
            assert!(v <= FP);
            prev = v;
        }
        // symmetry
        for i in 0..=800i128 {
            let x = i * (FP as i128) / 100;
            assert_eq!(norm_cdf_fp(x) + norm_cdf_fp(-x), FP);
        }
    }

    #[test]
    fn mul_div_rounding() {
        assert_eq!(fp_mul(2 * FP, 3 * FP).unwrap(), 6 * FP);
        assert_eq!(fp_mul(1, 1).unwrap(), 0);
        assert_eq!(fp_mul_ceil(1, 1).unwrap(), 1);
        assert_eq!(fp_mul_ceil(FP, FP).unwrap(), FP);
        assert_eq!(fp_div(FP, 3 * FP).unwrap(), 333_333_333_333);
        assert_eq!(fp_div_ceil(FP, 3 * FP).unwrap(), 333_333_333_334);
        assert_eq!(fp_div_ceil(6 * FP, 3 * FP).unwrap(), 2 * FP);
        assert!(fp_div(1, 0).is_err());
        assert!(fp_div_ceil(1, 0).is_err());
        assert!(fp_mul(u128::MAX, 2).is_err());
        assert!(fp_div(u128::MAX, 1).is_err());
    }

    /// Writes tests/vectors/math.json when EMIT_VECTORS=1 (inputs are raw
    /// fixed-point integers; the TS SDK must reproduce `out` exactly).
    #[test]
    fn emit_vectors() {
        if std::env::var("EMIT_VECTORS").ok().as_deref() != Some("1") {
            return;
        }
        // Deterministic xorshift64* so the file is reproducible.
        let mut s: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut rnd = move || {
            s ^= s >> 12;
            s ^= s << 25;
            s ^= s >> 27;
            s.wrapping_mul(0x2545_F491_4F6C_DD1D)
        };
        let fp = FP as i128;
        let mut ln_in: Vec<u128> = vec![
            0,
            1,
            2,
            999,
            1_000_000,
            FP / 2,
            FP - 1,
            FP,
            FP + 1,
            2 * FP,
            1_414_213_562_373,
            1_414_213_562_374,
            3 * FP,
            10 * FP,
            1_000_000 * FP,
            123_456_789 * FP,
        ];
        for i in 0..45 {
            let e = -6.0 + 12.0 * (i as f64) / 44.0;
            ln_in.push((libm::pow(10.0, e) * F).round() as u128);
        }
        let mut exp_in: Vec<i128> = vec![
            -40 * fp,
            -41 * fp,
            41 * fp,
            40 * fp + 1,
            -30 * fp,
            -fp,
            -1,
            0,
            1,
            fp,
            2 * fp,
            10 * fp,
            40 * fp,
            693_147_180_559,
            693_147_180_560,
            -693_147_180_560,
        ];
        for _ in 0..46 {
            exp_in.push((rnd() % 70_000_000_000_000) as i128 - 30 * fp);
        }
        let mut sqrt_in: Vec<u128> = vec![
            0,
            1,
            2,
            3,
            999_999,
            FP / 4,
            FP,
            2 * FP,
            4 * FP,
            9 * FP,
            1_000_000 * FP,
            1_000_000_000_000 * FP,
            u128::MAX / FP,
            u128::MAX / FP + 1,
        ];
        for k in [3u128, 7, 1000] {
            sqrt_in.push(k * k * FP);
        }
        for _ in 0..33 {
            sqrt_in.push((rnd() as u128) % (1_000_000_000 * FP));
        }
        let mut cdf_in: Vec<i128> = vec![
            -40 * fp,
            -8 * fp,
            -7_071_067_811_866,
            -7_071_067_811_865,
            -7_071_067_811_864,
            -fp,
            -1,
            0,
            1,
            fp,
            7_071_067_811_864,
            7_071_067_811_865,
            8 * fp,
            40 * fp,
        ];
        for i in -23..=23 {
            cdf_in.push(i * fp / 3);
        }
        for _ in 0..23 {
            cdf_in.push((rnd() % 16_000_000_000_000) as i128 - 8 * fp);
        }
        let mut bin_in: Vec<(u128, u128)> = vec![
            (0, 0),
            (1, 1),
            (FP, FP),
            (2 * FP, 3 * FP),
            (1, FP),
            (FP, 3 * FP),
            (7 * FP, 3 * FP),
            (123_456_789_012, 987_654_321_098),
            (FP, 0),
            (0, 0),
            (u128::MAX, 2),
            (u128::MAX / FP + 1, FP),
        ];
        for _ in 0..30 {
            bin_in.push((
                (rnd() as u128) % (1_000_000 * FP),
                1 + (rnd() as u128) % (1_000_000 * FP),
            ));
        }

        let err = "ERR".to_string();
        let one = |name: &str, rows: Vec<(String, String)>| -> String {
            let body: Vec<String> = rows
                .iter()
                .map(|(x, o)| {
                    if o == "ERR" {
                        format!("    {{ \"x\": \"{x}\", \"err\": \"MathOverflow\" }}")
                    } else {
                        format!("    {{ \"x\": \"{x}\", \"out\": \"{o}\" }}")
                    }
                })
                .collect();
            format!("  \"{name}\": [\n{}\n  ]", body.join(",\n"))
        };
        let two =
            |name: &str, rows: Vec<(String, String, String)>| -> String {
                let body: Vec<String> = rows.iter().map(|(x, y, o)| {
                if o == "ERR" {
                    format!("    {{ \"x\": \"{x}\", \"y\": \"{y}\", \"err\": \"MathOverflow\" }}")
                } else {
                    format!("    {{ \"x\": \"{x}\", \"y\": \"{y}\", \"out\": \"{o}\" }}")
                }
            }).collect();
                format!("  \"{name}\": [\n{}\n  ]", body.join(",\n"))
            };
        let ln_rows = ln_in
            .iter()
            .map(|&x| {
                (
                    x.to_string(),
                    ln_fp(x).map_or(err.clone(), |o| o.to_string()),
                )
            })
            .collect();
        let exp_rows = exp_in
            .iter()
            .map(|&x| {
                (
                    x.to_string(),
                    exp_fp(x).map_or(err.clone(), |o| o.to_string()),
                )
            })
            .collect();
        let sqrt_rows = sqrt_in
            .iter()
            .map(|&x| {
                (
                    x.to_string(),
                    sqrt_fp(x).map_or(err.clone(), |o| o.to_string()),
                )
            })
            .collect();
        let cdf_rows = cdf_in
            .iter()
            .map(|&x| (x.to_string(), norm_cdf_fp(x).to_string()))
            .collect();
        let mul_rows = bin_in
            .iter()
            .map(|&(a, b)| {
                (
                    a.to_string(),
                    b.to_string(),
                    fp_mul(a, b).map_or(err.clone(), |o| o.to_string()),
                )
            })
            .collect();
        let div_rows = bin_in
            .iter()
            .map(|&(a, b)| {
                (
                    a.to_string(),
                    b.to_string(),
                    fp_div(a, b).map_or(err.clone(), |o| o.to_string()),
                )
            })
            .collect();
        let json = format!(
            "{{\n{},\n{},\n{},\n{},\n{},\n{}\n}}\n",
            one("ln", ln_rows),
            one("exp", exp_rows),
            one("sqrt", sqrt_rows),
            one("norm_cdf", cdf_rows),
            two("fp_mul", mul_rows),
            two("fp_div", div_rows)
        );
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/vectors/math.json");
        std::fs::create_dir_all(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/vectors")).unwrap();
        std::fs::write(path, json).unwrap();
    }
}
