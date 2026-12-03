//! Settlement of an expired series (`record_sample`, `finalize_settlement`)
//! and `redeem` of its position tokens.
//!
//! A series settles on the Phoenix mark averaged over a sampling window, so
//! no single cranker picks the print:
//!
//! Sampling is bucketed: time after the expiry is cut into buckets of
//! `SETTLE_MIN_SAMPLE_GAP_SECS` (20 s), `bucket = (now - expiry_ts) / 20`,
//! and a bucket takes one sample, only in its first
//! `SETTLE_SAMPLE_ACCEPT_SECS` (5 s). A sampler can skip buckets but can't
//! wait inside one for a print it likes, and each sample needs a newer
//! Phoenix print than the last. The window (`SETTLE_WINDOW_SECS`, 300 s)
//! holds 15 buckets, so at most 15 samples.
//!
//! `record_sample` checks, in order:
//!  1. not paused, else `Paused`;
//!  2. `now >= expiry_ts`, else `SettlementNotReady`;
//!  3. not settled, else `AlreadySettled`;
//!  4. after the window (`now >= expiry_ts + SETTLE_WINDOW_SECS`) the
//!     `sampler` must be the keeper or the admin, else `Unauthorized`;
//!     inside the window anyone may sample (`sampler` is any signer,
//!     usually the fee payer);
//!  5. a fresh mark, else `MarkStale`;
//!  6. `(now - expiry_ts) % 20 < SETTLE_SAMPLE_ACCEPT_SECS`, else
//!     `SampleTooSoon`;
//!  7. the first sample, or a bucket after the last sample's, else
//!     `SampleTooSoon`;
//!  8. inside the window, or fewer than `SETTLE_MIN_SAMPLES` samples so
//!     far, else `SampleTooSoon`;
//!  9. the first sample, or a mark slot after the last sample's, else
//!     `SampleTooSoon` (no print counts twice);
//!
//! then adds the mark to `samples_sum`, counts it, stamps `last_sample_ts`,
//! `last_sample_bucket` and `last_sample_mark_slot`, and sets the status to
//! settling. Once the window has closed, sampling only goes on while the
//! series is short of `SETTLE_MIN_SAMPLES` (the keeper was down), by the
//! keeper or admin only, in the same buckets: nobody else can wait past the
//! window for prints they like. `SampleTooSoon` is the closest frozen code
//! for every timing refusal (6-9: "not now, wait for the next bucket / print
//! / the finalize"); the error list is a public contract and stays as is.
//!
//! `finalize_settlement` (permissionless):
//! - not settled, else `AlreadySettled`;
//! - `now >= expiry_ts + SETTLE_WINDOW_SECS` and at least
//!   `SETTLE_MIN_SAMPLES` samples, else `NotEnoughSamples`; it settles on
//!   the samples recorded, nothing else (those in the window, plus the late
//!   ones that brought a short series up to `SETTLE_MIN_SAMPLES`);
//! - except an empty series (`Series::is_empty`: no strike slot holds a
//!   long or short quantity): it pays nothing at any price, so it settles
//!   once `now >= expiry_ts` (else `NotEnoughSamples`), with any number of
//!   samples, zero included. Nothing can be bought or closed from the
//!   expiry on, so it stays empty. The keeper finalizes such series right
//!   after the expiry without sampling them;
//! - `settle_price = floor(samples_sum / sample_count)`, 0 with no samples
//!   (only an empty series gets there);
//! - total payout = sum over the used strike slots of
//!   `payoff_usdc(Long, K, settle, long_qty) + payoff_usdc(Short, K, settle,
//!   short_qty)`, `K = strike_at(ref_price, idx, spacing_bps)`, each floored;
//!   it is added to `vault.pending_payouts`. Redeems floor per redeem, so
//!   they never take out more than this (the floors' dust stays owed);
//! - status settled; the series caches (delta, liability, stress) are zeroed
//!   and `cache_slot` stamped: the liability now sits in the pending payouts;
//! - the stored NAV moves as `refresh_nav` would on the same inputs: `+
//!   cached liability - payout` (floored at 0), the liability taken as 0 for
//!   an empty series as `refresh_nav` does. The vault stress figure is left
//!   for `refresh_nav` to recompute (conservative, as `close`);
//! - the market's open notional drops by `floor(sum of outstanding qty *
//!   ref_price / 1e14)`, the whole series closed at once in `close`'s
//!   convention. Buys add `ceil` per trade and closes take `floor`, so this
//!   never releases more than the series added;
//! - the series leaves `market.live_series`: its entry is cleared in place
//!   (`Pubkey::default()`), the others keep their slots. `refresh_nav` and
//!   `hedge` walk the non-empty entries in slot order, and `create_series`
//!   fills the first empty one, so the expected order stays slot order, not
//!   creation order. `config.total_live_series` drops by one (saturating).
//!
//! Hedging: between the expiry and the finalize the series is still live,
//! so `refresh_nav` and `hedge` still want it, with its cache at intrinsic
//! value (`update_series` after expiry; deltas 0 or 1 per unit). Once
//! finalized it is gone from the live set, and the next `hedge` steers the
//! market's position to the remaining series' delta (the keeper unwinds).
//!
//! `redeem(strike_idx, side, qty)` checks, in order: settled, else
//! `SettlementNotReady`; `qty > 0`, else `BelowMinNotional`; the slot holds
//! at least `qty` (`MathOverflow`, unreachable: nobody holds more than the
//! supply); vault USDC covers `payout = payoff_usdc(side, K, settle_price,
//! qty)`, else `InsufficientLiquidity` (the payout is part of the pending
//! payouts, so the whole idle balance counts). It burns `qty` from the
//! holder, pays the payout from vault-usdc and takes it off
//! `vault.pending_payouts` (saturating); a zero payout still burns. Redeem
//! needs no mark and works while paused. A refusal moves nothing.

