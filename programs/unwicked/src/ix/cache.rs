//! Per-series risk cache, recomputed by the permissionless `update_series`.
//!
//! Over the used strike slots, at the fresh Phoenix mark S:
//! - `net_delta_fp`: the users' signed delta in underlying units (FP):
//!   long slots `+qty * call_delta`, short slots `qty * put_delta` (< 0),
//!   summed then divided by 1e8 once. The vault hedges to `+net_delta`.
//! - `liability_usdc`: mid model value of everything outstanding (long =
//!   call at K, short = put at K), each side floored like `model_value_usdc`.
//! - `stress_up_usdc` / `stress_down_usdc`: the same book at
//!   `S * (1 +- gap_bps / 1e4)` with the same T and the same per-strike vol
//!   (the total variance `w` of the mid evaluation is reused). A full gap
//!   down (S = 0) prices calls at 0 and puts at K.
//! - After expiry (`secs <= 0`) every value and delta is intrinsic.
//!
//! Anything that adjusts these fields incrementally (a trade adding its own
//! delta, liability and stress) must use the identical convention:
//! `strike_eval` at the mark for the mid and its `w`, then `pair_at` at
//! `S * (1 +- gap)` with that same `w`, floors per side as here.

use crate::constants::*;
use crate::errors::UnwickedError;
use crate::events::SeriesUpdated;
use crate::math::bs::{pair_at, strike_eval, PairEval, VolParams};
use crate::math::quote::{mul_div, strike_at, Rounding};
use crate::phoenix::read::{read_mark, PhoenixKeys};
use crate::state::{Config, Market, Series, StrikeSlot};
use anchor_lang::prelude::*;

/// qty (1e-8 underlying) * price (FP) -> micro-USDC.
const QTY_PRICE_TO_USDC: u64 = 100_000_000_000_000;
/// Position qty per underlying unit (8 decimals).
const QTY_PER_UNIT: i128 = 100_000_000;

fn overflow() -> Error {
    error!(UnwickedError::MathOverflow)
}

/// The cached fields of a `Series`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SeriesCache {
    pub net_delta_fp: i128,
    pub liability_usdc: u64,
    pub stress_up_usdc: u64,
    pub stress_down_usdc: u64,
}

/// Everything `compute_series_cache` needs besides the slots.
#[derive(Clone, Copy, Debug)]
pub struct CacheParams {
    pub vol: VolParams,
    pub ref_price: u128,
    pub spacing_bps: u16,
    pub gap_bps: u16,
    pub mark_fp: u128,
    pub secs_to_expiry: i64,
    pub event_var_ppm: u64,
    pub event_ahead: bool,
}

impl CacheParams {
    pub fn new(series: &Series, market: &Market, mark_fp: u128, now: i64) -> Self {
        Self {
            vol: market.vol,
            ref_price: series.ref_price,
            spacing_bps: series.spacing_bps,
            gap_bps: market.gap_bps,
            mark_fp,
            secs_to_expiry: series.expiry_ts.saturating_sub(now),
            event_var_ppm: series.event_var_ppm,
            event_ahead: series.event_ahead(now),
        }
    }
}

/// floor(qty * price / 1e14).
fn value_usdc(qty: u64, price: u128) -> Result<u128> {
    mul_div(qty as u128, price, QTY_PRICE_TO_USDC, Rounding::Floor)
}

/// Long side valued as the call, short side as the put.
fn slot_value(sl: &StrikeSlot, e: &PairEval) -> Result<u128> {
    value_usdc(sl.long_qty, e.call)?
        .checked_add(value_usdc(sl.short_qty, e.put)?)
        .ok_or_else(overflow)
}

fn to_u64(x: u128) -> Result<u64> {
    u64::try_from(x).map_err(|_| overflow())
}

/// The stress spots `(S * (1 + gap), S * (1 - gap))`, each floored; a gap of
/// 100% or more takes the down leg to 0.
pub fn shocked_marks(s: u128, gap_bps: u16) -> Result<(u128, u128)> {
    let gap = gap_bps as u128;
    Ok((
        mul_div(s, BPS as u128 + gap, BPS, Rounding::Floor)?,
        mul_div(s, (BPS as u128).saturating_sub(gap), BPS, Rounding::Floor)?,
    ))
}

