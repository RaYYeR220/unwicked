//! On-chain Black-Scholes (zero rates, no dividends) on the FP = 1e12 scale.
//!
//! Exact integer recipe (the TS SDK / Python backtest reproduce it bit-for-bit):
//! * `ln_ks = 0` if `k == s`, else `ln_fp(fp_div(k, s))` (signed). This single
//!   log is used for both the skew and d1 (d1 uses its negation; there is no
//!   separate `ln_fp(fp_div(s, k))`).
//! * `sigma = sigma_atm_ppm * 1e6 + skew_ppm * |ln_ks| / 1e6` (floor); skew is
//!   the put skew when `ln_ks < 0`, else the call skew.
//! * `w = sigma * sigma * secs / (FP * YEAR)` (single floor), plus
//!   `event_var_ppm * 1e6` when the event flag is set; `w = 0` if `secs <= 0`
//!   (the event term is dropped too).
//! * `sw = sqrt_fp(w)`, `d1 = ((w / 2) - ln_ks) * FP / sw` (signed `/`
//!   truncates toward zero), `d2 = d1 - sw`.
//! * `call = clamp(floor((s*N(d1) - k*N(d2)) / FP), [max(s-k,0), s])`: the
//!   difference is taken first (saturating at 0) and floored ONCE.
//!   `put = clamp(floor((k*(FP-N(d2)) - s*(FP-N(d1))) / FP), [max(k-s,0), k])`.
//! * `call_delta = N(d1)`, `put_delta = N(d1) - FP`. With `w == 0` everything
//!   is intrinsic: call_delta = FP if s > k else 0; put_delta = -FP if s < k
//!   else 0.
use anchor_lang::prelude::*;

use super::fixed::{fp_div, ln_fp, norm_cdf_fp, sqrt_fp, FP};
use crate::errors::UnwickedError;

/// Seconds per year used for time scaling.
pub const YEAR: u128 = 31_536_000;
const PPM_TO_FP: u128 = 1_000_000;

fn overflow() -> Error {
    error!(UnwickedError::MathOverflow)
}