use crate::constants::*;
use crate::errors::UnwickedError;
use crate::events::{Redeemed, SampleRecorded, Settled};
use crate::ix::trade::slot_of;
use crate::math::bs::Side;
use crate::math::quote::{mul_div, payoff_usdc, strike_at, Rounding};
use crate::phoenix::read::{read_mark, PhoenixKeys};
use crate::state::{Config, Market, Series, StrikeSlot, Vault};
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount};
use anchor_spl::token_2022::{self, Token2022};
use anchor_spl::token_interface::{Mint, TokenAccount as PositionAccount};

/// qty (1e-8 underlying) * price (FP) -> micro-USDC.
const QTY_PRICE_TO_USDC: u64 = 100_000_000_000_000;

fn overflow() -> Error {
    error!(UnwickedError::MathOverflow)
}

/// What a finalize settles on and releases.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Settlement {
    pub settle_price: u128,
    pub total_payout_usdc: u64,
    /// Outstanding qty at the reference price (floor), off the market cap.
    pub open_notional_usdc: u64,
}

/// A redeem that passed every check.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RedeemQuote {
    pub slot: usize,
    pub strike: u128,
    pub payout_usdc: u64,
}

/// The sampling window has closed (late samples: keeper or admin only).
fn window_closed(series: &Series, now: i64) -> bool {
    now >= series.expiry_ts.saturating_add(SETTLE_WINDOW_SECS)
}

/// `record_sample` checks 1-4 (before the mark read); `sampler` signed.
pub fn check_sample_window(
    config: &Config,
    series: &Series,
    now: i64,
    sampler: &Pubkey,
) -> Result<()> {
    require!(!config.paused, UnwickedError::Paused);
    require!(now >= series.expiry_ts, UnwickedError::SettlementNotReady);
    require!(
        series.status != STATUS_SETTLED,
        UnwickedError::AlreadySettled
    );
    require!(
        !window_closed(series, now) || *sampler == config.keeper || *sampler == config.admin,
        UnwickedError::Unauthorized
    );
    Ok(())
}

/// `record_sample` checks 6-9 and the sample itself: `mark_fp` printed at
/// Phoenix slot `mark_slot`.
pub fn apply_sample(series: &mut Series, mark_fp: u128, mark_slot: u64, now: i64) -> Result<()> {
    let since = now
        .checked_sub(series.expiry_ts)
        .filter(|d| *d >= 0)
        .ok_or(UnwickedError::SettlementNotReady)?;
    let first = series.sample_count == 0;
    require!(
        since % SETTLE_MIN_SAMPLE_GAP_SECS < SETTLE_SAMPLE_ACCEPT_SECS,
        UnwickedError::SampleTooSoon
    );
    let bucket = (since / SETTLE_MIN_SAMPLE_GAP_SECS) as u64;
    require!(
        first || bucket > series.last_sample_bucket,
        UnwickedError::SampleTooSoon
    );
    require!(
        !window_closed(series, now) || series.sample_count < SETTLE_MIN_SAMPLES,
        UnwickedError::SampleTooSoon
    );
    require!(
        first || mark_slot > series.last_sample_mark_slot,
        UnwickedError::SampleTooSoon
    );
    let sum = series
        .samples_sum
        .checked_add(mark_fp)
        .ok_or_else(overflow)?;
    let count = series.sample_count.checked_add(1).ok_or_else(overflow)?;
    series.samples_sum = sum;
    series.sample_count = count;
    series.last_sample_ts = now;
    series.last_sample_bucket = bucket;
    series.last_sample_mark_slot = mark_slot;
    series.status = STATUS_SETTLING;
    Ok(())
}

/// Finalize checks and the settlement figures (see the module doc).
pub fn quote_settlement(series: &Series, now: i64) -> Result<Settlement> {
    require!(
        series.status != STATUS_SETTLED,
        UnwickedError::AlreadySettled
    );
    let ready = if series.is_empty() {
        // nothing to pay: no price needed, only the expiry
        now >= series.expiry_ts
    } else {
        now >= series.expiry_ts.saturating_add(SETTLE_WINDOW_SECS)
            && series.sample_count >= SETTLE_MIN_SAMPLES
    };
    require!(ready, UnwickedError::NotEnoughSamples);
    let settle_price = match series.sample_count {
        0 => 0,
        n => series.samples_sum / n as u128,
    };
    let mut payout: u128 = 0;
    let mut qty: u128 = 0;
    for sl in series.slots.iter().filter(|s| s.used) {
        let k = strike_at(series.ref_price, sl.idx, series.spacing_bps)?;
        payout += payoff_usdc(Side::Long, k, settle_price, sl.long_qty) as u128
            + payoff_usdc(Side::Short, k, settle_price, sl.short_qty) as u128;
        qty += sl.long_qty as u128 + sl.short_qty as u128;
    }
    let open = mul_div(qty, series.ref_price, QTY_PRICE_TO_USDC, Rounding::Floor)?;
    Ok(Settlement {
        settle_price,
        total_payout_usdc: u64::try_from(payout).map_err(|_| overflow())?,
        open_notional_usdc: u64::try_from(open).unwrap_or(u64::MAX),
    })
}

