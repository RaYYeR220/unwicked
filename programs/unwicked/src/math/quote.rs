//! Strike grid, leverage bounds, quote and payoff math (USDC = 6 decimals,
//! qty = 1e-8 underlying, prices FP = 1e12; `qty * p_fp / 1e14` is USDC).
//!
//! Quote recipe: `intrinsic = model_value_usdc(side, s, k, 0, qty)`,
//! `time_value = model.saturating_sub(intrinsic)`;
//! `ask = model + ceil(tv*spread/1e4) + ceil(notional*min_fee/1e4) + funding`;
//! `bid = model - ceil(tv*spread/1e4) - ceil(notional*min_fee/1e4)` (min 0).
//!
//! Rounding is always in the protocol's favour: model value floors, ask fees
//! ceil (so ask rounds up), bid fees ceil (so bid rounds down), funding
//! ceils, payoff floors. The u64-returning
//! functions without `Result` saturate at `u64::MAX` on (unreachable in
//! practice) overflow: the true value then exceeds `u64::MAX`, so a saturated
//! payoff is never more than the true payoff, and a saturated ask only makes
//! the quote more expensive for the buyer.
use anchor_lang::prelude::*;

use super::bs::{call_price, put_price, Side};
use super::fixed::FP;
use crate::errors::UnwickedError;

/// qty (1e-8) * price (1e12) -> USDC (1e-6): divide by 1e14.
const QTY_PRICE_TO_USDC: u64 = 100_000_000_000_000;
const BPS: u64 = 10_000;
const PPM: u64 = 1_000_000;
const SECS_PER_HOUR: u128 = 3_600;

