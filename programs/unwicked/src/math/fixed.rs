//! Deterministic integer fixed-point math (no floats), scale `FP` = 1e12.
//!
//! The TypeScript SDK re-implements these exact integer algorithms with
//! BigInt; every division below is integer division (truncation toward zero
//! for signed values, floor for unsigned) unless stated otherwise. Internal
//! working precision is 1e18 (`S18`) so that the final rounding to 1e12 is the
//! only visible error source.
use anchor_lang::prelude::*;

use crate::errors::UnwickedError;

/// Fixed-point unit: 1.0 == 1e12.
pub const FP: u128 = 1_000_000_000_000;

const FP_I: i128 = FP as i128;
/// Internal working scale (1e18).
const S18: i128 = 1_000_000_000_000_000_000;
/// Factor from FP scale (1e12) to the internal scale (1e18).
const UP: i128 = 1_000_000;
/// ln(2) at 1e18 scale (0.693147180559945309417...).
const LN2_18: i128 = 693_147_180_559_945_309;
/// sqrt(2) at 1e18 scale (1.414213562373095048801...).
const SQRT2_18: i128 = 1_414_213_562_373_095_049;
/// |x| from which the normal tail is below 1e-12 (7.07106781186547 at 1e12).
const CDF_CUT: u128 = 7_071_067_811_865;