/// State changes of a finalize (see the module doc).
pub fn apply_settlement(
    st: &Settlement,
    series_key: &Pubkey,
    series: &mut Series,
    market: &mut Market,
    vault: &mut Vault,
    config: &mut Config,
    slot: u64,
) -> Result<()> {
    // `refresh_nav` counts an empty series as 0 whatever its cache says
    let liability = if series.is_empty() {
        0
    } else {
        series.liability_usdc
    };
    series.settle_price = st.settle_price;
    series.status = STATUS_SETTLED;
    series.net_delta_fp = 0;
    series.liability_usdc = 0;
    series.stress_up_usdc = 0;
    series.stress_down_usdc = 0;
    series.cache_slot = slot;
    vault.pending_payouts = vault
        .pending_payouts
        .checked_add(st.total_payout_usdc)
        .ok_or_else(overflow)?;
    // NAV = idle + equity - live liabilities - pending payouts
    vault.nav_usdc = (vault.nav_usdc as i128 + liability as i128 - st.total_payout_usdc as i128)
        .clamp(0, u64::MAX as i128) as u64;
    market.open_notional_usdc = market
        .open_notional_usdc
        .saturating_sub(st.open_notional_usdc);
    // a series is live from create_series to here; clear its entry in place
    if let Some(i) = market.live_series.iter().position(|k| k == series_key) {
        market.live_series[i] = Pubkey::default();
        config.total_live_series = config.total_live_series.saturating_sub(1);
    }
    Ok(())
}

/// `redeem` checks (see the module doc); `vault_usdc` is vault-usdc's balance.
pub fn quote_redeem(
    series: &Series,
    idx: i16,
    side: Side,
    qty: u64,
    vault_usdc: u64,
) -> Result<RedeemQuote> {
    require!(
        series.status == STATUS_SETTLED,
        UnwickedError::SettlementNotReady
    );
    require!(qty > 0, UnwickedError::BelowMinNotional);
    let slot = slot_of(series, idx).ok_or_else(overflow)?;
    let held = match side {
        Side::Long => series.slots[slot].long_qty,
        Side::Short => series.slots[slot].short_qty,
    };
    require!(held >= qty, UnwickedError::MathOverflow);
    let strike = strike_at(series.ref_price, idx, series.spacing_bps)?;
    let payout_usdc = payoff_usdc(side, strike, series.settle_price, qty);
    require!(
        vault_usdc >= payout_usdc,
        UnwickedError::InsufficientLiquidity
    );
    Ok(RedeemQuote {
        slot,
        strike,
        payout_usdc,
    })
}

/// State changes of a quoted redeem: the slot qty (the slot is freed when
/// both sides are empty) and the pending payouts.
pub fn apply_redeem(
    q: &RedeemQuote,
    series: &mut Series,
    vault: &mut Vault,
    side: Side,
    qty: u64,
) -> Result<()> {
    let sl = &mut series.slots[q.slot];
    let held = match side {
        Side::Long => &mut sl.long_qty,
        Side::Short => &mut sl.short_qty,
    };
    *held = held.checked_sub(qty).ok_or_else(overflow)?;
    if sl.long_qty == 0 && sl.short_qty == 0 {
        *sl = StrikeSlot::default();
    }
    vault.pending_payouts = vault.pending_payouts.saturating_sub(q.payout_usdc);
    Ok(())
}

pub fn handle_record_sample(ctx: Context<RecordSample>) -> Result<()> {
    let a = ctx.accounts;
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    check_sample_window(&a.config, &a.series, now, &a.sampler.key())?;
    let keys = PhoenixKeys::load(&a.global_config)?;
    let mark = read_mark(
        &keys,
        &a.perp_asset_map,
        &a.market.phoenix_market,
        a.market.asset_index,
        clock.slot,
        a.config.mark_fresh_slots,
    )?;
    apply_sample(&mut a.series, mark.price_fp, mark.slot, now)?;
    emit!(SampleRecorded {
        series: a.series.key(),
        mark: mark.price_fp,
        mark_slot: mark.slot,
        samples: a.series.sample_count,
        bucket: a.series.last_sample_bucket,
        ts: now,
    });
    Ok(())
}

pub fn handle_finalize_settlement(ctx: Context<FinalizeSettlement>) -> Result<()> {
    let a = ctx.accounts;
    let clock = Clock::get()?;
    let st = quote_settlement(&a.series, clock.unix_timestamp)?;
    let key = a.series.key();
    apply_settlement(
        &st,
        &key,
        &mut a.series,
        &mut a.market,
        &mut a.vault,
        &mut a.config,
        clock.slot,
    )?;
    emit!(Settled {
        series: key,
        settle_price: st.settle_price,
        samples: a.series.sample_count,
        total_payout: st.total_payout_usdc,
    });
    Ok(())
}