#[derive(
    AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, Default, InitSpace,
)]
pub struct VolParams {
    pub sigma_atm_ppm: u64,
    pub skew_put_ppm: u64,
    pub skew_call_ppm: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Side {
    // Discriminants are Long = 0, Short = 1 (pinned by `side_discriminants`);
    // explicit `= n` values break `anchor idl build` for borsh enums.
    Long,
    Short,
}

/// ln(k/s) in FP (signed); 0 when k == s. Canonical log used by both the
/// vol skew and d1 (d1 uses its negation), so they can share one evaluation.
fn ln_ks(s: u128, k: u128) -> Result<i128> {
    if s == 0 || k == 0 {
        return Err(overflow());
    }
    if k == s {
        return Ok(0);
    }
    ln_fp(fp_div(k, s)?)
}

fn sigma_from_ln(p: &VolParams, l_ks: i128) -> Result<u128> {
    let atm = (p.sigma_atm_ppm as u128) * PPM_TO_FP;
    let skew = if l_ks < 0 {
        p.skew_put_ppm
    } else {
        p.skew_call_ppm
    } as u128;
    let add = skew.checked_mul(l_ks.unsigned_abs()).ok_or_else(overflow)? / PPM_TO_FP;
    atm.checked_add(add).ok_or_else(overflow)
}

/// sigma = sigma_atm + skew * |ln(k/s)| (FP, annualised).
pub fn sigma_at(p: &VolParams, s: u128, k: u128) -> Result<u128> {
    sigma_from_ln(p, ln_ks(s, k)?)
}

/// w = sigma^2 * T + event variance.
pub fn total_variance(
    sigma: u128,
    secs_to_expiry: i64,
    event_var_ppm: u64,
    event_before_expiry: bool,
) -> Result<u128> {
    if secs_to_expiry <= 0 {
        return Ok(0);
    }
    let s2 = sigma.checked_mul(sigma).ok_or_else(overflow)?;
    let w = s2
        .checked_mul(secs_to_expiry as u128)
        .ok_or_else(overflow)?
        / (FP * YEAR);
    if event_before_expiry {
        w.checked_add((event_var_ppm as u128) * PPM_TO_FP)
            .ok_or_else(overflow)
    } else {
        Ok(w)
    }
}

/// (d1, d2) for w > 0 given l_ks = ln(k/s): d1 = (-l_ks + w/2) * FP / sqrt(w).
fn d_from_ln(l_ks: i128, w: u128) -> Result<(i128, i128)> {
    let sw = sqrt_fp(w)?;
    let num = (w / 2) as i128 - l_ks;
    let d1 = num.checked_mul(FP as i128).ok_or_else(overflow)? / (sw as i128);
    Ok((d1, d1 - sw as i128))
}

fn d_pair(s: u128, k: u128, w: u128) -> Result<(i128, i128)> {
    d_from_ln(ln_ks(s, k)?, w)
}

#[inline]
fn intrinsic_call(s: u128, k: u128) -> u128 {
    s.saturating_sub(k)
}
#[inline]
fn intrinsic_put(s: u128, k: u128) -> u128 {
    k.saturating_sub(s)
}

fn check_sk(s: u128, k: u128) -> Result<()> {
    if s == 0 || k == 0 {
        return Err(overflow());
    }
    Ok(())
}

fn call_from_d(s: u128, k: u128, d1: i128, d2: i128) -> Result<u128> {
    let a = s.checked_mul(norm_cdf_fp(d1)).ok_or_else(overflow)?;
    let b = k.checked_mul(norm_cdf_fp(d2)).ok_or_else(overflow)?;
    Ok((a.saturating_sub(b) / FP).clamp(intrinsic_call(s, k), s))
}

pub fn call_price(s: u128, k: u128, w: u128) -> Result<u128> {
    check_sk(s, k)?;
    if w == 0 {
        return Ok(intrinsic_call(s, k));
    }
    let (d1, d2) = d_pair(s, k, w)?;
    call_from_d(s, k, d1, d2)
}

pub fn put_price(s: u128, k: u128, w: u128) -> Result<u128> {
    check_sk(s, k)?;
    if w == 0 {
        return Ok(intrinsic_put(s, k));
    }
    let (d1, d2) = d_pair(s, k, w)?;
    let a = k.checked_mul(FP - norm_cdf_fp(d2)).ok_or_else(overflow)?;
    let b = s.checked_mul(FP - norm_cdf_fp(d1)).ok_or_else(overflow)?;
    Ok((a.saturating_sub(b) / FP).clamp(intrinsic_put(s, k), k))
}

pub fn call_delta(s: u128, k: u128, w: u128) -> Result<u128> {
    check_sk(s, k)?;
    if w == 0 {
        return Ok(if s > k { FP } else { 0 });
    }
    Ok(norm_cdf_fp(d_pair(s, k, w)?.0))
}

pub fn put_delta(s: u128, k: u128, w: u128) -> Result<i128> {
    check_sk(s, k)?;
    if w == 0 {
        return Ok(if s < k { -(FP as i128) } else { 0 });
    }
    Ok(norm_cdf_fp(d_pair(s, k, w)?.0) as i128 - FP as i128)
}

/// `(call_price, call_delta)` sharing one ln/sqrt/d1 (same values as the two
/// separate calls, roughly half the compute).
pub fn call_price_delta(s: u128, k: u128, w: u128) -> Result<(u128, u128)> {
    check_sk(s, k)?;
    if w == 0 {
        return Ok((intrinsic_call(s, k), if s > k { FP } else { 0 }));
    }
    let (d1, d2) = d_pair(s, k, w)?;
    Ok((call_from_d(s, k, d1, d2)?, norm_cdf_fp(d1)))
}

/// Everything the series cache needs for one call strike with a single
/// `ln`: sigma, total variance, call price and call delta. Identical to
/// `sigma_at` + `total_variance` + `call_price` + `call_delta`.
pub struct CallEval {
    pub sigma: u128,
    pub w: u128,
    pub price: u128,
    pub delta: u128,
}

pub fn call_eval(
    p: &VolParams,
    s: u128,
    k: u128,
    secs_to_expiry: i64,
    event_var_ppm: u64,
    event_before_expiry: bool,
) -> Result<CallEval> {
    let l_ks = ln_ks(s, k)?;
    let sigma = sigma_from_ln(p, l_ks)?;
    let w = total_variance(sigma, secs_to_expiry, event_var_ppm, event_before_expiry)?;
    if w == 0 {
        return Ok(CallEval {
            sigma,
            w,
            price: intrinsic_call(s, k),
            delta: if s > k { FP } else { 0 },
        });
    }
    let (d1, d2) = d_from_ln(l_ks, w)?;
    Ok(CallEval {
        sigma,
        w,
        price: call_from_d(s, k, d1, d2)?,
        delta: norm_cdf_fp(d1),
    })
}

/// Call and put at one `(s, k, w)` from a single d1/d2: identical to
/// `call_price`, `put_price`, `call_delta` and `put_delta` at those inputs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PairEval {
    pub call: u128,
    pub put: u128,
    pub call_delta: u128,
    pub put_delta: i128,
}