fn overflow() -> Error {
    error!(UnwickedError::MathOverflow)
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

/// n / d rounded half away from zero (d > 0).
fn round_div(n: i128, d: i128) -> i128 {
    if n >= 0 {
        (n + d / 2) / d
    } else {
        -((-n + d / 2) / d)
    }
}

/// Natural log of a positive FP value; result is signed FP.
///
/// Algorithm: write x = m * 2^k with m in [sqrt(2)/2, sqrt(2)] (m kept at 1e18
/// scale; right shifts round half up, left shifts are exact; if m > SQRT2_18
/// then m >>= 1 and k += 1). With z = (m-1)/(m+1) (truncating, 1e18 scale),
/// ln m = 2 * (z + z^3/3 + z^5/5 + ... + z^17/17): exactly 9 terms, where
/// z2 = z*z/1e18 and term_{n+1} = term_n * z2 / 1e18. Result =
/// round_half_away((k * LN2_18 + 2 * sum) / 1e6). `x == 0` or `x * 1e6`
/// overflow (x > ~3.4e32 raw) -> MathOverflow.
pub fn ln_fp(x: u128) -> Result<i128> {
    if x == 0 {
        return Err(overflow());
    }
    let x18 = x.checked_mul(UP as u128).ok_or_else(overflow)?;
    let mut k: i32;
    let m: u128;
    if x >= FP {
        k = (127 - (x / FP).leading_zeros()) as i32; // floor(log2(x / FP))
        m = if k == 0 { x18 } else { (x18 + (1u128 << (k - 1))) >> k };
    } else {
        let mut j = x.leading_zeros() - FP.leading_zeros();
        if (x << j) < FP {
            j += 1;
        }
        k = -(j as i32);
        m = x18 << j;
    }
    let mut m = m as i128;
    if m > SQRT2_18 {
        m >>= 1;
        k += 1;
    }
    let z = (m - S18) * S18 / (m + S18);
    let z2 = z * z / S18;
    let mut term = z;
    let mut sum: i128 = 0;
    for n in 0..9i128 {
        sum += term / (2 * n + 1);
        term = term * z2 / S18;
    }
    Ok(round_div(k as i128 * LN2_18 + 2 * sum, UP))
}

/// e^x for signed FP x; result is FP.
///
/// Algorithm: x18 = x * 1e6; k = floor((x18 + LN2_18/2) / LN2_18) (Euclidean),
/// r = x18 - k * LN2_18 (|r| <= ln2/2). e^r by a fixed 16-step Horner
/// evaluation of the Taylor series: t = 1e18; for n = 16..=1:
/// t = 1e18 + t * r / (n * 1e18) (truncating). Result is t * 2^k / 1e6
/// rounded half up. `x > 40 * FP` -> MathOverflow; `x < -40 * FP` -> 0.
pub fn exp_fp(x: i128) -> Result<u128> {
    if x > 40 * FP_I {
        return Err(overflow());
    }
    if x < -40 * FP_I {
        return Ok(0);
    }
    let x18 = x * UP;
    let k = (x18 + LN2_18 / 2).div_euclid(LN2_18);
    let r = x18 - k * LN2_18;
    let mut t = S18;
    for n in (1..=16i128).rev() {
        t = S18 + t * r / (n * S18);
    }
    let t = t as u128;
    let up = UP as u128;
    if k >= 0 {
        Ok(((t << k) + up / 2) / up)
    } else {
        let d = up << ((-k) as u32);
        Ok((t + d / 2) / d)
    }
}

/// Floor integer square root (Newton from a power-of-two upper bound; the
/// result is the exact floor so iteration count does not affect it).
fn isqrt(n: u128) -> u128 {
    if n < 2 {
        return n;
    }
    let mut x = 1u128 << ((128 - n.leading_zeros() + 1) / 2);
    loop {
        let y = (x + n / x) / 2;
        if y >= x {
            return x;
        }
        x = y;
    }
}

/// sqrt of an FP value, floor(sqrt(x * FP)) i.e. exact for perfect squares.
/// If `x * FP` overflows u128 (x > ~3.4e26 raw) it falls back to
/// isqrt(x) * 1e6, which is within 1e6 raw of the true value.
pub fn sqrt_fp(x: u128) -> u128 {
    match x.checked_mul(FP) {
        Some(p) => isqrt(p),
        None => isqrt(x) * 1_000_000,
    }
}

// Hart (1968) / West double-precision coefficients, rounded to 1e12 scale.
const CDF_NUM: [u128; 7] = [
    35_262_496_600,
    700_383_064_444,
    6_373_962_203_532,
    33_912_866_078_383,
    112_079_291_497_871,
    221_213_596_169_931,
    220_206_867_912_376,
];
const CDF_DEN: [u128; 8] = [
    88_388_347_648,
    1_755_667_163_183,
    16_064_177_579_207,
    86_780_732_202_946,
    296_564_248_779_674,
    637_333_633_378_831,
    793_826_512_519_948,
    440_413_735_824_752,
];

/// Standard normal CDF, result in [0, FP].
///
/// Algorithm: Hart/West rational approximation of the upper tail
/// Q(a) = exp(-a^2/2) * P6(a) / P7(a) for a = |x|, with P6/P7 evaluated by
/// Horner at 1e12 scale (`p = p * a / FP + c`, floor). exp argument is
/// round_half_up(a^2 / 2) from `exp_fp`. Q is clamped to FP/2; cdf = Q for
/// x < 0 and FP - Q for x >= 0 (so cdf(x) + cdf(-x) == FP exactly). For
/// a >= 7.071067811865 the tail is < 1.3e-12 and the result is 0 / FP.
/// Max abs error vs erfc is ~1e-12 (checked < 1e-8 in tests).
pub fn norm_cdf_fp(x: i128) -> u128 {
    let a = x.unsigned_abs();
    let q = if a >= CDF_CUT {
        0
    } else {
        let e = exp_fp(-(((a * a + FP) / (2 * FP)) as i128)).unwrap_or(0);
        let mut num = CDF_NUM[0];
        for c in &CDF_NUM[1..] {
            num = num * a / FP + c;
        }
        let mut den = CDF_DEN[0];
        for c in &CDF_DEN[1..] {
            den = den * a / FP + c;
        }
        (e * num / FP * FP / den).min(FP / 2)
    };
    if x < 0 {
        q
    } else {
        FP - q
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
            assert!(rel <= 1e-10 || err <= 2.0, "ln raw={raw} got={got} want={want}");
        }
        println!("ln max rel err {max_rel:e}");
        assert_eq!(ln_fp(FP).unwrap(), 0);
        assert!(ln_fp(0).is_err());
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
            assert!(rel <= 1e-10 || err <= 1.0, "exp raw={raw} got={got} want={want}");
        }
        println!("exp max rel err (outputs >= 1.0) {max_rel:e}; max abs err {max_abs:.3} raw");
        assert_eq!(exp_fp(0).unwrap(), FP);
        assert_eq!(exp_fp(-100 * FP as i128).unwrap(), 0);
        assert!(exp_fp(41 * FP as i128).is_err());
        assert!(exp_fp(40 * FP as i128).is_ok());
    }

    #[test]
    fn sqrt_exact_squares() {
        assert_eq!(sqrt_fp(4 * FP), 2 * FP);
        assert_eq!(sqrt_fp(0), 0);
        assert_eq!(sqrt_fp(FP), FP);
        assert_eq!(sqrt_fp(2 * FP), 1_414_213_562_373);
        for k in [1u128, 3, 7, 1000, 123_456] {
            assert_eq!(sqrt_fp(k * k * FP), k * FP);
        }
        // huge input does not panic
        let _ = sqrt_fp(u128::MAX);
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
        let mut ln_in: Vec<u128> = vec![1, 2, 999, 1_000_000, FP / 2, FP - 1, FP, FP + 1, 2 * FP,
            1_414_213_562_373, 1_414_213_562_374, 3 * FP, 10 * FP, 1_000_000 * FP, 123_456_789 * FP];
        for i in 0..45 {
            let e = -6.0 + 12.0 * (i as f64) / 44.0;
            ln_in.push((libm::pow(10.0, e) * F).round() as u128);
        }
        let mut exp_in: Vec<i128> = vec![-40 * fp, -41 * fp, -30 * fp, -fp, -1, 0, 1, fp, 2 * fp, 10 * fp, 40 * fp,
            693_147_180_559, 693_147_180_560, -693_147_180_560];
        for _ in 0..46 {
            exp_in.push((rnd() % 70_000_000_000_000) as i128 - 30 * fp);
        }
        let mut sqrt_in: Vec<u128> = vec![0, 1, 2, 3, 999_999, FP / 4, FP, 2 * FP, 4 * FP, 9 * FP,
            1_000_000 * FP, 1_000_000_000_000 * FP, u128::MAX / FP, u128::MAX / FP + 1];
        for k in [3u128, 7, 1000] {
            sqrt_in.push(k * k * FP);
        }
        for _ in 0..33 {
            sqrt_in.push((rnd() as u128) % (1_000_000_000 * FP));
        }
        let mut cdf_in: Vec<i128> = vec![-40 * fp, -8 * fp, -7_071_067_811_866, -7_071_067_811_865, -7_071_067_811_864,
            -fp, -1, 0, 1, fp, 7_071_067_811_864, 7_071_067_811_865, 8 * fp, 40 * fp];
        for i in -23..=23 {
            cdf_in.push(i * fp / 3);
        }
        for _ in 0..23 {
            cdf_in.push((rnd() % 16_000_000_000_000) as i128 - 8 * fp);
        }
        let mut bin_in: Vec<(u128, u128)> = vec![(0, 0), (1, 1), (FP, FP), (2 * FP, 3 * FP), (1, FP), (FP, 3 * FP),
            (7 * FP, 3 * FP), (123_456_789_012, 987_654_321_098)];
        for _ in 0..30 {
            bin_in.push(((rnd() as u128) % (1_000_000 * FP), 1 + (rnd() as u128) % (1_000_000 * FP)));
        }

        let one = |name: &str, rows: Vec<(String, String)>| -> String {
            let body: Vec<String> = rows.iter()
                .map(|(x, o)| format!("    {{ \"x\": \"{x}\", \"out\": \"{o}\" }}")).collect();
            format!("  \"{name}\": [\n{}\n  ]", body.join(",\n"))
        };
        let two = |name: &str, rows: Vec<(String, String, String)>| -> String {
            let body: Vec<String> = rows.iter()
                .map(|(x, y, o)| format!("    {{ \"x\": \"{x}\", \"y\": \"{y}\", \"out\": \"{o}\" }}")).collect();
            format!("  \"{name}\": [\n{}\n  ]", body.join(",\n"))
        };
        let ln_rows = ln_in.iter().map(|&x| (x.to_string(), ln_fp(x).unwrap().to_string())).collect();
        let exp_rows = exp_in.iter().filter_map(|&x| exp_fp(x).ok().map(|o| (x.to_string(), o.to_string()))).collect();
        let sqrt_rows = sqrt_in.iter().map(|&x| (x.to_string(), sqrt_fp(x).to_string())).collect();
        let cdf_rows = cdf_in.iter().map(|&x| (x.to_string(), norm_cdf_fp(x).to_string())).collect();
        let mul_rows = bin_in.iter().map(|&(a, b)| (a.to_string(), b.to_string(), fp_mul(a, b).unwrap().to_string())).collect();
        let div_rows = bin_in.iter().filter(|&&(_, b)| b != 0)
            .map(|&(a, b)| (a.to_string(), b.to_string(), fp_div(a, b).unwrap().to_string())).collect();
        let json = format!("{{\n{},\n{},\n{},\n{},\n{},\n{}\n}}\n",
            one("ln", ln_rows), one("exp", exp_rows), one("sqrt", sqrt_rows),
            one("norm_cdf", cdf_rows), two("fp_mul", mul_rows), two("fp_div", div_rows));
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/vectors/math.json");
        std::fs::create_dir_all(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/vectors")).unwrap();
        std::fs::write(path, json).unwrap();
    }
}