pub fn handle_redeem(ctx: Context<Redeem>, strike_idx: i16, side: Side, qty: u64) -> Result<()> {
    let a = ctx.accounts;
    let q = quote_redeem(&a.series, strike_idx, side, qty, a.vault_usdc.amount)?;

    token_2022::burn(
        CpiContext::new(
            a.token_2022_program.key(),
            token_2022::Burn {
                mint: a.position_mint.to_account_info(),
                from: a.holder_position.to_account_info(),
                authority: a.holder.to_account_info(),
            },
        ),
        qty,
    )?;
    if q.payout_usdc > 0 {
        let bump = [a.vault.bump];
        let seeds: &[&[u8]] = &[VAULT_SEED, &bump];
        token::transfer(
            CpiContext::new_with_signer(
                a.token_program.key(),
                token::Transfer {
                    from: a.vault_usdc.to_account_info(),
                    to: a.holder_usdc.to_account_info(),
                    authority: a.vault.to_account_info(),
                },
                &[seeds],
            ),
            q.payout_usdc,
        )?;
    }

    apply_redeem(&q, &mut a.series, &mut a.vault, side, qty)?;
    emit!(Redeemed {
        series: a.series.key(),
        idx: strike_idx,
        side: side as u8,
        qty,
        payout: q.payout_usdc,
        settle_price: a.series.settle_price,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct RecordSample<'info> {
    /// Anyone inside the sampling window; the keeper or the admin after it.
    pub sampler: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(
        address = series.market,
        seeds = [MARKET_SEED, market.symbol.as_ref()],
        bump = market.bump
    )]
    pub market: Box<Account<'info, Market>>,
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

#[derive(Accounts)]
pub struct FinalizeSettlement<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(
        mut,
        address = series.market,
        seeds = [MARKET_SEED, market.symbol.as_ref()],
        bump = market.bump
    )]
    pub market: Box<Account<'info, Market>>,
    #[account(
        mut,
        seeds = [SERIES_SEED, series.market.as_ref(), &series.expiry_ts.to_le_bytes()],
        bump = series.bump
    )]
    pub series: Box<Account<'info, Series>>,
}