pub fn compute_series_cache(slots: &[StrikeSlot], p: &CacheParams) -> Result<SeriesCache> {
    let s = p.mark_fp;
    let (s_up, s_down) = shocked_marks(s, p.gap_bps)?;
    let (mut liability, mut up, mut down) = (0u128, 0u128, 0u128);
    let mut delta: i128 = 0;
    let add = |acc: u128, v: u128| acc.checked_add(v).ok_or_else(overflow);
    for sl in slots
        .iter()
        .filter(|x| x.used && (x.long_qty > 0 || x.short_qty > 0))
    {
        let k = strike_at(p.ref_price, sl.idx, p.spacing_bps)?;
        let (w, mid) = strike_eval(
            &p.vol,
            s,
            k,
            p.secs_to_expiry,
            p.event_var_ppm,
            p.event_ahead,
        )?;
        liability = add(liability, slot_value(sl, &mid)?)?;
        delta = delta
            .checked_add(sl.long_qty as i128 * mid.call_delta as i128)
            .and_then(|d| d.checked_add(sl.short_qty as i128 * mid.put_delta))
            .ok_or_else(overflow)?;
        up = add(up, slot_value(sl, &pair_at(s_up, k, w)?)?)?;
        let lo = if s_down == 0 {
            PairEval {
                call: 0,
                put: k,
                call_delta: 0,
                put_delta: -(crate::math::fixed::FP as i128),
            }
        } else {
            pair_at(s_down, k, w)?
        };
        down = add(down, slot_value(sl, &lo)?)?;
    }
    Ok(SeriesCache {
        net_delta_fp: delta / QTY_PER_UNIT,
        liability_usdc: to_u64(liability)?,
        stress_up_usdc: to_u64(up)?,
        stress_down_usdc: to_u64(down)?,
    })
}