fn pair_from_ln(s: u128, k: u128, l_ks: i128, w: u128) -> Result<PairEval> {
    if w == 0 {
        return Ok(PairEval {
            call: intrinsic_call(s, k),
            put: intrinsic_put(s, k),
            call_delta: if s > k { FP } else { 0 },
            put_delta: if s < k { -(FP as i128) } else { 0 },
        });
    }
    let (d1, d2) = d_from_ln(l_ks, w)?;
    let (n1, n2) = (norm_cdf_fp(d1), norm_cdf_fp(d2));
    let call = s
        .checked_mul(n1)
        .ok_or_else(overflow)?
        .saturating_sub(k.checked_mul(n2).ok_or_else(overflow)?)
        / FP;
    let put = k
        .checked_mul(FP - n2)
        .ok_or_else(overflow)?
        .saturating_sub(s.checked_mul(FP - n1).ok_or_else(overflow)?)
        / FP;
    Ok(PairEval {
        call: call.clamp(intrinsic_call(s, k), s),
        put: put.clamp(intrinsic_put(s, k), k),
        call_delta: n1,
        put_delta: n1 as i128 - FP as i128,
    })
}

/// Call and put at a given total variance (the series cache's stress legs).
pub fn pair_at(s: u128, k: u128, w: u128) -> Result<PairEval> {
    check_sk(s, k)?;
    if w == 0 {
        return pair_from_ln(s, k, 0, 0);
    }
    pair_from_ln(s, k, ln_ks(s, k)?, w)
}