fn overflow() -> Error {
    error!(UnwickedError::MathOverflow)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Rounding {
    Floor,
    Ceil,
}

/// `a * b / d` with a 256-bit intermediate. Result must fit u128, otherwise
/// MathOverflow (also for `d == 0`).
pub fn mul_div(a: u128, b: u128, d: u64, r: Rounding) -> Result<u128> {
    if d == 0 {
        return Err(overflow());
    }
    let d = d as u128;
    if let Some(p) = a.checked_mul(b) {
        let q = p / d;
        return if r == Rounding::Ceil && p % d != 0 {
            q.checked_add(1).ok_or_else(overflow)
        } else {
            Ok(q)
        };
    }
    // 4 x 64-bit limbs of a*b, schoolbook, then long division by d (< 2^64).
    let (a1, a0) = (a >> 64, a & u64::MAX as u128);
    let (b1, b0) = (b >> 64, b & u64::MAX as u128);
    let ll = a0 * b0;
    let lh = a0 * b1;
    let hl = a1 * b0;
    let hh = a1 * b1;
    let mid = (ll >> 64) + (lh & u64::MAX as u128) + (hl & u64::MAX as u128);
    let l0 = ll & u64::MAX as u128;
    let l1 = mid & u64::MAX as u128;
    let hi = hh + (lh >> 64) + (hl >> 64) + (mid >> 64); // upper 128 bits (no overflow: product < 2^256)
    let limbs = [(hi >> 64) as u64, hi as u64, l1 as u64, l0 as u64];
    let mut rem: u128 = 0;
    let mut q = [0u64; 4];
    for (i, l) in limbs.iter().enumerate() {
        let cur = (rem << 64) | *l as u128;
        q[i] = (cur / d) as u64;
        rem = cur % d;
    }
    if q[0] != 0 || q[1] != 0 {
        return Err(overflow());
    }
    let q = ((q[2] as u128) << 64) | q[3] as u128;
    if r == Rounding::Ceil && rem != 0 {
        q.checked_add(1).ok_or_else(overflow)
    } else {
        Ok(q)
    }
}

fn to_u64(x: u128) -> Result<u64> {
    u64::try_from(x).map_err(|_| overflow())
}
fn sat_u64(x: u128) -> u64 {
    u64::try_from(x).unwrap_or(u64::MAX)
}

/// ref * (10_000 + idx * spacing_bps) / 10_000 (floor).
pub fn strike_at(ref_price: u128, idx: i16, spacing_bps: u16) -> Result<u128> {
    let factor = 10_000i64 + (idx as i64) * (spacing_bps as i64);
    if factor <= 0 {
        return Err(error!(UnwickedError::StrikeOffGrid));
    }
    mul_div(ref_price, factor as u128, BPS, Rounding::Floor)
}

/// Long floor in [0.5 S, S (1 - 1/L)]; short ceiling in [S (1 + 1/L), 1.5 S].
pub fn check_leverage(side: Side, s: u128, k: u128, max_lev: u8) -> Result<()> {
    let bad = || error!(UnwickedError::LeverageOutOfBounds);
    if max_lev == 0 || s == 0 || k == 0 {
        return Err(bad());
    }
    let l = max_lev as u128;
    let ok = match side {
        Side::Long => {
            2u128.checked_mul(k).ok_or_else(overflow)? >= s
                && k.checked_mul(l).ok_or_else(overflow)?
                    <= s.checked_mul(l - 1).ok_or_else(overflow)?
        }
        Side::Short => {
            k.checked_mul(l).ok_or_else(overflow)? >= s.checked_mul(l + 1).ok_or_else(overflow)?
                && k.checked_mul(2).ok_or_else(overflow)?
                    <= s.checked_mul(3).ok_or_else(overflow)?
        }
    };
    if ok {
        Ok(())
    } else {
        Err(bad())
    }
}

/// floor(qty * option price / 1e14); long = call at K, short = put at K.
pub fn model_value_usdc(side: Side, s: u128, k: u128, w: u128, qty: u64) -> Result<u64> {
    let price = match side {
        Side::Long => call_price(s, k, w)?,
        Side::Short => put_price(s, k, w)?,
    };
    to_u64(mul_div(
        qty as u128,
        price,
        QTY_PRICE_TO_USDC,
        Rounding::Floor,
    )?)
}

/// time_value = model.saturating_sub(intrinsic), where `intrinsic` is
/// `model_value_usdc(side, s, k, 0, qty)` (floor-rounded). The spread applies
/// to the time value only, the min fee to the notional.
/// ask = model + ceil(time_value * spread / 1e4) + ceil(notional * min_fee / 1e4)
/// + funding add-on. Saturates at u64::MAX.
pub fn ask_usdc(
    model: u64,
    intrinsic: u64,
    notional_usdc: u64,
    spread_bps: u16,
    min_fee_bps: u16,
    funding_addon_usdc: u64,
) -> u64 {
    let fee = spread_fee(model, intrinsic, spread_bps) + bps_ceil(notional_usdc, min_fee_bps);
    sat_u64(model as u128 + fee + funding_addon_usdc as u128)
}

/// bid = model - ceil(time_value * spread / 1e4) - ceil(notional * min_fee / 1e4),
/// saturating at 0 (an early close also pays the hedge-unwind fee).
pub fn bid_usdc(
    model: u64,
    intrinsic: u64,
    notional_usdc: u64,
    spread_bps: u16,
    min_fee_bps: u16,
) -> u64 {
    let fee = spread_fee(model, intrinsic, spread_bps) + bps_ceil(notional_usdc, min_fee_bps);
    (model as u128).saturating_sub(fee) as u64
}

fn bps_ceil(x: u64, bps: u16) -> u128 {
    (x as u128 * bps as u128).div_ceil(BPS as u128)
}

fn spread_fee(model: u64, intrinsic: u64, spread_bps: u16) -> u128 {
    bps_ceil(model.saturating_sub(intrinsic), spread_bps)
}

/// Two-stage ceil: exposure = ceil(notional * |delta| / FP);
/// addon = ceil(exposure * rate_ppm_per_hour * secs / (1e6 * 3600)).
/// secs <= 0 -> 0. Saturates at u64::MAX.
pub fn funding_addon_usdc(
    notional_usdc: u64,
    delta_abs_fp: u128,
    rate_ppm_per_hour: u64,
    secs: i64,
) -> u64 {
    if secs <= 0 {
        return 0;
    }
    let Ok(exposure) = mul_div(
        notional_usdc as u128,
        delta_abs_fp,
        FP as u64,
        Rounding::Ceil,
    ) else {
        return u64::MAX;
    };
    let Some(n) = exposure
        .checked_mul(rate_ppm_per_hour as u128)
        .and_then(|x| x.checked_mul(secs as u128))
    else {
        return u64::MAX;
    };
    let den = PPM as u128 * SECS_PER_HOUR;
    sat_u64(n.div_ceil(den))
}

/// floor(qty * max(0, intrinsic at settle) / 1e14).
pub fn payoff_usdc(side: Side, k: u128, settle: u128, qty: u64) -> u64 {
    let per = match side {
        Side::Long => settle.saturating_sub(k),
        Side::Short => k.saturating_sub(settle),
    };
    match mul_div(qty as u128, per, QTY_PRICE_TO_USDC, Rounding::Floor) {
        Ok(v) => sat_u64(v),
        Err(_) => u64::MAX,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strike_grid() {
        assert_eq!(strike_at(100 * FP, -20, 50).unwrap(), 90 * FP);
        assert_eq!(strike_at(100 * FP, 10, 50).unwrap(), 105 * FP);
        assert_eq!(strike_at(100 * FP, 0, 50).unwrap(), 100 * FP);
        assert!(strike_at(100 * FP, -200, 50).is_err());
    }

    #[test]
    fn leverage_bounds() {
        let s = 100 * FP;
        assert!(check_leverage(Side::Long, s, 90 * FP, 10).is_ok());
        assert!(check_leverage(Side::Long, s, 91 * FP, 10).is_err());
        assert!(check_leverage(Side::Long, s, 49 * FP, 10).is_err());
        assert!(check_leverage(Side::Long, s, 50 * FP, 10).is_ok());
        assert!(check_leverage(Side::Short, s, 110 * FP, 10).is_ok());
        assert!(check_leverage(Side::Short, s, 109 * FP, 10).is_err());
        assert!(check_leverage(Side::Short, s, 150 * FP, 10).is_ok());
        assert!(check_leverage(Side::Short, s, 151 * FP, 10).is_err());
        assert!(check_leverage(Side::Long, s, 90 * FP, 0).is_err());
    }

    #[test]
    fn ask_ge_model_ge_bid() {
        for model in [0u64, 1, 7, 999, 1_000_000, 123_456_789, u64::MAX / 4] {
            for intr in [0u64, model / 2, model] {
                for spread in [0u16, 1, 50, 300, 10_000] {
                    let n = model.saturating_mul(10);
                    let bid = bid_usdc(model, intr, n, spread, 5);
                    let ask = ask_usdc(model, intr, n, spread, 5, 3);
                    assert!(bid <= model && model <= ask, "{model} {intr} {spread}");
                }
            }
        }
        // spread on time value only: model 1000, intrinsic 900 -> tv 100
        assert_eq!(ask_usdc(1_000, 900, 0, 300, 0, 0), 1_003);
        assert_eq!(bid_usdc(1_000, 900, 0, 300, 0), 997);
        // intrinsic >= model -> no spread
        assert_eq!(ask_usdc(1_000, 1_000, 0, 300, 0, 0), 1_000);
        assert_eq!(ask_usdc(1_000, 2_000, 0, 300, 0, 0), 1_000);
        // ceil on spread term
        assert_eq!(ask_usdc(2, 1, 0, 1, 0, 0), 3);
        // ceil on min-fee term (ask) and on both bid terms
        assert_eq!(ask_usdc(0, 0, 1, 0, 1, 0), 1);
        assert_eq!(bid_usdc(10, 0, 0, 1, 0), 9); // ceil(10*1/1e4)=1
        assert_eq!(bid_usdc(10, 0, 1, 0, 1), 9); // ceil min fee
        assert_eq!(bid_usdc(1, 0, 0, 10_000, 0), 0);
        assert_eq!(bid_usdc(5, 0, 1_000_000, 0, 50), 0); // saturates
                                                         // fees add, funding adds
        assert_eq!(ask_usdc(100, 0, 1_000_000, 10, 20, 5), 100 + 1 + 2_000 + 5);
    }

    #[test]
    fn five_x_weekly_fee_is_small() {
        use crate::math::bs::{sigma_at, total_variance, VolParams};
        let s = 100 * FP;
        let k = 80 * FP;
        let p = VolParams {
            sigma_atm_ppm: 650_000,
            skew_put_ppm: 250_000,
            skew_call_ppm: 250_000,
        };
        let w = total_variance(sigma_at(&p, s, k).unwrap(), 7 * 86_400, 0, false).unwrap();
        // $100 margin buys 5 units at S=100 => notional $500; qty = 5e8
        let qty = 500_000_000u64;
        let model = model_value_usdc(Side::Long, s, k, w, qty).unwrap();
        let intr = model_value_usdc(Side::Long, s, k, 0, qty).unwrap();
        let notional = 500_000_000u64;
        let ask = ask_usdc(model, intr, notional, 300, 5, 0);
        let margin = 100_000_000u64;
        assert_eq!(intr, 100_000_000);
        let fee_pct = (ask - intr) as f64 / margin as f64 * 100.0;
        println!("time value + fees = {fee_pct:.3}% of margin");
        assert!(fee_pct < 1.0, "{fee_pct}");
    }

    #[test]
    fn payoff() {
        assert_eq!(
            payoff_usdc(Side::Long, 90 * FP, 100 * FP, 100_000_000),
            10_000_000
        );
        assert_eq!(payoff_usdc(Side::Long, 90 * FP, 80 * FP, 100_000_000), 0);
        assert_eq!(
            payoff_usdc(Side::Short, 110 * FP, 100 * FP, 100_000_000),
            10_000_000
        );
        assert_eq!(payoff_usdc(Side::Short, 110 * FP, 120 * FP, 100_000_000), 0);
        assert_eq!(payoff_usdc(Side::Long, 1, 2, 1), 0); // floor
    }

    #[test]
    fn mul_div_extremes() {
        // 1e6 BTC (qty 1e14) at $200k: fast path
        let qty = 1_000_000u128 * 100_000_000;
        assert_eq!(
            mul_div(qty, 200_000 * FP, QTY_PRICE_TO_USDC, Rounding::Floor).unwrap(),
            200_000_000_000_000_000
        );
        // slow path (product > 2^128); expected values from big-int arithmetic
        let a = u64::MAX as u128 * 3;
        let b = u64::MAX as u128 * 5;
        assert_eq!(
            mul_div(a, b, 1_000_000_000_000, Rounding::Floor).unwrap(),
            5_104_235_503_814_076_951_397_216_789
        );
        assert_eq!(
            mul_div(a, b, 1_000_000_000_000, Rounding::Ceil).unwrap(),
            5_104_235_503_814_076_951_397_216_790
        );
        assert_eq!(
            mul_div(u128::MAX, 7, 100_000_000_000_000 - 1, Rounding::Floor).unwrap(),
            23_819_765_684_465_930_640_093_067
        );
        assert!(mul_div(u128::MAX, u128::MAX, u64::MAX, Rounding::Floor).is_err());
        let y = mul_div(u128::MAX, 3, 4, Rounding::Floor).unwrap();
        assert_eq!(y, u128::MAX / 4 * 3 + (u128::MAX % 4 * 3) / 4);
        assert_eq!(mul_div(u128::MAX, 4, 4, Rounding::Ceil).unwrap(), u128::MAX);
        assert_eq!(mul_div(u128::MAX, 3, 4, Rounding::Ceil).unwrap(), y + 1);
        assert!(mul_div(u128::MAX, 5, 4, Rounding::Floor).is_err());
        assert!(mul_div(1, 1, 0, Rounding::Floor).is_err());
        assert_eq!(mul_div(7, 3, 2, Rounding::Ceil).unwrap(), 11);
    }

    #[test]
    fn funding() {
        // $1000 notional, delta 0.5, 100 ppm/h, 1h => 1000e6*0.5*1e-4 = 50_000
        assert_eq!(
            funding_addon_usdc(1_000_000_000, FP / 2, 100, 3_600),
            50_000
        );
        assert_eq!(funding_addon_usdc(1_000_000_000, FP / 2, 100, 0), 0);
        assert_eq!(funding_addon_usdc(1, 1, 1, 1), 1); // ceil
    }

    #[test]
    fn model_value_basic_and_extreme() {
        // fractional USDC floors: qty 1 (1e-8) of a $10 option = 0.1 micro-USDC -> 0
        assert_eq!(
            model_value_usdc(Side::Long, 100 * FP, 90 * FP, 0, 1).unwrap(),
            0
        );
        // qty 150 (1.5e-6) of a $1 option = 1.5 micro-USDC -> 1 (floor, not 2)
        assert_eq!(
            model_value_usdc(Side::Long, 100 * FP, 99 * FP, 0, 150).unwrap(),
            1
        );
        let s = 100 * FP;
        let w = FP / 100;
        let v = model_value_usdc(Side::Long, s, 90 * FP, w, 100_000_000).unwrap();
        assert!(v >= 10_000_000 && v < 11_000_000);
        // $1M notional at BTC $200k: qty = 5e8, no overflow
        let big = 200_000 * FP;
        let v = model_value_usdc(Side::Long, big, 190_000 * FP, FP / 100, 500_000_000).unwrap();
        assert!(v >= 50_000_000_000 && v < 100_000_000_000);
    }
}