pub fn handle_update_series(ctx: Context<UpdateSeries>) -> Result<()> {
    let a = ctx.accounts;
    require!(
        a.series.status != STATUS_SETTLED,
        UnwickedError::AlreadySettled
    );
    let clock = Clock::get()?;
    let keys = PhoenixKeys::load(&a.global_config)?;
    let mark = read_mark(
        &keys,
        &a.perp_asset_map,
        &a.market.phoenix_market,
        a.market.asset_index,
        clock.slot,
        a.config.mark_fresh_slots,
    )?;
    let params = CacheParams::new(&a.series, &a.market, mark.price_fp, clock.unix_timestamp);
    let c = compute_series_cache(&a.series.slots, &params)?;
    let s = &mut a.series;
    s.net_delta_fp = c.net_delta_fp;
    s.liability_usdc = c.liability_usdc;
    s.stress_up_usdc = c.stress_up_usdc;
    s.stress_down_usdc = c.stress_down_usdc;
    s.cache_slot = clock.slot;
    emit!(SeriesUpdated {
        series: s.key(),
        mark: mark.price_fp,
        net_delta_fp: c.net_delta_fp,
        liability_usdc: c.liability_usdc,
        stress_up_usdc: c.stress_up_usdc,
        stress_down_usdc: c.stress_down_usdc,
        slot: clock.slot,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct UpdateSeries<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(
        address = series.market,
        seeds = [MARKET_SEED, market.symbol.as_ref()],
        bump = market.bump
    )]
    pub market: Account<'info, Market>,
    #[account(
        mut,
        seeds = [SERIES_SEED, series.market.as_ref(), &series.expiry_ts.to_le_bytes()],
        bump = series.bump
    )]
    pub series: Box<Account<'info, Series>>,
    /// CHECK: pinned to the Phoenix global config (read helpers)
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: pinned address (read helpers)
    pub global_config: UncheckedAccount<'info>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::bs::{pair_at, sigma_at, total_variance, Side, VolParams};
    use crate::math::fixed::FP;
    use crate::math::quote::{model_value_usdc, mul_div, strike_at, Rounding};
    use crate::state::StrikeSlot;

    const UNIT: u64 = 100_000_000;

    fn params(secs: i64) -> CacheParams {
        CacheParams {
            vol: VolParams {
                sigma_atm_ppm: 600_000,
                skew_put_ppm: 100_000,
                skew_call_ppm: 50_000,
            },
            ref_price: 150 * FP,
            spacing_bps: 50,
            gap_bps: 1_500,
            mark_fp: 152 * FP,
            secs_to_expiry: secs,
            event_var_ppm: 0,
            event_ahead: false,
        }
    }

    fn slot(idx: i16, long_qty: u64, short_qty: u64) -> StrikeSlot {
        StrikeSlot {
            idx,
            used: true,
            long_qty,
            short_qty,
        }
    }

    fn shocked(s: u128, gap_bps: u16) -> (u128, u128) {
        (
            mul_div(s, 10_000 + gap_bps as u128, 10_000, Rounding::Floor).unwrap(),
            mul_div(s, 10_000 - gap_bps as u128, 10_000, Rounding::Floor).unwrap(),
        )
    }

    #[test]
    fn empty_series_is_zero() {
        let p = params(86_400);
        let c = compute_series_cache(&[StrikeSlot::default(); 16], &p).unwrap();
        assert_eq!(c, SeriesCache::default());
        // a used slot whose quantities went back to 0 adds nothing
        let c = compute_series_cache(&[slot(-5, 0, 0), slot(3, 0, 0)], &p).unwrap();
        assert_eq!(c, SeriesCache::default());
        // unused slots are skipped even if they carry stale quantities
        let mut s = slot(1, UNIT, UNIT);
        s.used = false;
        assert_eq!(
            compute_series_cache(&[s], &p).unwrap(),
            SeriesCache::default()
        );
    }

    #[test]
    fn single_long_matches_pricing() {
        let p = params(86_400);
        let q = 3 * UNIT + 17;
        let c = compute_series_cache(&[slot(-10, q, 0)], &p).unwrap();
        let k = strike_at(p.ref_price, -10, p.spacing_bps).unwrap();
        let w = total_variance(sigma_at(&p.vol, p.mark_fp, k).unwrap(), 86_400, 0, false).unwrap();
        let (up, dn) = shocked(p.mark_fp, p.gap_bps);
        assert_eq!(
            c.liability_usdc,
            model_value_usdc(Side::Long, p.mark_fp, k, w, q).unwrap()
        );
        // stress keeps T and the strike's vol (same w), moves only S
        assert_eq!(
            c.stress_up_usdc,
            model_value_usdc(Side::Long, up, k, w, q).unwrap()
        );
        assert_eq!(
            c.stress_down_usdc,
            model_value_usdc(Side::Long, dn, k, w, q).unwrap()
        );
        let d = pair_at(p.mark_fp, k, w).unwrap().call_delta;
        assert_eq!(c.net_delta_fp, q as i128 * d as i128 / UNIT as i128);
        assert!(c.net_delta_fp > 0 && c.net_delta_fp < 3 * FP as i128 + FP as i128);
        assert!(c.stress_up_usdc > c.liability_usdc);
        assert!(c.stress_down_usdc < c.liability_usdc);
    }

    #[test]
    fn short_side_is_a_put_with_negative_delta() {
        let p = params(7 * 86_400);
        let q = 2 * UNIT;
        let c = compute_series_cache(&[slot(12, 0, q)], &p).unwrap();
        let k = strike_at(p.ref_price, 12, p.spacing_bps).unwrap();
        let w = total_variance(
            sigma_at(&p.vol, p.mark_fp, k).unwrap(),
            7 * 86_400,
            0,
            false,
        )
        .unwrap();
        assert_eq!(
            c.liability_usdc,
            model_value_usdc(Side::Short, p.mark_fp, k, w, q).unwrap()
        );
        let pd = pair_at(p.mark_fp, k, w).unwrap().put_delta;
        assert!(pd < 0);
        assert_eq!(c.net_delta_fp, q as i128 * pd / UNIT as i128);
        assert!(c.stress_down_usdc > c.liability_usdc);
        assert!(c.stress_up_usdc < c.liability_usdc);
    }

    #[test]
    fn slots_and_sides_sum() {
        let p = params(3 * 86_400);
        let slots = [
            slot(-20, UNIT, 0),
            slot(0, 5 * UNIT, 2 * UNIT),
            slot(30, 0, 7),
        ];
        let c = compute_series_cache(&slots, &p).unwrap();
        let mut liab = 0u64;
        let mut up = 0u64;
        let mut dn = 0u64;
        let mut delta = 0i128;
        let (su, sd) = shocked(p.mark_fp, p.gap_bps);
        for sl in &slots {
            let one = compute_series_cache(core::slice::from_ref(sl), &p).unwrap();
            liab += one.liability_usdc;
            up += one.stress_up_usdc;
            dn += one.stress_down_usdc;
            let k = strike_at(p.ref_price, sl.idx, p.spacing_bps).unwrap();
            let w = total_variance(
                sigma_at(&p.vol, p.mark_fp, k).unwrap(),
                3 * 86_400,
                0,
                false,
            )
            .unwrap();
            let e = pair_at(p.mark_fp, k, w).unwrap();
            delta +=
                sl.long_qty as i128 * e.call_delta as i128 + sl.short_qty as i128 * e.put_delta;
            assert!(su > p.mark_fp && sd < p.mark_fp);
        }
        assert_eq!(
            (c.liability_usdc, c.stress_up_usdc, c.stress_down_usdc),
            (liab, up, dn)
        );
        // one division at the end (no per-slot truncation)
        assert_eq!(c.net_delta_fp, delta / UNIT as i128);
    }

    #[test]
    fn after_expiry_everything_is_intrinsic() {
        for secs in [0i64, -1, -86_400] {
            let p = params(secs);
            // K = 148.5 (idx -2): call ITM at 152, put OTM
            let slots = [slot(-2, UNIT, UNIT)];
            let c = compute_series_cache(&slots, &p).unwrap();
            let k = strike_at(p.ref_price, -2, p.spacing_bps).unwrap();
            let call = mul_div(
                UNIT as u128,
                p.mark_fp - k,
                100_000_000_000_000,
                Rounding::Floor,
            )
            .unwrap() as u64;
            assert_eq!(c.liability_usdc, call);
            // long delta 1, short delta 0
            assert_eq!(c.net_delta_fp, FP as i128);
            let (up, dn) = shocked(p.mark_fp, p.gap_bps);
            let v = |s: u128| {
                (mul_div(
                    UNIT as u128,
                    s.saturating_sub(k),
                    100_000_000_000_000,
                    Rounding::Floor,
                )
                .unwrap()
                    + mul_div(
                        UNIT as u128,
                        k.saturating_sub(s),
                        100_000_000_000_000,
                        Rounding::Floor,
                    )
                    .unwrap()) as u64
            };
            assert_eq!(c.stress_up_usdc, v(up));
            assert_eq!(c.stress_down_usdc, v(dn));
        }
    }

    #[test]
    fn full_gap_down_prices_a_zero_spot() {
        let mut p = params(86_400);
        p.gap_bps = 10_000;
        let slots = [slot(-4, UNIT, 3 * UNIT)];
        let c = compute_series_cache(&slots, &p).unwrap();
        let k = strike_at(p.ref_price, -4, p.spacing_bps).unwrap();
        // S = 0: the call is worthless, the put pays K
        let put = mul_div(3 * UNIT as u128, k, 100_000_000_000_000, Rounding::Floor).unwrap();
        assert_eq!(c.stress_down_usdc as u128, put);
        assert!(c.stress_up_usdc > c.liability_usdc);
    }

    #[test]
    fn pending_event_adds_variance() {
        let mut p = params(2 * 86_400);
        p.event_var_ppm = 4_000;
        let slots = [slot(0, UNIT, UNIT)];
        let quiet = compute_series_cache(&slots, &p).unwrap();
        p.event_ahead = true;
        let loud = compute_series_cache(&slots, &p).unwrap();
        assert!(loud.liability_usdc > quiet.liability_usdc);
    }

    #[test]
    fn event_ahead_flag() {
        use crate::constants::{KIND_DAILY, KIND_EVENT};
        let mut s = crate::state::Series {
            market: Pubkey::default(),
            expiry_ts: 1_000,
            kind: KIND_EVENT,
            label: [0; 24],
            event_ts: 500,
            event_var_ppm: 10,
            ref_price: FP,
            sale_cutoff_secs: 60,
            status: 0,
            slots: [StrikeSlot::default(); 16],
            net_delta_fp: 0,
            liability_usdc: 0,
            stress_up_usdc: 0,
            stress_down_usdc: 0,
            cache_slot: 0,
            samples_sum: 0,
            sample_count: 0,
            last_sample_ts: 0,
            settle_price: 0,
            spacing_bps: 50,
            bump: 0,
            last_sample_bucket: 0,
            last_sample_mark_slot: 0,
        };
        assert!(s.event_ahead(499));
        assert!(!s.event_ahead(500));
        assert!(!s.event_ahead(900));
        s.kind = KIND_DAILY;
        assert!(!s.event_ahead(0));
    }
}