/// One strike of the series cache with a single `ln`: total variance from
/// the smile at `s`, then call and put. Identical to `sigma_at` +
/// `total_variance` + `pair_at`.
pub fn strike_eval(
    p: &VolParams,
    s: u128,
    k: u128,
    secs_to_expiry: i64,
    event_var_ppm: u64,
    event_before_expiry: bool,
) -> Result<(u128, PairEval)> {
    let l_ks = ln_ks(s, k)?;
    let sigma = sigma_from_ln(p, l_ks)?;
    let w = total_variance(sigma, secs_to_expiry, event_var_ppm, event_before_expiry)?;
    Ok((w, pair_from_ln(s, k, l_ks, w)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fpf(x: u128) -> f64 {
        x as f64 / FP as f64
    }
    fn ncdf(x: f64) -> f64 {
        0.5 * libm::erfc(-x / core::f64::consts::SQRT_2)
    }
    fn ref_bs(s: f64, k: f64, w: f64) -> (f64, f64, f64, f64) {
        let sw = w.sqrt();
        let d1 = ((s / k).ln() + w / 2.0) / sw;
        let d2 = d1 - sw;
        let c = s * ncdf(d1) - k * ncdf(d2);
        (c, c - s + k, ncdf(d1), ncdf(d1) - 1.0)
    }
    fn w_for(sigma: f64, secs: u128) -> u128 {
        let w = sigma * sigma * secs as f64 / YEAR as f64;
        (w * FP as f64).round() as u128
    }

    #[test]
    fn put_call_parity() {
        for s in [1u128, 100, 65_000, 200_000] {
            for kr in [50u128, 70, 90, 100, 110, 130, 150] {
                for sigma in [0.2, 0.65, 1.5] {
                    for secs in [3_600u128, 86_400, 1_209_600] {
                        let (s, k) = (s * FP, s * FP * kr / 100);
                        let w = w_for(sigma, secs);
                        let c = call_price(s, k, w).unwrap() as i128;
                        let p = put_price(s, k, w).unwrap() as i128;
                        let diff = (c - p - (s as i128 - k as i128)).abs();
                        assert!(
                            diff <= (s / 1_000_000_000) as i128,
                            "s={s} k={k} w={w} diff={diff}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn call_monotone_in_k_and_w() {
        let s = 100 * FP;
        for w_i in [1u128, 10, 100, 1000] {
            let w = w_i * FP / 10_000;
            let mut prev = u128::MAX;
            for kr in 50..=150u128 {
                let c = call_price(s, s * kr / 100, w).unwrap();
                // cdf is accurate to ~1e-12, so allow that much noise on S
                assert!(
                    c <= prev.saturating_add(s / 500_000_000_000),
                    "k {kr} w {w}"
                );
                prev = c.min(prev);
            }
        }
        for kr in [70u128, 100, 130] {
            let k = s * kr / 100;
            let mut prev = 0;
            for w_i in 1..=300u128 {
                let c = call_price(s, k, w_i * FP / 1000).unwrap();
                assert!(
                    c.saturating_add(s / 500_000_000_000) >= prev,
                    "w {w_i} k {kr}"
                );
                prev = prev.max(c);
            }
        }
    }

    #[test]
    fn prices_bounded() {
        for s in [FP, 100 * FP, 90_000 * FP] {
            for kr in [50u128, 80, 100, 120, 150] {
                for w in [0u128, 1, 1_000_000, FP / 1000, FP / 10, FP, 4 * FP] {
                    let k = s * kr / 100;
                    let c = call_price(s, k, w).unwrap();
                    let p = put_price(s, k, w).unwrap();
                    assert!(c >= s.saturating_sub(k) && c <= s);
                    assert!(p >= k.saturating_sub(s) && p <= k);
                }
            }
        }
    }

    #[test]
    fn delta_bounds_and_sign() {
        let s = 100 * FP;
        for kr in [50u128, 80, 100, 120, 150] {
            for w in [0u128, 1, FP / 1000, FP / 10, FP] {
                let k = s * kr / 100;
                let cd = call_delta(s, k, w).unwrap();
                let pd = put_delta(s, k, w).unwrap();
                assert!(cd <= FP);
                assert!((-(FP as i128)..=0).contains(&pd));
                if w > 0 {
                    assert_eq!(pd, cd as i128 - FP as i128);
                }
            }
        }
        // delta decreasing in strike
        let w = FP / 100;
        let mut prev = u128::MAX;
        for kr in 50..=150u128 {
            let d = call_delta(s, s * kr / 100, w).unwrap();
            assert!(d <= prev);
            prev = d;
        }
    }

    #[test]
    fn known_value() {
        let p = VolParams {
            sigma_atm_ppm: 650_000,
            skew_put_ppm: 0,
            skew_call_ppm: 0,
        };
        let (s, k) = (100 * FP, 90 * FP);
        let sigma = sigma_at(&p, s, k).unwrap();
        assert_eq!(sigma, 650_000_000_000);
        let w = total_variance(sigma, 7 * 86_400, 0, false).unwrap();
        let put = fpf(put_price(s, k, w).unwrap());
        let call = fpf(call_price(s, k, w).unwrap());
        assert!((put - 0.50849239).abs() < 1e-8, "put {put}");
        assert!((call - 10.50849239).abs() < 1e-8, "call {call}");
    }

    #[test]
    fn accuracy_vs_f64() {
        let mut worst: f64 = 0.0;
        for sigma in [0.25, 0.65, 1.2] {
            for secs in [3_600u128, 86_400, 7 * 86_400, 14 * 86_400] {
                for kr in (50..=150u128).step_by(5) {
                    let s = 65_000 * FP;
                    let k = s * kr / 100;
                    let w = w_for(sigma, secs);
                    let (c, p, cd, pd) = ref_bs(65_000.0, 65_000.0 * kr as f64 / 100.0, fpf(w));
                    let rel = |a: f64, b: f64| (a - b).abs() / 65_000.0;
                    worst = worst
                        .max(rel(fpf(call_price(s, k, w).unwrap()), c))
                        .max(rel(fpf(put_price(s, k, w).unwrap()), p));
                    assert!((fpf(call_delta(s, k, w).unwrap()) - cd).abs() < 1e-9);
                    assert!((put_delta(s, k, w).unwrap() as f64 / FP as f64 - pd).abs() < 1e-9);
                }
            }
        }
        println!("worst price error / S = {worst:e}");
        assert!(worst < 1e-9);
    }

    #[test]
    fn variance_and_edges() {
        assert_eq!(total_variance(FP, 0, 5, true).unwrap(), 0);
        assert_eq!(total_variance(FP, -5, 5, true).unwrap(), 0);
        let base = total_variance(FP, 86_400, 100_000, false).unwrap();
        let ev = total_variance(FP, 86_400, 100_000, true).unwrap();
        assert_eq!(ev - base, 100_000_000_000);
        // w = 0 intrinsic
        assert_eq!(call_price(100 * FP, 90 * FP, 0).unwrap(), 10 * FP);
        assert_eq!(call_price(100 * FP, 110 * FP, 0).unwrap(), 0);
        assert_eq!(put_price(100 * FP, 110 * FP, 0).unwrap(), 10 * FP);
        assert_eq!(call_delta(100 * FP, 90 * FP, 0).unwrap(), FP);
        assert_eq!(put_delta(100 * FP, 110 * FP, 0).unwrap(), -(FP as i128));
        assert!(call_price(0, FP, FP).is_err());
        // skew: put side uses put skew, call side uses call skew
        let p = VolParams {
            sigma_atm_ppm: 500_000,
            skew_put_ppm: 300_000,
            skew_call_ppm: 100_000,
        };
        let lo = sigma_at(&p, 100 * FP, 90 * FP).unwrap();
        let hi = sigma_at(&p, 100 * FP, 110 * FP).unwrap();
        assert!(lo > 500_000_000_000 + 30_000_000_000 && hi > 500_000_000_000);
        assert!(lo > hi);
        // combined == separate
        let w = FP / 50;
        let (c, d) = call_price_delta(100 * FP, 93 * FP, w).unwrap();
        let ev = call_eval(&p, 100 * FP, 93 * FP, 86_400, 0, false).unwrap();
        let sg = sigma_at(&p, 100 * FP, 93 * FP).unwrap();
        let w2 = total_variance(sg, 86_400, 0, false).unwrap();
        assert_eq!((ev.sigma, ev.w), (sg, w2));
        assert_eq!(ev.price, call_price(100 * FP, 93 * FP, w2).unwrap());
        assert_eq!(ev.delta, call_delta(100 * FP, 93 * FP, w2).unwrap());
        assert_eq!(c, call_price(100 * FP, 93 * FP, w).unwrap());
        assert_eq!(d, call_delta(100 * FP, 93 * FP, w).unwrap());
    }

    #[test]
    fn pair_and_strike_eval_match_separate_fns() {
        let p = VolParams {
            sigma_atm_ppm: 600_000,
            skew_put_ppm: 250_000,
            skew_call_ppm: 80_000,
        };
        for s in [FP / 3, 150 * FP, 65_000 * FP] {
            for kr in [50u128, 85, 99, 100, 101, 120, 150] {
                let k = s * kr / 100;
                for w in [0u128, 1, FP / 1000, FP / 20, FP] {
                    let e = pair_at(s, k, w).unwrap();
                    assert_eq!(e.call, call_price(s, k, w).unwrap(), "s {s} k {k} w {w}");
                    assert_eq!(e.put, put_price(s, k, w).unwrap(), "s {s} k {k} w {w}");
                    assert_eq!(e.call_delta, call_delta(s, k, w).unwrap());
                    assert_eq!(e.put_delta, put_delta(s, k, w).unwrap());
                }
                for (secs, ev, flag) in [
                    (86_400i64, 0u64, false),
                    (604_800, 20_000, true),
                    (604_800, 20_000, false),
                    (0, 20_000, true),
                    (-30, 0, false),
                ] {
                    let (w, e) = strike_eval(&p, s, k, secs, ev, flag).unwrap();
                    let w2 = total_variance(sigma_at(&p, s, k).unwrap(), secs, ev, flag).unwrap();
                    assert_eq!(w, w2);
                    assert_eq!(e, pair_at(s, k, w2).unwrap());
                }
            }
        }
        assert!(pair_at(0, FP, FP).is_err());
        assert!(pair_at(FP, 0, 0).is_err());
    }

    /// Writes tests/vectors/bs.json when EMIT_VECTORS=1 (all integers; the TS SDK
    /// and the Python backtest must reproduce the outputs exactly).
    #[test]
    fn emit_vectors() {
        use crate::math::quote::*;
        if std::env::var("EMIT_VECTORS").ok().as_deref() != Some("1") {
            return;
        }
        let mut st: u64 = 0xD1B5_4A32_D192_ED03;
        let mut rnd = move || {
            st ^= st >> 12;
            st ^= st << 25;
            st ^= st >> 27;
            st.wrapping_mul(0x2545_F491_4F6C_DD1D)
        };
        let q = |x: u128| format!("\"{x}\"");
        let mut pricing = Vec::new();
        let spots: [u128; 8] = [
            65_000 * FP,
            3_400 * FP,
            150 * FP,
            0_800_000_000_000,
            190_000 * FP,
            42 * FP,
            480 * FP,
            12 * FP,
        ];
        for i in 0..300usize {
            let s = spots[i % spots.len()] + (rnd() as u128 % 1_000_000) * 1_000;
            let crypto = i % 8 < 5;
            let (atm, skp, skc) = if crypto {
                (
                    300_000 + rnd() % 1_200_000,
                    rnd() % 600_000,
                    rnd() % 400_000,
                )
            } else {
                (120_000 + rnd() % 500_000, rnd() % 300_000, rnd() % 200_000)
            };
            let kr = 5_000 + rnd() % 10_001; // 0.5..1.5 in 1e-4
            let mut k = s * kr as u128 / 10_000;
            if i % 25 == 0 {
                k = s; // ATM
            }
            let mut secs = match i % 5 {
                0 => 3_600 + (rnd() % 3_600) as i64,
                1 => 86_400,
                2 => 604_800,
                3 => 1_209_600,
                _ => 3_600 + (rnd() % 1_206_000) as i64,
            };
            let event_var_ppm = if i % 3 == 0 {
                2_000 + rnd() % 60_000
            } else {
                0
            };
            let event_before_expiry = i % 3 == 0 && i % 6 != 0 || i % 12 == 0;
            let edge = i >= 292;
            if edge {
                secs = if i % 2 == 0 { 0 } else { -100 };
            }
            let p = VolParams {
                sigma_atm_ppm: atm,
                skew_put_ppm: skp,
                skew_call_ppm: skc,
            };
            let sigma = sigma_at(&p, s, k).unwrap();
            let w = total_variance(sigma, secs, event_var_ppm, event_before_expiry).unwrap();
            pricing.push(format!(
                "    {{ \"S\": {}, \"K\": {}, \"secs\": \"{secs}\", \"sigma_atm\": \"{atm}\", \"skew_put\": \"{skp}\", \"skew_call\": \"{skc}\", \"event_var_ppm\": \"{event_var_ppm}\", \"event_before_expiry\": {event_before_expiry}, \"sigma\": {}, \"w\": {}, \"call\": {}, \"put\": {}, \"call_delta\": {}, \"put_delta\": \"{}\" }}",
                q(s), q(k), q(sigma), q(w),
                q(call_price(s, k, w).unwrap()), q(put_price(s, k, w).unwrap()),
                q(call_delta(s, k, w).unwrap()), put_delta(s, k, w).unwrap()
            ));
        }
        // w == 0 with explicit intrinsic edges
        for (s, k) in [
            (100 * FP, 90 * FP),
            (100 * FP, 110 * FP),
            (100 * FP, 100 * FP),
        ] {
            pricing.push(format!(
                "    {{ \"S\": {}, \"K\": {}, \"secs\": \"0\", \"sigma_atm\": \"500000\", \"skew_put\": \"0\", \"skew_call\": \"0\", \"event_var_ppm\": \"10000\", \"event_before_expiry\": true, \"sigma\": {}, \"w\": \"0\", \"call\": {}, \"put\": {}, \"call_delta\": {}, \"put_delta\": \"{}\" }}",
                q(s), q(k), q(500_000_000_000), q(call_price(s, k, 0).unwrap()), q(put_price(s, k, 0).unwrap()),
                q(call_delta(s, k, 0).unwrap()), put_delta(s, k, 0).unwrap()
            ));
        }

        let mut strike = Vec::new();
        for (r, idx, sp) in [
            (100 * FP, -20i16, 50u16),
            (100 * FP, 0, 50),
            (65_000 * FP, 7, 25),
            (65_000 * FP, -40, 25),
            (3_400 * FP, 15, 100),
            (1, 3, 10),
            (100 * FP, -200, 50),
            (100 * FP, -100, 100),
            (200_000 * FP, 12, 200),
        ] {
            let o = match strike_at(r, idx, sp) {
                Ok(v) => format!("\"out\": \"{v}\""),
                Err(_) => "\"err\": \"StrikeOffGrid\"".into(),
            };
            strike.push(format!(
                "    {{ \"ref_price\": {}, \"idx\": \"{idx}\", \"spacing_bps\": \"{sp}\", {o} }}",
                q(r)
            ));
        }
        let mut lev = Vec::new();
        for side in [Side::Long, Side::Short] {
            for (s, k, l) in [
                (100u128, 90u128, 10u8),
                (100, 91, 10),
                (100, 49, 10),
                (100, 50, 10),
                (100, 110, 10),
                (100, 109, 10),
                (100, 150, 10),
                (100, 151, 10),
                (100, 95, 20),
                (100, 96, 20),
                (100, 105, 20),
                (100, 104, 20),
                (100, 80, 5),
                (100, 81, 5),
                (100, 90, 0),
            ] {
                let r = check_leverage(side, s * FP, k * FP, l).is_ok();
                lev.push(format!(
                    "    {{ \"side\": \"{}\", \"S\": {}, \"K\": {}, \"max_lev\": \"{l}\", \"ok\": {r} }}",
                    side as u8,
                    q(s * FP),
                    q(k * FP)
                ));
            }
        }
        let mut mv = Vec::new();
        let mut ask = Vec::new();
        let mut bid = Vec::new();
        let mut fund = Vec::new();
        let mut pay = Vec::new();
        for i in 0..60usize {
            let s = spots[i % spots.len()];
            let k = if i % 2 == 0 {
                s * 9_000 / 10_000
            } else {
                s * 11_000 / 10_000
            };
            let side = if i % 2 == 0 { Side::Long } else { Side::Short };
            let w = (FP / 1000) * (1 + (rnd() as u128 % 400));
            let qty = match i % 4 {
                0 => 100_000_000u64,
                1 => 1 + rnd() % 1_000_000_000,
                2 => 50_000_000_000,
                _ => 1 + rnd() % 100_000_000_000_000,
            };
            let v = model_value_usdc(side, s, k, w, qty);
            let vs = v.as_ref().map(|x| x.to_string()).unwrap_or_default();
            let o = match &v {
                Ok(_) => format!("\"out\": \"{vs}\""),
                Err(_) => "\"err\": \"MathOverflow\"".into(),
            };
            mv.push(format!(
                "    {{ \"side\": \"{}\", \"S\": {}, \"K\": {}, \"w\": {}, \"qty\": \"{qty}\", {o} }}",
                side as u8,
                q(s),
                q(k),
                q(w)
            ));
            let model = v.unwrap_or(1_234_567);
            let intrinsic = model_value_usdc(side, s, k, 0, qty).unwrap_or(0);
            let notional = (qty as u128 * s / 100_000_000_000_000).min(u64::MAX as u128) as u64;
            let spread = [0u16, 25, 100, 300, 2_500][i % 5];
            let minfee = [0u16, 5, 20, 50][i % 4];
            let fa = [0u64, 1, 777, 123_456][i % 4];
            ask.push(format!("    {{ \"model\": \"{model}\", \"intrinsic\": \"{intrinsic}\", \"notional_usdc\": \"{notional}\", \"spread_bps\": \"{spread}\", \"min_fee_bps\": \"{minfee}\", \"funding_addon_usdc\": \"{fa}\", \"out\": \"{}\" }}",
                ask_usdc(model, intrinsic, notional, spread, minfee, fa)));
            bid.push(format!(
                "    {{ \"model\": \"{model}\", \"intrinsic\": \"{intrinsic}\", \"notional_usdc\": \"{notional}\", \"spread_bps\": \"{spread}\", \"min_fee_bps\": \"{minfee}\", \"out\": \"{}\" }}",
                bid_usdc(model, intrinsic, notional, spread, minfee)
            ));
            let delta = (rnd() as u128) % (FP + 1);
            let rate = [0u64, 10, 100, 2_500][i % 4];
            let fsecs = [0i64, 3_600, 86_400, 1_209_600, -5][i % 5];
            fund.push(format!("    {{ \"notional_usdc\": \"{notional}\", \"delta_abs\": {}, \"rate_ppm_per_hour\": \"{rate}\", \"secs\": \"{fsecs}\", \"out\": \"{}\" }}",
                q(delta), funding_addon_usdc(notional, delta, rate, fsecs)));
            let settle = s * (5_000 + rnd() as u128 % 10_001) / 10_000;
            pay.push(format!("    {{ \"side\": \"{}\", \"K\": {}, \"settle\": {}, \"qty\": \"{qty}\", \"out\": \"{}\" }}",
                side as u8, q(k), q(settle), payoff_usdc(side, k, settle, qty)));
        }
        let arr =
            |name: &str, rows: &Vec<String>| format!("  \"{name}\": [\n{}\n  ]", rows.join(",\n"));
        let json = format!(
            "{{\n{},\n{},\n{},\n{},\n{},\n{},\n{},\n{}\n}}\n",
            arr("vectors", &pricing),
            arr("strike_at", &strike),
            arr("leverage", &lev),
            arr("model_value_usdc", &mv),
            arr("ask_usdc", &ask),
            arr("bid_usdc", &bid),
            arr("funding_addon_usdc", &fund),
            arr("payoff_usdc", &pay)
        );
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/vectors/bs.json");
        std::fs::create_dir_all(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/vectors")).unwrap();
        std::fs::write(path, json).unwrap();
    }

    #[test]
    fn side_discriminants() {
        assert_eq!(Side::Long as u8, 0);
        assert_eq!(Side::Short as u8, 1);
    }

    /// Replays tests/vectors/bs.json (all arrays) against the Rust functions.
    #[test]
    fn replay_vectors() {
        use crate::math::quote::*;
        use std::collections::HashMap;
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/vectors/bs.json");
        let Ok(text) = std::fs::read_to_string(path) else {
            return;
        };
        let mut rows: HashMap<String, Vec<HashMap<String, String>>> = HashMap::new();
        let mut cur = String::new();
        for line in text.lines() {
            let l = line.trim();
            if l.ends_with("[") {
                cur = l.split('"').nth(1).unwrap().to_string();
            } else if l.starts_with('{') && l.len() > 1 {
                let body = l
                    .trim_end_matches(',')
                    .trim_start_matches('{')
                    .trim_end_matches('}');
                let mut m = HashMap::new();
                for kv in body.split(", ") {
                    let (k, v) = kv.trim().split_once(": ").unwrap();
                    m.insert(
                        k.trim_matches('"').to_string(),
                        v.trim_matches('"').to_string(),
                    );
                }
                rows.entry(cur.clone()).or_default().push(m);
            }
        }
        let u = |m: &HashMap<String, String>, k: &str| m[k].parse::<u128>().unwrap();
        let side = |m: &HashMap<String, String>| {
            if m["side"] == "0" {
                Side::Long
            } else {
                Side::Short
            }
        };
        let out_or_err = |m: &HashMap<String, String>, r: Result<String>| match (m.get("out"), r) {
            (Some(o), Ok(v)) => assert_eq!(*o, v, "{m:?}"),
            (None, Err(_)) => assert!(m.contains_key("err"), "{m:?}"),
            (o, r) => panic!("mismatch {m:?} {o:?} {:?}", r.is_ok()),
        };
        let g = |n: &str| rows.get(n).unwrap_or_else(|| panic!("missing array {n}"));
        assert!(g("vectors").len() >= 300);
        for m in g("vectors") {
            let p = VolParams {
                sigma_atm_ppm: u(m, "sigma_atm") as u64,
                skew_put_ppm: u(m, "skew_put") as u64,
                skew_call_ppm: u(m, "skew_call") as u64,
            };
            let (s, k) = (u(m, "S"), u(m, "K"));
            let secs: i64 = m["secs"].parse().unwrap();
            let sigma = sigma_at(&p, s, k).unwrap();
            assert_eq!(sigma.to_string(), m["sigma"], "{m:?}");
            let w = total_variance(
                sigma,
                secs,
                u(m, "event_var_ppm") as u64,
                m["event_before_expiry"] == "true",
            )
            .unwrap();
            assert_eq!(w.to_string(), m["w"], "{m:?}");
            assert_eq!(call_price(s, k, w).unwrap().to_string(), m["call"], "{m:?}");
            assert_eq!(put_price(s, k, w).unwrap().to_string(), m["put"], "{m:?}");
            assert_eq!(
                call_delta(s, k, w).unwrap().to_string(),
                m["call_delta"],
                "{m:?}"
            );
            assert_eq!(
                put_delta(s, k, w).unwrap().to_string(),
                m["put_delta"],
                "{m:?}"
            );
            let e = call_eval(
                &p,
                s,
                k,
                secs,
                u(m, "event_var_ppm") as u64,
                m["event_before_expiry"] == "true",
            )
            .unwrap();
            assert_eq!(
                (e.price.to_string(), e.delta.to_string()),
                (m["call"].clone(), m["call_delta"].clone())
            );
        }
        for m in g("strike_at") {
            out_or_err(
                m,
                strike_at(
                    u(m, "ref_price"),
                    m["idx"].parse().unwrap(),
                    m["spacing_bps"].parse().unwrap(),
                )
                .map(|v| v.to_string()),
            );
        }
        for m in g("leverage") {
            let r = check_leverage(side(m), u(m, "S"), u(m, "K"), m["max_lev"].parse().unwrap())
                .is_ok();
            assert_eq!(r, m["ok"] == "true", "{m:?}");
        }
        for m in g("model_value_usdc") {
            out_or_err(
                m,
                model_value_usdc(side(m), u(m, "S"), u(m, "K"), u(m, "w"), u(m, "qty") as u64)
                    .map(|v| v.to_string()),
            );
        }
        for m in g("ask_usdc") {
            let v = ask_usdc(
                u(m, "model") as u64,
                u(m, "intrinsic") as u64,
                u(m, "notional_usdc") as u64,
                u(m, "spread_bps") as u16,
                u(m, "min_fee_bps") as u16,
                u(m, "funding_addon_usdc") as u64,
            );
            assert_eq!(v.to_string(), m["out"], "{m:?}");
        }
        for m in g("bid_usdc") {
            assert_eq!(
                bid_usdc(
                    u(m, "model") as u64,
                    u(m, "intrinsic") as u64,
                    u(m, "notional_usdc") as u64,
                    u(m, "spread_bps") as u16,
                    u(m, "min_fee_bps") as u16
                )
                .to_string(),
                m["out"],
                "{m:?}"
            );
        }
        for m in g("funding_addon_usdc") {
            let v = funding_addon_usdc(
                u(m, "notional_usdc") as u64,
                u(m, "delta_abs"),
                u(m, "rate_ppm_per_hour") as u64,
                m["secs"].parse().unwrap(),
            );
            assert_eq!(v.to_string(), m["out"], "{m:?}");
        }
        for m in g("payoff_usdc") {
            assert_eq!(
                payoff_usdc(side(m), u(m, "K"), u(m, "settle"), u(m, "qty") as u64).to_string(),
                m["out"],
                "{m:?}"
            );
        }
    }
}