#[derive(Accounts)]
#[instruction(strike_idx: i16, side: Side)]
pub struct Redeem<'info> {
    /// Owner of the tokens being redeemed.
    pub holder: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, address = vault.usdc)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        seeds = [SERIES_SEED, series.market.as_ref(), &series.expiry_ts.to_le_bytes()],
        bump = series.bump
    )]
    pub series: Box<Account<'info, Series>>,
    #[account(
        mut,
        seeds = [POS_SEED, series.key().as_ref(), &strike_idx.to_le_bytes(), &[side as u8]],
        bump,
        mint::token_program = token_2022_program,
    )]
    pub position_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        mut,
        token::mint = position_mint,
        token::authority = holder,
        token::token_program = token_2022_program,
    )]
    pub holder_position: Box<InterfaceAccount<'info, PositionAccount>>,
    /// Receives the payout (any USDC account).
    #[account(
        mut,
        token::mint = config.usdc_mint,
        token::token_program = token_program,
    )]
    pub holder_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub token_2022_program: Program<'info, Token2022>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::bs::VolParams;
    use crate::math::fixed::FP;
    use crate::math::quote::{payoff_usdc, strike_at};
    use crate::state::StrikeSlot;

    const EXPIRY: i64 = 1_796_400_000;
    const UNIT: u64 = 100_000_000;
    const USDC: u64 = 1_000_000;

    fn code<T: core::fmt::Debug>(r: Result<T>) -> u32 {
        match r {
            Err(anchor_lang::error::Error::AnchorError(e)) => e.error_code_number,
            other => panic!("expected an error, got {other:?}"),
        }
    }
    fn ours(e: UnwickedError) -> u32 {
        6000 + e as u32
    }

    fn series() -> Series {
        let mut slots = [StrikeSlot::default(); MAX_STRIKE_SLOTS];
        slots[0] = StrikeSlot {
            idx: -20,
            used: true,
            long_qty: 2 * UNIT,
            short_qty: 0,
        };
        slots[3] = StrikeSlot {
            idx: 20,
            used: true,
            long_qty: 0,
            short_qty: 3 * UNIT + 7,
        };
        Series {
            market: Pubkey::new_unique(),
            expiry_ts: EXPIRY,
            kind: KIND_DAILY,
            label: [0; 24],
            event_ts: 0,
            event_var_ppm: 0,
            ref_price: 150 * FP,
            sale_cutoff_secs: SALE_CUTOFF_DAILY_SECS,
            status: STATUS_OPEN,
            slots,
            net_delta_fp: 123,
            liability_usdc: 40 * USDC,
            stress_up_usdc: 70 * USDC,
            stress_down_usdc: 50 * USDC,
            cache_slot: 7,
            samples_sum: 0,
            sample_count: 0,
            last_sample_ts: 0,
            settle_price: 0,
            spacing_bps: 50,
            bump: 0,
            last_sample_bucket: 0,
            last_sample_mark_slot: 0,
        }
    }

    fn market(live: &[Pubkey]) -> Market {
        let mut live_series = [Pubkey::default(); MAX_LIVE_SERIES];
        live_series[..live.len()].copy_from_slice(live);
        Market {
            symbol: [0; 16],
            phoenix_market: Pubkey::default(),
            asset_index: 0,
            tick_size: 1,
            base_lots_decimals: 3,
            isolated_sub: 0,
            hedge_band_usdc: 0,
            max_hedge_step_lots: 0,
            slippage_bps: 30,
            hedge_base_lots: 0,
            hedge_slot: 0,
            max_lev: 20,
            spacing_bps: 50,
            gap_bps: 1_500,
            max_open_notional_usdc: 100_000 * USDC,
            open_notional_usdc: 2_000 * USDC,
            vol: VolParams::default(),
            sigma_min_ppm: 0,
            sigma_max_ppm: 0,
            spread_bps: 0,
            min_fee_bps: 0,
            funding_ppm_per_hour: 0,
            params_ts: 0,
            live_series,
            bump: 0,
            last_order_slot: 0,
        }
    }

    fn vault() -> Vault {
        Vault {
            usdc: Pubkey::default(),
            share_mint: Pubkey::default(),
            nav_usdc: 10_000 * USDC,
            nav_slot: 1,
            nav_min_cache_slot: 1,
            pending_payouts: 5 * USDC,
            stress_loss_usdc: 9 * USDC,
            hedger_bump: 0,
            bump: 0,
            pending_phoenix_withdraw_usdc: 0,
        }
    }

    fn config(live: u16) -> Config {
        Config {
            admin: Pubkey::default(),
            risk_authority: Pubkey::default(),
            keeper: Pubkey::default(),
            usdc_mint: Pubkey::default(),
            paused: false,
            mark_fresh_slots: MARK_FRESH_SLOTS,
            cache_fresh_slots: CACHE_FRESH_SLOTS,
            nav_fresh_slots: NAV_FRESH_SLOTS,
            params_stale_secs: PARAMS_STALE_SECS,
            stress_cap_bps: STRESS_CAP_BPS,
            markets: [Pubkey::default(); MAX_MARKETS],
            market_count: 1,
            total_live_series: live,
            bump: 0,
            hedge_books: [Pubkey::default(); MAX_MARKETS],
            hedge_subs: [0; MAX_MARKETS],
        }
    }

    /// Three samples at the gap from the expiry.
    fn sampled(marks: [u128; 3]) -> Series {
        let mut s = series();
        for (i, m) in marks.into_iter().enumerate() {
            let now = EXPIRY + i as i64 * SETTLE_MIN_SAMPLE_GAP_SECS;
            apply_sample(&mut s, m, 100 + i as u64, now).unwrap();
        }
        s
    }

    const GAP: i64 = SETTLE_MIN_SAMPLE_GAP_SECS;

    #[test]
    fn sample_window_checks() {
        let keeper = Pubkey::new_unique();
        let admin = Pubkey::new_unique();
        let anyone = Pubkey::new_unique();
        let mut c = config(1);
        c.keeper = keeper;
        c.admin = admin;
        let mut s = series();
        let close = EXPIRY + SETTLE_WINDOW_SECS;
        assert_eq!(
            code(check_sample_window(&c, &s, EXPIRY - 1, &anyone)),
            ours(UnwickedError::SettlementNotReady)
        );
        // inside the window anyone samples, after it the keeper or admin
        check_sample_window(&c, &s, EXPIRY, &anyone).unwrap();
        check_sample_window(&c, &s, close - 1, &anyone).unwrap();
        for now in [close, close + 10_000] {
            assert_eq!(
                code(check_sample_window(&c, &s, now, &anyone)),
                ours(UnwickedError::Unauthorized)
            );
            check_sample_window(&c, &s, now, &keeper).unwrap();
            check_sample_window(&c, &s, now, &admin).unwrap();
        }
        // paused: refused first
        c.paused = true;
        assert_eq!(
            code(check_sample_window(&c, &s, EXPIRY - 1, &keeper)),
            ours(UnwickedError::Paused)
        );
        c.paused = false;
        s.status = STATUS_SETTLED;
        assert_eq!(
            code(check_sample_window(&c, &s, close + 1, &anyone)),
            ours(UnwickedError::AlreadySettled)
        );
    }

    #[test]
    fn one_sample_per_bucket_in_its_first_seconds() {
        let mut s = series();
        // offset 5 of bucket 0 is past its accept window
        assert_eq!(
            code(apply_sample(
                &mut s,
                150 * FP,
                10,
                EXPIRY + SETTLE_SAMPLE_ACCEPT_SECS
            )),
            ours(UnwickedError::SampleTooSoon)
        );
        apply_sample(&mut s, 150 * FP, 10, EXPIRY + SETTLE_SAMPLE_ACCEPT_SECS - 1).unwrap();
        assert_eq!(
            (
                s.status,
                s.sample_count,
                s.samples_sum,
                s.last_sample_bucket,
                s.last_sample_mark_slot
            ),
            (STATUS_SETTLING, 1, 150 * FP, 0, 10)
        );
        // bucket 0 is used; bucket 1 opens at +20 for 5 s
        for dt in [SETTLE_SAMPLE_ACCEPT_SECS, GAP - 1] {
            assert_eq!(
                code(apply_sample(&mut s, 151 * FP, 11, EXPIRY + dt)),
                ours(UnwickedError::SampleTooSoon),
                "dt {dt}"
            );
        }
        apply_sample(&mut s, 151 * FP, 11, EXPIRY + GAP).unwrap();
        // the same bucket again, even on a newer print
        assert_eq!(
            code(apply_sample(&mut s, 152 * FP, 12, EXPIRY + GAP + 1)),
            ours(UnwickedError::SampleTooSoon)
        );
        // buckets can be skipped
        apply_sample(&mut s, 152 * FP, 12, EXPIRY + 7 * GAP + 4).unwrap();
        assert_eq!((s.sample_count, s.last_sample_bucket), (3, 7));
        assert_eq!(s.samples_sum, 453 * FP);
        // the window holds 15 buckets (0..=14)
        assert_eq!(SETTLE_WINDOW_SECS / GAP, 15);
        apply_sample(&mut s, 153 * FP, 13, EXPIRY + 14 * GAP).unwrap();
        assert_eq!(s.last_sample_bucket, 14);
    }

    #[test]
    fn sample_needs_a_newer_print() {
        let mut s = series();
        apply_sample(&mut s, 150 * FP, 50, EXPIRY).unwrap();
        for slot in [49, 50] {
            assert_eq!(
                code(apply_sample(&mut s, 151 * FP, slot, EXPIRY + GAP)),
                ours(UnwickedError::SampleTooSoon),
                "slot {slot}"
            );
        }
        assert_eq!((s.sample_count, s.last_sample_mark_slot), (1, 50));
        apply_sample(&mut s, 151 * FP, 51, EXPIRY + GAP).unwrap();
        assert_eq!((s.sample_count, s.last_sample_mark_slot), (2, 51));
    }

    #[test]
    fn sample_count_saturates_with_an_error() {
        // unreachable in practice (15 buckets in the window), still checked
        let mut s = series();
        s.sample_count = u8::MAX;
        s.last_sample_ts = EXPIRY;
        assert_eq!(
            code(apply_sample(&mut s, FP, 9, EXPIRY + GAP)),
            ours(UnwickedError::MathOverflow)
        );
        // the refused sample changed nothing
        assert_eq!(
            (s.sample_count, s.last_sample_ts, s.last_sample_bucket),
            (u8::MAX, EXPIRY, 0)
        );
        let st = quote_settlement(&s, EXPIRY + SETTLE_WINDOW_SECS).unwrap();
        assert_eq!(st.settle_price, s.samples_sum / u8::MAX as u128);
    }

    /// Once the window has closed, samples only until there are
    /// `SETTLE_MIN_SAMPLES`, in the same buckets.
    #[test]
    fn late_sampling_closes_at_three() {
        let close = EXPIRY + SETTLE_WINDOW_SECS;
        // three in the window, a fourth in the last bucket is fine
        let mut s = sampled([150 * FP, 151 * FP, 152 * FP]);
        let mut inside = s.clone();
        apply_sample(&mut inside, 153 * FP, 200, close - GAP).unwrap();
        assert_eq!(inside.sample_count, 4);
        // at the close and after: refused, nothing changes
        for now in [close, close + 1, close + 10 * SETTLE_WINDOW_SECS] {
            assert_eq!(
                code(apply_sample(&mut s, 200 * FP, 200, now)),
                ours(UnwickedError::SampleTooSoon),
                "now {now}"
            );
        }
        assert_eq!((s.sample_count, s.samples_sum), (3, 453 * FP));
        // the keeper was down: late samples until three, one per bucket
        let mut late = series();
        apply_sample(&mut late, 150 * FP, 10, close + 4).unwrap();
        assert_eq!(
            code(apply_sample(&mut late, 150 * FP, 11, close + GAP + 5)),
            ours(UnwickedError::SampleTooSoon)
        );
        apply_sample(&mut late, 151 * FP, 11, close + GAP).unwrap();
        apply_sample(&mut late, 152 * FP, 12, close + 5 * GAP).unwrap();
        assert_eq!(late.sample_count, 3);
        assert_eq!(
            code(apply_sample(&mut late, 153 * FP, 13, close + 6 * GAP)),
            ours(UnwickedError::SampleTooSoon)
        );
        let st = quote_settlement(&late, close + 6 * GAP).unwrap();
        assert_eq!(st.settle_price, 151 * FP);
    }

    #[test]
    fn finalize_needs_the_window_and_three_samples() {
        let two = {
            let mut s = series();
            apply_sample(&mut s, 150 * FP, 1, EXPIRY).unwrap();
            apply_sample(&mut s, 151 * FP, 2, EXPIRY + GAP).unwrap();
            s
        };
        assert_eq!(
            code(quote_settlement(&two, EXPIRY + 10 * SETTLE_WINDOW_SECS)),
            ours(UnwickedError::NotEnoughSamples)
        );
        let three = sampled([150 * FP, 151 * FP, 152 * FP]);
        assert_eq!(
            code(quote_settlement(&three, EXPIRY + SETTLE_WINDOW_SECS - 1)),
            ours(UnwickedError::NotEnoughSamples)
        );
        assert!(quote_settlement(&three, EXPIRY + SETTLE_WINDOW_SECS).is_ok());
        assert_eq!(
            code(quote_settlement(&series(), EXPIRY - 1)),
            ours(UnwickedError::NotEnoughSamples)
        );
        let mut done = three;
        done.status = STATUS_SETTLED;
        assert_eq!(
            code(quote_settlement(&done, EXPIRY + SETTLE_WINDOW_SECS)),
            ours(UnwickedError::AlreadySettled)
        );
    }

    /// An empty series (no open quantity in any slot) needs only the expiry:
    /// no samples, price 0, nothing to pay or release.
    #[test]
    fn empty_series_settles_at_the_expiry_without_samples() {
        let mut empty = series();
        for sl in empty.slots.iter_mut() {
            sl.long_qty = 0;
            sl.short_qty = 0;
        }
        assert!(empty.is_empty() && !series().is_empty());
        assert_eq!(
            code(quote_settlement(&empty, EXPIRY - 1)),
            ours(UnwickedError::NotEnoughSamples)
        );
        let st = quote_settlement(&empty, EXPIRY).unwrap();
        assert_eq!(st, Settlement::default());
        // a sample or two taken anyway: their mean, still nothing owed
        let mut one = empty.clone();
        apply_sample(&mut one, 150 * FP, 1, EXPIRY).unwrap();
        apply_sample(&mut one, 153 * FP, 2, EXPIRY + GAP).unwrap();
        let st = quote_settlement(&one, EXPIRY + GAP).unwrap();
        assert_eq!(
            (st.settle_price, st.total_payout_usdc, st.open_notional_usdc),
            (151 * FP + FP / 2, 0, 0)
        );
        // one unit anywhere and the full rule is back
        let mut held = empty.clone();
        held.slots[9].short_qty = 1;
        assert_eq!(
            code(quote_settlement(&held, EXPIRY + 10 * SETTLE_WINDOW_SECS)),
            ours(UnwickedError::NotEnoughSamples)
        );
        let mut done = empty.clone();
        done.status = STATUS_SETTLED;
        assert_eq!(
            code(quote_settlement(&done, EXPIRY)),
            ours(UnwickedError::AlreadySettled)
        );
    }

    /// A stale cache left in an empty series doesn't move NAV at finalize:
    /// `refresh_nav` already counted it as 0.
    #[test]
    fn apply_settlement_ignores_an_empty_series_cache() {
        let key = Pubkey::new_unique();
        let mut s = series();
        for sl in s.slots.iter_mut() {
            sl.long_qty = 0;
            sl.short_qty = 0;
        }
        assert_eq!(s.liability_usdc, 40 * USDC);
        let mut m = market(&[key]);
        let (mut v, mut c) = (vault(), config(1));
        let (nav0, pending0, open0) = (v.nav_usdc, v.pending_payouts, m.open_notional_usdc);
        let st = quote_settlement(&s, EXPIRY).unwrap();
        apply_settlement(&st, &key, &mut s, &mut m, &mut v, &mut c, 42).unwrap();
        assert_eq!(
            (s.status, s.settle_price, s.sample_count),
            (STATUS_SETTLED, 0, 0)
        );
        assert_eq!((s.net_delta_fp, s.liability_usdc, s.cache_slot), (0, 0, 42));
        assert_eq!((v.nav_usdc, v.pending_payouts), (nav0, pending0));
        assert_eq!(m.open_notional_usdc, open0);
        assert_eq!(m.live_series, [Pubkey::default(); MAX_LIVE_SERIES]);
        assert_eq!(c.total_live_series, 0);
    }

    /// Floor mean, payoff per slot side (floored), open notional of every
    /// outstanding qty at the reference price (floored).
    #[test]
    fn settlement_figures() {
        let marks = [160 * FP + 1, 161 * FP, 162 * FP + 1];
        let s = sampled(marks);
        let st = quote_settlement(&s, EXPIRY + SETTLE_WINDOW_SECS).unwrap();
        let settle = (marks[0] + marks[1] + marks[2]) / 3;
        assert_eq!(settle, 161 * FP); // 483e12 + 2 over 3, floored
        assert_eq!(st.settle_price, settle);
        let kl = strike_at(s.ref_price, -20, 50).unwrap();
        let ks = strike_at(s.ref_price, 20, 50).unwrap();
        assert_eq!((kl, ks), (135 * FP, 165 * FP));
        let want = payoff_usdc(Side::Long, kl, settle, 2 * UNIT)
            + payoff_usdc(Side::Short, ks, settle, 3 * UNIT + 7);
        assert_eq!(want, 52 * USDC + 12 * USDC); // 2 x 26 + ~3 x 4, floored
        assert_eq!(st.total_payout_usdc, want);
        // (2e8 + 3e8 + 7) qty at $150 = 750_000_010.5, floored
        assert_eq!(st.open_notional_usdc, 750 * USDC + 10);
    }

    #[test]
    fn apply_settlement_moves_the_liability_and_frees_the_slot() {
        let key = Pubkey::new_unique();
        let (a, b) = (Pubkey::new_unique(), Pubkey::new_unique());
        let mut s = sampled([160 * FP, 161 * FP, 162 * FP]);
        let mut m = market(&[a, key, b]);
        let (mut v, mut c) = (vault(), config(3));
        let st = quote_settlement(&s, EXPIRY + SETTLE_WINDOW_SECS).unwrap();
        let (nav0, liab0) = (v.nav_usdc, s.liability_usdc);
        apply_settlement(&st, &key, &mut s, &mut m, &mut v, &mut c, 99).unwrap();
        assert_eq!(s.status, STATUS_SETTLED);
        assert_eq!(s.settle_price, st.settle_price);
        assert_eq!(
            (
                s.net_delta_fp,
                s.liability_usdc,
                s.stress_up_usdc,
                s.stress_down_usdc,
                s.cache_slot
            ),
            (0, 0, 0, 0, 99)
        );
        assert_eq!(s.slots, series().slots, "slots keep the outstanding qty");
        assert_eq!(v.pending_payouts, 5 * USDC + st.total_payout_usdc);
        assert_eq!(v.nav_usdc, nav0 + liab0 - st.total_payout_usdc);
        assert_eq!(v.stress_loss_usdc, 9 * USDC, "left to refresh_nav");
        assert_eq!(m.open_notional_usdc, 2_000 * USDC - st.open_notional_usdc);
        // cleared in place: the others keep their slots and order
        assert_eq!(m.live_series, [a, Pubkey::default(), b, Pubkey::default()]);
        assert_eq!(c.total_live_series, 2);
    }

    #[test]
    fn apply_settlement_floors() {
        let key = Pubkey::new_unique();
        let mut s = sampled([300 * FP, 300 * FP, 300 * FP]);
        s.liability_usdc = 0;
        let mut m = market(&[key]);
        m.open_notional_usdc = 3;
        let mut v = vault();
        v.nav_usdc = 1;
        let mut c = config(0);
        let st = quote_settlement(&s, EXPIRY + SETTLE_WINDOW_SECS).unwrap();
        assert!(st.total_payout_usdc > 1);
        apply_settlement(&st, &key, &mut s, &mut m, &mut v, &mut c, 1).unwrap();
        assert_eq!(v.nav_usdc, 0, "NAV floored at 0");
        assert_eq!(m.open_notional_usdc, 0);
        assert_eq!(c.total_live_series, 0);
        assert_eq!(m.live_series, [Pubkey::default(); MAX_LIVE_SERIES]);
    }

    #[test]
    fn redeem_quote_and_apply() {
        let key = Pubkey::new_unique();
        let mut s = sampled([131 * FP, 130 * FP, 132 * FP]);
        let st = quote_settlement(&s, EXPIRY + SETTLE_WINDOW_SECS).unwrap();
        let mut v = vault();
        v.pending_payouts = 0;
        apply_settlement(
            &st,
            &key,
            &mut s,
            &mut market(&[key]),
            &mut v,
            &mut config(1),
            1,
        )
        .unwrap();
        let owed = v.pending_payouts;
        // short at 165 settles at 131: 34 per unit
        assert_eq!(
            owed,
            payoff_usdc(Side::Short, 165 * FP, 131 * FP, 3 * UNIT + 7)
        );

        let q = quote_redeem(&s, 20, Side::Short, UNIT, u64::MAX).unwrap();
        assert_eq!((q.slot, q.strike, q.payout_usdc), (3, 165 * FP, 34 * USDC));
        // the vault must hold the payout itself (it is part of the pending)
        assert_eq!(
            code(quote_redeem(&s, 20, Side::Short, UNIT, 34 * USDC - 1)),
            ours(UnwickedError::InsufficientLiquidity)
        );
        assert!(quote_redeem(&s, 20, Side::Short, UNIT, 34 * USDC).is_ok());
        apply_redeem(&q, &mut s, &mut v, Side::Short, UNIT).unwrap();
        assert_eq!(s.slots[3].short_qty, 2 * UNIT + 7);
        assert_eq!(v.pending_payouts, owed - 34 * USDC);

        // the worthless long: payout 0 (still burns), liquidity not needed
        let ql = quote_redeem(&s, -20, Side::Long, 2 * UNIT, 0).unwrap();
        assert_eq!(ql.payout_usdc, 0);
        apply_redeem(&ql, &mut s, &mut v, Side::Long, 2 * UNIT).unwrap();
        assert_eq!(s.slots[0], StrikeSlot::default(), "an empty slot is freed");
        assert_eq!(v.pending_payouts, owed - 34 * USDC);

        // more than outstanding, an unknown strike, zero qty
        assert_eq!(
            code(quote_redeem(&s, 20, Side::Short, 2 * UNIT + 8, u64::MAX)),
            ours(UnwickedError::MathOverflow)
        );
        assert_eq!(
            code(quote_redeem(&s, 21, Side::Short, 1, u64::MAX)),
            ours(UnwickedError::MathOverflow)
        );
        assert_eq!(
            code(quote_redeem(&s, 20, Side::Short, 0, u64::MAX)),
            ours(UnwickedError::BelowMinNotional)
        );
        // the rest pays out with at most the floors' dust left owed
        let qr = quote_redeem(&s, 20, Side::Short, 2 * UNIT + 7, u64::MAX).unwrap();
        apply_redeem(&qr, &mut s, &mut v, Side::Short, 2 * UNIT + 7).unwrap();
        assert!(v.pending_payouts <= 1, "dust {}", v.pending_payouts);
        assert_eq!(s.slots[3], StrikeSlot::default());
    }

    #[test]
    fn redeem_waits_for_settlement() {
        for status in [STATUS_OPEN, STATUS_SETTLING] {
            let mut s = series();
            s.status = status;
            s.settle_price = 200 * FP;
            assert_eq!(
                code(quote_redeem(&s, -20, Side::Long, UNIT, u64::MAX)),
                ours(UnwickedError::SettlementNotReady)
            );
        }
    }

    #[test]
    fn pending_payouts_saturate() {
        let key = Pubkey::new_unique();
        let mut s = sampled([200 * FP, 200 * FP, 200 * FP]);
        let st = quote_settlement(&s, EXPIRY + SETTLE_WINDOW_SECS).unwrap();
        let mut v = vault();
        apply_settlement(
            &st,
            &key,
            &mut s,
            &mut market(&[key]),
            &mut v,
            &mut config(1),
            1,
        )
        .unwrap();
        v.pending_payouts = 1;
        let q = quote_redeem(&s, -20, Side::Long, 2 * UNIT, u64::MAX).unwrap();
        assert!(q.payout_usdc > 1);
        apply_redeem(&q, &mut s, &mut v, Side::Long, 2 * UNIT).unwrap();
        assert_eq!(v.pending_payouts, 0);
    }
}
