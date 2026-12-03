//! `buy` and `close` of protected positions.
//!
//! A protected LONG is `qty` of a European call at a floor K < S, a
//! protected SHORT `qty` of a put at a ceiling K > S (`qty` in 1e-8 units of
//! the underlying, one Token-2022 token per unit of qty). Both sides price
//! at the Phoenix mark S on the series' smile, with the series cache's
//! convention (`ix::cache`):
//! - `(w, mid) = strike_eval(vol, S, K, T, event)`, `delta` = the side's
//!   delta from `mid`;
//! - `(model, intrinsic) = model_and_intrinsic(side, S, K, w, qty)`;
//! - `notional = floor(qty * S / 1e14)` for the minimum checks, and
//!   `fee_notional = ceil(qty * S / 1e14)` for the min fee and funding (so
//!   their rounding never favours the trader);
//! - `cost = ask_usdc(model, intrinsic, fee_notional, spread, min_fee,
//!   funding_addon_usdc(fee_notional, |delta|, funding_ppm_per_hour, T))`;
//! - `proceeds = bid_usdc(model, intrinsic, fee_notional, spread', min_fee)`,
//!   where `spread'` is the market spread, doubled (at most 100% of the
//!   time value) while the risk params are stale.
//!
//! `buy` checks, in this order, each failure with its own code:
//!  1. `Paused`;
//!  2. series open, else `SeriesNotOpen`;
//!  3. `now < expiry - sale_cutoff_secs`, else `InsideSaleCutoff`;
//!  4. mark fresh, else `MarkStale`;
//!  5. `now - params_ts <= params_stale_secs`, else `ParamsStale`;
//!  6. `|idx| <= STRIKE_IDX_MAX` and a positive strike, else
//!     `StrikeOffGrid` (the position mint, a PDA of the index, only exists
//!     for on-grid strikes, so the account check normally refuses first);
//!  7. `check_leverage` at the horizon's cap: `max_lev` for daily series,
//!     `min(max_lev, 10)` for weekly and event series;
//!  8. `notional >= $1`, or `>= $25` (`MIN_NEW_SLOT_NOTIONAL_USDC`) when
//!     no slot holds this strike yet (the buy would open one), else
//!     `BelowMinNotional`: filling a series' 16 slots costs real money;
//!  9. a strike slot holding this index, or a free one, else
//!     `StrikeSlotsFull`;
//! 10. open notional within the market cap, else `NotionalCapExceeded`;
//! 11. NAV refreshed within `nav_fresh_slots`, else `NavStale`; then
//!     `vault.stress_loss + this trade's stress <= stress_cap * NAV`, else
//!     `StressCapExceeded`;
//! 12. `cost <= max_cost`, else `SlippageExceeded`.
//!
//! A trade's stress is `max(value at S(1+gap), value at S(1-gap)) - mid
//! value` (at least 0), both legs at the mid's `w` (sticky strike, as
//! `update_series`). A buy adds it to `vault.stress_loss_usdc`, so buys
//! inside one NAV window add up; `refresh_nav` recomputes the vault figure
//! from the caches and the hedge. A close leaves it (conservative).
//!
//! Series caches: a buy adds the position's delta (`qty * delta / 1e8`),
//! mid value and stress-leg values; a close subtracts the same quantities
//! at the close-time mark (floored at 0). Neither touches `cache_slot`, so
//! only `update_series` vouches for a whole recompute, with one exception:
//! a buy into an empty series (`Series::is_empty`, no open quantity before
//! the trade) sets the caches to the trade's own values and stamps
//! `cache_slot` with the current slot. That is exact: the series' whole
//! book is this one position, valued at this mark and clock with
//! `update_series`' convention, so its cache equals what `update_series`
//! would compute in the same slot, and whatever an earlier close left in
//! the old cache is dropped. `refresh_nav` and `hedge` can use it at once
//! (an empty series' cache is usually old: the keeper does not update
//! empty series). The stored NAV moves
//! the way `refresh_nav`'s formula would on the same caches, as deposits
//! and withdrawals already do: `+ (cost - model)` on a buy, `+ (released
//! liability - proceeds)` on a close (the stress check itself uses the NAV
//! from before the trade).
//!
//! Open notional (the market cap) is counted at the series' reference
//! price, `qty * ref_price / 1e14`, rounded up on a buy and down on a close:
//! a close frees exactly its qty's share whatever the mark did since, and
//! settlement can release a whole series from its slot quantities.
//!
//! `close` checks, in order: series open and before expiry
//! (`SeriesNotOpen`), fresh mark (`MarkStale`), `qty > 0`
//! (`BelowMinNotional`), `proceeds >= min_proceeds` (`SlippageExceeded`),
//! vault USDC beyond the pending payouts covers the proceeds
//! (`InsufficientLiquidity`). It never needs fresh params and works while
//! paused: our own switches don't block exits. It burns the holder's tokens
//! and pays the bid; a refusal moves nothing.

use crate::constants::*;
use crate::errors::UnwickedError;
use crate::events::{Bought, Closed};
use crate::ix::cache::shocked_marks;
use crate::ix::vault::stress_within_cap;
use crate::math::bs::{strike_eval, Side};
use crate::math::quote::{
    ask_usdc, bid_usdc, check_leverage, funding_addon_usdc, model_and_intrinsic, notional_usdc,
    strike_at, Rounding,
};
use crate::phoenix::read::{read_mark, PhoenixKeys};
use crate::state::{Config, Market, Series, StrikeSlot, Vault};
use anchor_lang::prelude::*;
use anchor_spl::associated_token::{
    self, get_associated_token_address_with_program_id, AssociatedToken,
};
use anchor_spl::token::{self, Token, TokenAccount};
use anchor_spl::token_2022::{self, Token2022};
use anchor_spl::token_interface::{Mint, TokenAccount as PositionAccount};

/// Position qty per underlying unit (8 decimals).
const QTY_PER_UNIT: i128 = 100_000_000;

fn overflow() -> Error {
    error!(UnwickedError::MathOverflow)
}

/// One position's share of the series cache: signed delta in underlying
/// units (FP), then its mid and stress-leg values (micro-USDC).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CacheDelta {
    pub net_delta_fp: i128,
    pub liability_usdc: u64,
    pub stress_up_usdc: u64,
    pub stress_down_usdc: u64,
}

impl CacheDelta {
    /// max(up - mid, down - mid, 0).
    pub fn stress_usdc(&self) -> u64 {
        self.stress_up_usdc
            .max(self.stress_down_usdc)
            .saturating_sub(self.liability_usdc)
    }
}

/// A buy that passed every check, and what it changes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuyQuote {
    /// Index into `Series.slots` (existing slot of the strike, or a free one).
    pub slot: usize,
    pub strike: u128,
    /// qty at the mark (floor): the minimum-notional checks.
    pub notional_usdc: u64,
    /// qty at the mark (ceil): the min fee and funding terms.
    pub fee_notional_usdc: u64,
    /// qty at the series' reference price (ceil): the market cap's count.
    pub open_notional_usdc: u64,
    pub model_usdc: u64,
    pub intrinsic_usdc: u64,
    pub funding_usdc: u64,
    pub cost_usdc: u64,
    pub cache: CacheDelta,
    pub stress_usdc: u64,
}

/// A close that passed every check, and what it changes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CloseQuote {
    pub slot: usize,
    pub strike: u128,
    pub notional_usdc: u64,
    /// qty at the mark (ceil): the min fee term.
    pub fee_notional_usdc: u64,
    /// qty at the series' reference price (floor), released from the cap.
    pub open_notional_usdc: u64,
    pub model_usdc: u64,
    pub intrinsic_usdc: u64,
    pub spread_bps: u16,
    pub proceeds_usdc: u64,
    pub cache: CacheDelta,
}

/// Leverage offered on a series: the market's cap on daily series, at most
/// `MAX_LEVERAGE_LONG_SERIES` on weekly and event series.
pub fn max_leverage(series_kind: u8, market_max_lev: u8) -> u8 {
    if series_kind == KIND_DAILY {
        market_max_lev
    } else {
        market_max_lev.min(MAX_LEVERAGE_LONG_SERIES)
    }
}

/// Buy checks 1-3: not paused, series open, before the sale cutoff.
pub fn check_sale_open(config: &Config, series: &Series, now: i64) -> Result<()> {
    require!(!config.paused, UnwickedError::Paused);
    require!(series.status == STATUS_OPEN, UnwickedError::SeriesNotOpen);
    require!(
        now < series.expiry_ts.saturating_sub(series.sale_cutoff_secs),
        UnwickedError::InsideSaleCutoff
    );
    Ok(())
}

/// Close: series open and not expired.
pub fn check_close_open(series: &Series, now: i64) -> Result<()> {
    require!(
        series.status == STATUS_OPEN && now < series.expiry_ts,
        UnwickedError::SeriesNotOpen
    );
    Ok(())
}

fn params_fresh(config: &Config, market: &Market, now: i64) -> bool {
    now.saturating_sub(market.params_ts) <= config.params_stale_secs
}

struct Valuation {
    model: u64,
    intrinsic: u64,
    /// Per-unit delta of the side (call delta, or the negative put delta).
    delta_fp: i128,
    cache: CacheDelta,
}

/// `qty` of `side` at strike `k`, valued at `mark` as `update_series` does.
fn value_position(
    series: &Series,
    market: &Market,
    mark: u128,
    now: i64,
    k: u128,
    side: Side,
    qty: u64,
) -> Result<Valuation> {
    let secs = series.expiry_ts.saturating_sub(now);
    let (w, mid) = strike_eval(
        &market.vol,
        mark,
        k,
        secs,
        series.event_var_ppm,
        series.event_ahead(now),
    )?;
    let (model, intrinsic) = model_and_intrinsic(side, mark, k, w, qty)?;
    let (s_up, s_down) = shocked_marks(mark, market.gap_bps)?;
    let (up, _) = model_and_intrinsic(side, s_up, k, w, qty)?;
    let (down, _) = model_and_intrinsic(side, s_down, k, w, qty)?;
    let delta_fp = match side {
        Side::Long => mid.call_delta as i128,
        Side::Short => mid.put_delta,
    };
    let net_delta_fp = (qty as i128).checked_mul(delta_fp).ok_or_else(overflow)? / QTY_PER_UNIT;
    Ok(Valuation {
        model,
        intrinsic,
        delta_fp,
        cache: CacheDelta {
            net_delta_fp,
            liability_usdc: model,
            stress_up_usdc: up,
            stress_down_usdc: down,
        },
    })
}

/// The slot holding strike `idx`, if any.
pub(crate) fn slot_of(series: &Series, idx: i16) -> Option<usize> {
    series.slots.iter().position(|s| s.used && s.idx == idx)
}

/// Buy checks 5-12 (see the module doc) and the resulting quote.
#[allow(clippy::too_many_arguments)]
pub fn quote_buy(
    config: &Config,
    vault: &Vault,
    market: &Market,
    series: &Series,
    mark_fp: u128,
    now: i64,
    slot: u64,
    idx: i16,
    side: Side,
    qty: u64,
    max_cost_usdc: u64,
) -> Result<BuyQuote> {
    require!(
        params_fresh(config, market, now),
        UnwickedError::ParamsStale
    );
    require!(
        idx.unsigned_abs() <= STRIKE_IDX_MAX as u16,
        UnwickedError::StrikeOffGrid
    );
    let strike = strike_at(series.ref_price, idx, series.spacing_bps)?;
    require!(strike > 0, UnwickedError::StrikeOffGrid);
    check_leverage(
        side,
        mark_fp,
        strike,
        max_leverage(series.kind, market.max_lev),
    )?;
    let notional = notional_usdc(qty, mark_fp, Rounding::Floor)?;
    let existing = slot_of(series, idx);
    let min_notional = if existing.is_some() {
        MIN_NOTIONAL_USDC
    } else {
        MIN_NEW_SLOT_NOTIONAL_USDC
    };
    require!(notional >= min_notional, UnwickedError::BelowMinNotional);
    let slot_index = existing
        .or_else(|| series.slots.iter().position(|s| !s.used))
        .ok_or(UnwickedError::StrikeSlotsFull)?;
    let open_notional = notional_usdc(qty, series.ref_price, Rounding::Ceil)?;
    let open_after = market
        .open_notional_usdc
        .checked_add(open_notional)
        .ok_or_else(overflow)?;
    require!(
        open_after <= market.max_open_notional_usdc,
        UnwickedError::NotionalCapExceeded
    );
    require!(
        vault.nav_slot > 0 && slot.saturating_sub(vault.nav_slot) <= config.nav_fresh_slots,
        UnwickedError::NavStale
    );
    let v = value_position(series, market, mark_fp, now, strike, side, qty)?;
    let stress_usdc = v.cache.stress_usdc();
    require!(
        stress_within_cap(
            vault.stress_loss_usdc.saturating_add(stress_usdc),
            vault.nav_usdc,
            config.stress_cap_bps
        ),
        UnwickedError::StressCapExceeded
    );
    let fee_notional = notional_usdc(qty, mark_fp, Rounding::Ceil)?;
    let funding_usdc = funding_addon_usdc(
        fee_notional,
        v.delta_fp.unsigned_abs(),
        market.funding_ppm_per_hour,
        series.expiry_ts.saturating_sub(now),
    );
    let cost_usdc = ask_usdc(
        v.model,
        v.intrinsic,
        fee_notional,
        market.spread_bps,
        market.min_fee_bps,
        funding_usdc,
    );
    require!(cost_usdc <= max_cost_usdc, UnwickedError::SlippageExceeded);
    Ok(BuyQuote {
        slot: slot_index,
        strike,
        notional_usdc: notional,
        fee_notional_usdc: fee_notional,
        open_notional_usdc: open_notional,
        model_usdc: v.model,
        intrinsic_usdc: v.intrinsic,
        funding_usdc,
        cost_usdc,
        cache: v.cache,
        stress_usdc,
    })
}

/// Close checks after the mark read, and the resulting quote. `available_usdc`
/// is vault USDC not owed to redeemers. Closing more than the slot holds (or
/// a strike with no slot) is `MathOverflow`: the holder can't own more than
/// the outstanding supply.
#[allow(clippy::too_many_arguments)]
pub fn quote_close(
    config: &Config,
    market: &Market,
    series: &Series,
    mark_fp: u128,
    now: i64,
    idx: i16,
    side: Side,
    qty: u64,
    min_proceeds_usdc: u64,
    available_usdc: u64,
) -> Result<CloseQuote> {
    require!(qty > 0, UnwickedError::BelowMinNotional);
    let slot = slot_of(series, idx).ok_or_else(overflow)?;
    let held = match side {
        Side::Long => series.slots[slot].long_qty,
        Side::Short => series.slots[slot].short_qty,
    };
    require!(held >= qty, UnwickedError::MathOverflow);
    let strike = strike_at(series.ref_price, idx, series.spacing_bps)?;
    let v = value_position(series, market, mark_fp, now, strike, side, qty)?;
    let notional = notional_usdc(qty, mark_fp, Rounding::Floor)?;
    let fee_notional = notional_usdc(qty, mark_fp, Rounding::Ceil)?;
    let spread_bps = if params_fresh(config, market, now) {
        market.spread_bps
    } else {
        (market.spread_bps as u64 * 2).min(BPS) as u16
    };
    let proceeds_usdc = bid_usdc(
        v.model,
        v.intrinsic,
        fee_notional,
        spread_bps,
        market.min_fee_bps,
    );
    require!(
        proceeds_usdc >= min_proceeds_usdc,
        UnwickedError::SlippageExceeded
    );
    require!(
        available_usdc >= proceeds_usdc,
        UnwickedError::InsufficientLiquidity
    );
    Ok(CloseQuote {
        slot,
        strike,
        notional_usdc: notional,
        fee_notional_usdc: fee_notional,
        open_notional_usdc: notional_usdc(qty, series.ref_price, Rounding::Floor)?,
        model_usdc: v.model,
        intrinsic_usdc: v.intrinsic,
        spread_bps,
        proceeds_usdc,
        cache: v.cache,
    })
}

/// State changes of a quoted buy at cluster slot `slot`: slot qty, open
/// notional, the series caches, the vault's stress loss and its stored NAV.
/// Into a series with open positions the trade's values are added and
/// `cache_slot` is left alone; into an empty one they become the whole
/// cache, stamped with `slot` (see the module doc).
#[allow(clippy::too_many_arguments)]
pub fn apply_buy(
    q: &BuyQuote,
    series: &mut Series,
    market: &mut Market,
    vault: &mut Vault,
    idx: i16,
    side: Side,
    qty: u64,
    slot: u64,
) -> Result<()> {
    let was_empty = series.is_empty();
    let sl = &mut series.slots[q.slot];
    if !sl.used {
        *sl = StrikeSlot {
            idx,
            used: true,
            long_qty: 0,
            short_qty: 0,
        };
    }
    require!(sl.idx == idx, UnwickedError::MathOverflow);
    let held = match side {
        Side::Long => &mut sl.long_qty,
        Side::Short => &mut sl.short_qty,
    };
    *held = held.checked_add(qty).ok_or_else(overflow)?;
    market.open_notional_usdc = market
        .open_notional_usdc
        .checked_add(q.open_notional_usdc)
        .ok_or_else(overflow)?;
    let c = &q.cache;
    if was_empty {
        // the book is this one position: its values at this mark are what
        // update_series would compute now, whatever the old cache held
        series.net_delta_fp = c.net_delta_fp;
        series.liability_usdc = c.liability_usdc;
        series.stress_up_usdc = c.stress_up_usdc;
        series.stress_down_usdc = c.stress_down_usdc;
        series.cache_slot = slot;
    } else {
        series.net_delta_fp = series
            .net_delta_fp
            .checked_add(c.net_delta_fp)
            .ok_or_else(overflow)?;
        series.liability_usdc = series
            .liability_usdc
            .checked_add(c.liability_usdc)
            .ok_or_else(overflow)?;
        series.stress_up_usdc = series
            .stress_up_usdc
            .checked_add(c.stress_up_usdc)
            .ok_or_else(overflow)?;
        series.stress_down_usdc = series
            .stress_down_usdc
            .checked_add(c.stress_down_usdc)
            .ok_or_else(overflow)?;
    }
    vault.stress_loss_usdc = vault.stress_loss_usdc.saturating_add(q.stress_usdc);
    // NAV = idle + equity - liabilities: the cost came in, the model is owed
    vault.nav_usdc = vault
        .nav_usdc
        .saturating_add(q.cost_usdc.saturating_sub(q.model_usdc));
    Ok(())
}

/// State changes of a quoted close: slot qty (the slot is freed when both
/// sides are empty), open notional, the series caches (floored at 0) and
/// the vault's stored NAV.
pub fn apply_close(
    q: &CloseQuote,
    series: &mut Series,
    market: &mut Market,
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
    market.open_notional_usdc = market
        .open_notional_usdc
        .saturating_sub(q.open_notional_usdc);
    let c = &q.cache;
    series.net_delta_fp = series.net_delta_fp.saturating_sub(c.net_delta_fp);
    // the liability the cache actually releases (it may hold less than this
    // position's model after an update_series at another mark)
    let released = series.liability_usdc.min(c.liability_usdc);
    series.liability_usdc -= released;
    // NAV = idle + equity - liabilities: proceeds went out, `released` is
    // no longer owed (floored at 0 like refresh_nav)
    vault.nav_usdc = (vault.nav_usdc as i128 + released as i128 - q.proceeds_usdc as i128)
        .clamp(0, u64::MAX as i128) as u64;
    series.stress_up_usdc = series.stress_up_usdc.saturating_sub(c.stress_up_usdc);
    series.stress_down_usdc = series.stress_down_usdc.saturating_sub(c.stress_down_usdc);
    Ok(())
}

pub fn handle_buy(
    ctx: Context<Buy>,
    strike_idx: i16,
    side: Side,
    qty: u64,
    max_cost_usdc: u64,
) -> Result<()> {
    let a = ctx.accounts;
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    check_sale_open(&a.config, &a.series, now)?;
    let keys = PhoenixKeys::load(&a.global_config)?;
    let mark = read_mark(
        &keys,
        &a.perp_asset_map,
        &a.market.phoenix_market,
        a.market.asset_index,
        clock.slot,
        a.config.mark_fresh_slots,
    )?;
    let q = quote_buy(
        &a.config,
        &a.vault,
        &a.market,
        &a.series,
        mark.price_fp,
        now,
        clock.slot,
        strike_idx,
        side,
        qty,
        max_cost_usdc,
    )?;

    token::transfer(
        CpiContext::new(
            a.token_program.key(),
            token::Transfer {
                from: a.buyer_usdc.to_account_info(),
                to: a.vault_usdc.to_account_info(),
                authority: a.buyer.to_account_info(),
            },
        ),
        q.cost_usdc,
    )?;
    associated_token::create_idempotent(CpiContext::new(
        a.associated_token_program.key(),
        associated_token::Create {
            payer: a.buyer.to_account_info(),
            associated_token: a.buyer_position.to_account_info(),
            authority: a.buyer.to_account_info(),
            mint: a.position_mint.to_account_info(),
            system_program: a.system_program.to_account_info(),
            token_program: a.token_2022_program.to_account_info(),
        },
    ))?;
    let market_key = a.series.market;
    let expiry = a.series.expiry_ts.to_le_bytes();
    let bump = [a.series.bump];
    let seeds: &[&[u8]] = &[SERIES_SEED, market_key.as_ref(), &expiry, &bump];
    token_2022::mint_to(
        CpiContext::new_with_signer(
            a.token_2022_program.key(),
            token_2022::MintTo {
                mint: a.position_mint.to_account_info(),
                to: a.buyer_position.to_account_info(),
                authority: a.series.to_account_info(),
            },
            &[seeds],
        ),
        qty,
    )?;

    apply_buy(
        &q,
        &mut a.series,
        &mut a.market,
        &mut a.vault,
        strike_idx,
        side,
        qty,
        clock.slot,
    )?;
    emit!(Bought {
        series: a.series.key(),
        idx: strike_idx,
        side: side as u8,
        qty,
        cost: q.cost_usdc,
        model: q.model_usdc,
        mark: mark.price_fp,
    });
    Ok(())
}

pub fn handle_close(
    ctx: Context<Close>,
    strike_idx: i16,
    side: Side,
    qty: u64,
    min_proceeds_usdc: u64,
) -> Result<()> {
    let a = ctx.accounts;
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    check_close_open(&a.series, now)?;
    let keys = PhoenixKeys::load(&a.global_config)?;
    let mark = read_mark(
        &keys,
        &a.perp_asset_map,
        &a.market.phoenix_market,
        a.market.asset_index,
        clock.slot,
        a.config.mark_fresh_slots,
    )?;
    let available = a.vault_usdc.amount.saturating_sub(a.vault.pending_payouts);
    let q = quote_close(
        &a.config,
        &a.market,
        &a.series,
        mark.price_fp,
        now,
        strike_idx,
        side,
        qty,
        min_proceeds_usdc,
        available,
    )?;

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
    if q.proceeds_usdc > 0 {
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
            q.proceeds_usdc,
        )?;
    }

    apply_close(&q, &mut a.series, &mut a.market, &mut a.vault, side, qty)?;
    emit!(Closed {
        series: a.series.key(),
        idx: strike_idx,
        side: side as u8,
        qty,
        proceeds: q.proceeds_usdc,
        model: q.model_usdc,
        mark: mark.price_fp,
    });
    Ok(())
}

#[derive(Accounts)]
#[instruction(strike_idx: i16, side: Side)]
pub struct Buy<'info> {
    /// Pays the cost, and the position account's rent if it is new.
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, address = vault.usdc)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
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
    #[account(
        mut,
        seeds = [POS_SEED, series.key().as_ref(), &strike_idx.to_le_bytes(), &[side as u8]],
        bump,
        mint::authority = series,
        mint::token_program = token_2022_program,
    )]
    pub position_mint: Box<InterfaceAccount<'info, Mint>>,
    /// CHECK: the buyer's Token-2022 associated account of `position_mint`
    /// (address pinned); the handler creates it if it doesn't exist yet
    #[account(
        mut,
        address = get_associated_token_address_with_program_id(
            &buyer.key(),
            &position_mint.key(),
            &token_2022_program.key()
        )
    )]
    pub buyer_position: UncheckedAccount<'info>,
    #[account(
        mut,
        token::mint = config.usdc_mint,
        token::authority = buyer,
        token::token_program = token_program,
    )]
    pub buyer_usdc: Box<Account<'info, TokenAccount>>,
    /// CHECK: pinned to the Phoenix global config (read helpers)
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: pinned address (read helpers)
    pub global_config: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub token_2022_program: Program<'info, Token2022>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(strike_idx: i16, side: Side)]
pub struct Close<'info> {
    /// Owner of the tokens being sold back.
    pub holder: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, address = vault.usdc)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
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
    /// Receives the proceeds (any USDC account).
    #[account(
        mut,
        token::mint = config.usdc_mint,
        token::token_program = token_program,
    )]
    pub holder_usdc: Box<Account<'info, TokenAccount>>,
    /// CHECK: pinned to the Phoenix global config (read helpers)
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: pinned address (read helpers)
    pub global_config: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub token_2022_program: Program<'info, Token2022>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ix::cache::{compute_series_cache, shocked_marks, CacheParams};
    use crate::math::bs::{strike_eval, VolParams};
    use crate::math::fixed::FP;
    use crate::math::quote::{
        ask_usdc, bid_usdc, funding_addon_usdc, model_and_intrinsic, notional_usdc, strike_at,
        Rounding,
    };
    use crate::state::StrikeSlot;

    const NOW: i64 = 1_796_400_000;
    const SLOT: u64 = 10_000;
    const DAY: i64 = 86_400;
    const UNIT: u64 = 100_000_000;
    const USDC: u64 = 1_000_000;

    fn code(r: Result<impl core::fmt::Debug>) -> u32 {
        match r {
            Err(anchor_lang::error::Error::AnchorError(e)) => e.error_code_number,
            other => panic!("expected an error, got {other:?}"),
        }
    }
    fn ours(e: UnwickedError) -> u32 {
        6000 + e as u32
    }

    fn config() -> Config {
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
            total_live_series: 1,
            bump: 0,
            hedge_books: [Pubkey::default(); MAX_MARKETS],
            hedge_subs: [0; MAX_MARKETS],
        }
    }

    fn vault() -> Vault {
        Vault {
            usdc: Pubkey::default(),
            share_mint: Pubkey::default(),
            nav_usdc: 10_000 * USDC,
            nav_slot: SLOT - 1,
            nav_min_cache_slot: SLOT - 1,
            pending_payouts: 0,
            stress_loss_usdc: 0,
            hedger_bump: 0,
            bump: 0,
            pending_phoenix_withdraw_usdc: 0,
        }
    }

    fn market() -> Market {
        Market {
            symbol: [0; 16],
            phoenix_market: Pubkey::default(),
            asset_index: 0,
            tick_size: 1,
            base_lots_decimals: 3,
            isolated_sub: 0,
            hedge_band_usdc: 0,
            max_hedge_step_lots: 0,
            slippage_bps: 50,
            hedge_base_lots: 0,
            hedge_slot: 0,
            max_lev: 20,
            spacing_bps: 50,
            gap_bps: 1_500,
            max_open_notional_usdc: 100_000 * USDC,
            open_notional_usdc: 0,
            vol: VolParams {
                sigma_atm_ppm: 600_000,
                skew_put_ppm: 100_000,
                skew_call_ppm: 50_000,
            },
            sigma_min_ppm: 100_000,
            sigma_max_ppm: 3_000_000,
            spread_bps: DEFAULT_SPREAD_BPS,
            min_fee_bps: MIN_FEE_BPS,
            funding_ppm_per_hour: 100,
            params_ts: NOW - 60,
            live_series: [Pubkey::default(); MAX_LIVE_SERIES],
            bump: 0,
            last_order_slot: 0,
        }
    }

    fn series(kind: u8) -> Series {
        Series {
            market: Pubkey::default(),
            expiry_ts: NOW + DAY,
            kind,
            label: [0; 24],
            event_ts: 0,
            event_var_ppm: 0,
            ref_price: 150 * FP,
            sale_cutoff_secs: SALE_CUTOFF_DAILY_SECS,
            status: STATUS_OPEN,
            slots: [StrikeSlot::default(); MAX_STRIKE_SLOTS],
            net_delta_fp: 0,
            liability_usdc: 0,
            stress_up_usdc: 0,
            stress_down_usdc: 0,
            cache_slot: SLOT - 1,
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

    const S: u128 = 150 * FP;

    #[allow(clippy::too_many_arguments)]
    fn buy(
        c: &Config,
        v: &Vault,
        m: &Market,
        s: &Series,
        idx: i16,
        side: Side,
        qty: u64,
        max_cost: u64,
    ) -> Result<BuyQuote> {
        check_sale_open(c, s, NOW)?;
        quote_buy(c, v, m, s, S, NOW, SLOT, idx, side, qty, max_cost)
    }

    #[test]
    fn effective_leverage_by_horizon() {
        assert_eq!(max_leverage(KIND_DAILY, 20), 20);
        assert_eq!(max_leverage(KIND_DAILY, 50), 50);
        assert_eq!(max_leverage(KIND_WEEKLY, 20), 10);
        assert_eq!(max_leverage(KIND_EVENT, 20), 10);
        assert_eq!(max_leverage(KIND_WEEKLY, 5), 5);
        let (c, v, m) = (config(), vault(), market());
        // K = 0.95 S is exactly 20x: daily yes, weekly/event no
        let daily = series(KIND_DAILY);
        assert!(buy(&c, &v, &m, &daily, -10, Side::Long, UNIT, u64::MAX).is_ok());
        assert!(buy(&c, &v, &m, &daily, 10, Side::Short, UNIT, u64::MAX).is_ok());
        for kind in [KIND_WEEKLY, KIND_EVENT] {
            let mut s = series(kind);
            s.expiry_ts = NOW + 5 * DAY;
            s.event_ts = NOW + DAY;
            s.sale_cutoff_secs = SALE_CUTOFF_LONG_SECS;
            for (idx, side) in [(-10, Side::Long), (10, Side::Short), (-19, Side::Long)] {
                assert_eq!(
                    code(buy(&c, &v, &m, &s, idx, side, UNIT, u64::MAX)),
                    ours(UnwickedError::LeverageOutOfBounds),
                    "kind {kind} idx {idx}"
                );
            }
            assert!(buy(&c, &v, &m, &s, -20, Side::Long, UNIT, u64::MAX).is_ok());
            assert!(buy(&c, &v, &m, &s, 20, Side::Short, UNIT, u64::MAX).is_ok());
        }
    }

    /// Every buy refusal stacked at once, removed one at a time in the
    /// documented order (the mark read sits between 3 and 5 in the handler).
    #[test]
    fn buy_refusals_follow_check_order() {
        struct Order {
            c: Config,
            v: Vault,
            m: Market,
            s: Series,
            idx: i16,
            qty: u64,
            max_cost: u64,
        }
        let mut o = Order {
            c: config(),
            v: vault(),
            m: market(),
            s: series(KIND_DAILY),
            idx: 201,
            qty: 1,
            max_cost: 0,
        };
        o.c.paused = true;
        o.s.status = STATUS_SETTLING;
        o.s.sale_cutoff_secs = o.s.expiry_ts - NOW;
        o.m.params_ts = NOW - PARAMS_STALE_SECS - 1;
        o.m.max_lev = 10;
        for (i, sl) in o.s.slots.iter_mut().enumerate() {
            *sl = StrikeSlot {
                idx: 30 + i as i16,
                used: true,
                long_qty: 0,
                short_qty: 1,
            };
        }
        o.m.max_open_notional_usdc = 149 * USDC;
        o.v.nav_slot = SLOT - NAV_FRESH_SLOTS - 1;
        o.v.stress_loss_usdc = 3_000 * USDC;
        type Fix = fn(&mut Order);
        let steps: [(UnwickedError, Fix); 12] = [
            (UnwickedError::Paused, |o| o.c.paused = false),
            (UnwickedError::SeriesNotOpen, |o| o.s.status = STATUS_OPEN),
            (UnwickedError::InsideSaleCutoff, |o| {
                o.s.sale_cutoff_secs = o.s.expiry_ts - NOW - 1
            }),
            (UnwickedError::ParamsStale, |o| {
                o.m.params_ts = NOW - PARAMS_STALE_SECS
            }),
            (UnwickedError::StrikeOffGrid, |o| o.idx = -10),
            (UnwickedError::LeverageOutOfBounds, |o| o.m.max_lev = 20),
            (UnwickedError::BelowMinNotional, |o| o.qty = UNIT),
            (UnwickedError::StrikeSlotsFull, |o| {
                o.s.slots[7] = StrikeSlot::default()
            }),
            (UnwickedError::NotionalCapExceeded, |o| {
                o.m.max_open_notional_usdc = 150 * USDC
            }),
            (UnwickedError::NavStale, |o| {
                o.v.nav_slot = SLOT - NAV_FRESH_SLOTS
            }),
            (UnwickedError::StressCapExceeded, |o| {
                o.v.stress_loss_usdc = 0
            }),
            (UnwickedError::SlippageExceeded, |o| o.max_cost = u64::MAX),
        ];
        let try_buy = |o: &Order| buy(&o.c, &o.v, &o.m, &o.s, o.idx, Side::Long, o.qty, o.max_cost);
        for (want, fix) in steps {
            assert_eq!(code(try_buy(&o)), ours(want), "expected {want:?}");
            fix(&mut o);
        }
        // the freed slot is reused
        assert_eq!(try_buy(&o).unwrap().slot, 7);
    }

    #[test]
    fn strike_off_grid() {
        let (c, v, m, s) = (config(), vault(), market(), series(KIND_DAILY));
        // beyond the index range, or a non-positive strike factor
        for idx in [201i16, -201, i16::MAX, i16::MIN, -200] {
            assert_eq!(
                code(buy(&c, &v, &m, &s, idx, Side::Long, UNIT, u64::MAX)),
                ours(UnwickedError::StrikeOffGrid),
                "idx {idx}"
            );
        }
    }

    #[test]
    fn sale_window() {
        let c = config();
        let mut s = series(KIND_DAILY);
        let edge = s.expiry_ts - s.sale_cutoff_secs;
        assert!(check_sale_open(&c, &s, edge - 1).is_ok());
        assert_eq!(
            code(check_sale_open(&c, &s, edge)),
            ours(UnwickedError::InsideSaleCutoff)
        );
        s.status = STATUS_SETTLED;
        assert_eq!(
            code(check_sale_open(&c, &s, NOW)),
            ours(UnwickedError::SeriesNotOpen)
        );
        // close: open status and before expiry only
        let mut s = series(KIND_DAILY);
        assert!(check_close_open(&s, s.expiry_ts - 1).is_ok());
        assert_eq!(
            code(check_close_open(&s, s.expiry_ts)),
            ours(UnwickedError::SeriesNotOpen)
        );
        s.status = STATUS_SETTLING;
        assert_eq!(
            code(check_close_open(&s, NOW)),
            ours(UnwickedError::SeriesNotOpen)
        );
    }

    /// The quote is the documented formula, and the trade's cache increment
    /// is exactly what `update_series` computes for the same position.
    #[test]
    fn buy_quote_is_the_formula_and_the_cache_convention() {
        let (c, v, m) = (config(), vault(), market());
        for kind in [KIND_DAILY, KIND_EVENT] {
            let mut s = series(kind);
            if kind == KIND_EVENT {
                s.expiry_ts = NOW + 3 * DAY;
                s.event_ts = NOW + DAY;
                s.event_var_ppm = 4_000;
                s.sale_cutoff_secs = SALE_CUTOFF_LONG_SECS;
            }
            for (idx, side) in [(-20i16, Side::Long), (-40, Side::Long), (24, Side::Short)] {
                let qty = 3 * UNIT + 17;
                let q = buy(&c, &v, &m, &s, idx, side, qty, u64::MAX).unwrap();
                let k = strike_at(s.ref_price, idx, s.spacing_bps).unwrap();
                let secs = s.expiry_ts - NOW;
                let (w, mid) =
                    strike_eval(&m.vol, S, k, secs, s.event_var_ppm, s.event_ahead(NOW)).unwrap();
                let (model, intr) = model_and_intrinsic(side, S, k, w, qty).unwrap();
                let notional = notional_usdc(qty, S, Rounding::Floor).unwrap();
                let fee_notional = notional_usdc(qty, S, Rounding::Ceil).unwrap();
                assert_eq!(fee_notional, notional + 1, "a fractional notional");
                let delta = match side {
                    Side::Long => mid.call_delta,
                    Side::Short => mid.put_delta.unsigned_abs(),
                };
                let funding = funding_addon_usdc(fee_notional, delta, m.funding_ppm_per_hour, secs);
                assert!(funding > 0);
                let ask = ask_usdc(
                    model,
                    intr,
                    fee_notional,
                    m.spread_bps,
                    m.min_fee_bps,
                    funding,
                );
                assert_eq!(q.fee_notional_usdc, fee_notional);
                assert_eq!(
                    (q.strike, q.model_usdc, q.intrinsic_usdc, q.notional_usdc),
                    (k, model, intr, notional)
                );
                assert_eq!((q.funding_usdc, q.cost_usdc), (funding, ask));
                assert_eq!(
                    q.open_notional_usdc,
                    notional_usdc(qty, s.ref_price, Rounding::Ceil).unwrap()
                );
                // the single position, as update_series values it
                let mut slot = StrikeSlot {
                    idx,
                    used: true,
                    long_qty: 0,
                    short_qty: 0,
                };
                match side {
                    Side::Long => slot.long_qty = qty,
                    Side::Short => slot.short_qty = qty,
                }
                let full =
                    compute_series_cache(&[slot], &CacheParams::new(&s, &m, S, NOW)).unwrap();
                assert_eq!(
                    q.cache,
                    CacheDelta {
                        net_delta_fp: full.net_delta_fp,
                        liability_usdc: full.liability_usdc,
                        stress_up_usdc: full.stress_up_usdc,
                        stress_down_usdc: full.stress_down_usdc,
                    }
                );
                let (su, sd) = shocked_marks(S, m.gap_bps).unwrap();
                assert!(su > S && sd < S);
                let worst = (full.stress_up_usdc.max(full.stress_down_usdc))
                    .saturating_sub(full.liability_usdc);
                assert_eq!(q.stress_usdc, worst);
                assert!(q.stress_usdc > 0);
            }
        }
    }

    #[test]
    fn buy_and_close_update_state_and_round_trip_exactly() {
        let (c, mut v, mut m, mut s) = (config(), vault(), market(), series(KIND_DAILY));
        m.funding_ppm_per_hour = 0;
        let (idx, qty) = (-20i16, 2 * UNIT + 5);
        let q = buy(&c, &v, &m, &s, idx, Side::Long, qty, u64::MAX).unwrap();
        assert_eq!(q.funding_usdc, 0);
        let nav0 = v.nav_usdc;
        apply_buy(&q, &mut s, &mut m, &mut v, idx, Side::Long, qty, SLOT).unwrap();
        // NAV = idle + equity - liabilities: + cost in, + model owed
        assert_eq!(v.nav_usdc, nav0 + q.cost_usdc - q.model_usdc);
        assert_eq!(
            s.slots[0],
            StrikeSlot {
                idx,
                used: true,
                long_qty: qty,
                short_qty: 0
            }
        );
        assert_eq!(m.open_notional_usdc, q.open_notional_usdc);
        assert_eq!(v.stress_loss_usdc, q.stress_usdc);
        assert_eq!(
            (
                s.net_delta_fp,
                s.liability_usdc,
                s.stress_up_usdc,
                s.stress_down_usdc
            ),
            (
                q.cache.net_delta_fp,
                q.cache.liability_usdc,
                q.cache.stress_up_usdc,
                q.cache.stress_down_usdc
            )
        );
        // the series was empty: the cache is this trade's, stamped now
        assert_eq!(s.cache_slot, SLOT, "a first buy stamps the cache");

        // into a series with a position: added, cache_slot left alone
        let mut s2 = s.clone();
        s2.cache_slot = SLOT - 40;
        let (mut m2, mut v2) = (m.clone(), v.clone());
        let q2 = buy(&c, &v2, &m2, &s2, 20, Side::Short, UNIT, u64::MAX).unwrap();
        apply_buy(&q2, &mut s2, &mut m2, &mut v2, 20, Side::Short, UNIT, SLOT).unwrap();
        assert_eq!(
            s2.cache_slot,
            SLOT - 40,
            "a later buy never refreshes cache_slot"
        );
        assert_eq!(
            (
                s2.net_delta_fp,
                s2.liability_usdc,
                s2.stress_up_usdc,
                s2.stress_down_usdc
            ),
            (
                s.net_delta_fp + q2.cache.net_delta_fp,
                s.liability_usdc + q2.cache.liability_usdc,
                s.stress_up_usdc + q2.cache.stress_up_usdc,
                s.stress_down_usdc + q2.cache.stress_down_usdc
            )
        );

        let cq = quote_close(&c, &m, &s, S, NOW, idx, Side::Long, qty, 0, u64::MAX).unwrap();
        let bid = bid_usdc(
            q.model_usdc,
            q.intrinsic_usdc,
            q.fee_notional_usdc,
            m.spread_bps,
            m.min_fee_bps,
        );
        assert_eq!(cq.proceeds_usdc, bid);
        assert_eq!(cq.model_usdc, q.model_usdc);
        assert_eq!(cq.cache, q.cache);
        assert_eq!(
            q.cost_usdc - cq.proceeds_usdc,
            ask_usdc(
                q.model_usdc,
                q.intrinsic_usdc,
                q.fee_notional_usdc,
                m.spread_bps,
                m.min_fee_bps,
                0
            ) - bid
        );
        apply_close(&cq, &mut s, &mut m, &mut v, Side::Long, qty).unwrap();
        // the vault keeps the round trip's spread and fees
        assert_eq!(v.nav_usdc, nav0 + q.cost_usdc - cq.proceeds_usdc);
        // the slot is free again and the caches are back at zero
        assert_eq!(s.slots[0], StrikeSlot::default());
        assert_eq!(
            (
                s.net_delta_fp,
                s.liability_usdc,
                s.stress_up_usdc,
                s.stress_down_usdc
            ),
            (0, 0, 0, 0)
        );
        // open notional: added with ceil, removed with floor (never below 0)
        assert!(m.open_notional_usdc <= 1);
    }

    #[test]
    fn partial_close_keeps_the_slot_and_both_sides_share_it() {
        let (c, mut v, mut m, mut s) = (config(), vault(), market(), series(KIND_DAILY));
        // the same index carries a long (K < S needs idx < 0) and, after a
        // mark move, a short; here both sides at idx -20 via a high mark
        let q = buy(&c, &v, &m, &s, -20, Side::Long, UNIT, u64::MAX).unwrap();
        apply_buy(&q, &mut s, &mut m, &mut v, -20, Side::Long, UNIT, SLOT).unwrap();
        s.slots[0].short_qty = 7; // as if a short had been sold at idx -20
        let cq = quote_close(&c, &m, &s, S, NOW, -20, Side::Long, UNIT, 0, u64::MAX).unwrap();
        apply_close(&cq, &mut s, &mut m, &mut v, Side::Long, UNIT).unwrap();
        assert_eq!(
            s.slots[0],
            StrikeSlot {
                idx: -20,
                used: true,
                long_qty: 0,
                short_qty: 7
            }
        );
        // closing more than is outstanding is refused
        assert!(quote_close(&c, &m, &s, S, NOW, -20, Side::Short, 8, 0, u64::MAX).is_err());
        assert!(quote_close(&c, &m, &s, S, NOW, -21, Side::Short, 1, 0, u64::MAX).is_err());
        assert!(quote_close(&c, &m, &s, S, NOW, -20, Side::Short, 7, 0, u64::MAX).is_ok());
    }

    #[test]
    fn close_releases_at_most_the_cached_liability() {
        let (c, mut v, mut m, mut s) = (config(), vault(), market(), series(KIND_DAILY));
        let q = buy(&c, &v, &m, &s, -20, Side::Long, UNIT, u64::MAX).unwrap();
        apply_buy(&q, &mut s, &mut m, &mut v, -20, Side::Long, UNIT, SLOT).unwrap();
        // update_series ran at a lower mark: the cache holds less than the model
        s.liability_usdc = q.model_usdc / 2;
        let cq = quote_close(&c, &m, &s, S, NOW, -20, Side::Long, UNIT, 0, u64::MAX).unwrap();
        let nav = v.nav_usdc;
        apply_close(&cq, &mut s, &mut m, &mut v, Side::Long, UNIT).unwrap();
        assert_eq!(s.liability_usdc, 0);
        assert_eq!(
            v.nav_usdc as i128,
            nav as i128 + (q.model_usdc / 2) as i128 - cq.proceeds_usdc as i128
        );
    }

    #[test]
    fn close_refusals_and_stale_params_spread() {
        let (c, mut v, mut m, mut s) = (config(), vault(), market(), series(KIND_DAILY));
        let q = buy(&c, &v, &m, &s, -20, Side::Long, UNIT, u64::MAX).unwrap();
        apply_buy(&q, &mut s, &mut m, &mut v, -20, Side::Long, UNIT, SLOT).unwrap();
        let close = |m: &Market, min: u64, avail: u64| {
            quote_close(&c, m, &s, S, NOW, -20, Side::Long, UNIT, min, avail)
        };
        let fresh = close(&m, 0, u64::MAX).unwrap();
        assert_eq!(fresh.spread_bps, m.spread_bps);
        assert_eq!(
            code(quote_close(
                &c,
                &m,
                &s,
                S,
                NOW,
                -20,
                Side::Long,
                0,
                0,
                u64::MAX
            )),
            ours(UnwickedError::BelowMinNotional)
        );
        assert_eq!(
            code(close(&m, fresh.proceeds_usdc + 1, u64::MAX)),
            ours(UnwickedError::SlippageExceeded)
        );
        assert!(close(&m, fresh.proceeds_usdc, fresh.proceeds_usdc).is_ok());
        assert_eq!(
            code(close(&m, fresh.proceeds_usdc, fresh.proceeds_usdc - 1)),
            ours(UnwickedError::InsufficientLiquidity)
        );
        // stale params: still quoted, at twice the spread
        let mut stale = m.clone();
        stale.params_ts = NOW - PARAMS_STALE_SECS - 1;
        let wide = close(&stale, 0, u64::MAX).unwrap();
        assert_eq!(wide.spread_bps, 2 * m.spread_bps);
        assert_eq!(
            wide.proceeds_usdc,
            bid_usdc(
                fresh.model_usdc,
                fresh.intrinsic_usdc,
                fresh.fee_notional_usdc,
                2 * m.spread_bps,
                m.min_fee_bps
            )
        );
        assert!(wide.proceeds_usdc < fresh.proceeds_usdc);
        // the doubled spread is capped at 100% of the time value
        stale.spread_bps = MAX_SPREAD_BPS;
        assert_eq!(close(&stale, 0, u64::MAX).unwrap().spread_bps, BPS as u16);
    }

    #[test]
    fn stress_accumulates_within_a_nav_window() {
        let (c, mut v, mut m, mut s) = (config(), vault(), market(), series(KIND_DAILY));
        let one = buy(&c, &v, &m, &s, -20, Side::Long, UNIT, u64::MAX).unwrap();
        // NAV so the cap holds 1.5 trades
        v.nav_usdc = one.stress_usdc * 3 / 2 * BPS / c.stress_cap_bps as u64;
        apply_buy(&one, &mut s, &mut m, &mut v, -20, Side::Long, UNIT, SLOT).unwrap();
        assert_eq!(v.stress_loss_usdc, one.stress_usdc);
        assert_eq!(
            code(buy(&c, &v, &m, &s, -20, Side::Long, UNIT, u64::MAX)),
            ours(UnwickedError::StressCapExceeded)
        );
        // the same trade alone would fit
        v.stress_loss_usdc = 0;
        assert!(buy(&c, &v, &m, &s, -20, Side::Long, UNIT, u64::MAX).is_ok());
        // a never-refreshed NAV is stale
        v.nav_slot = 0;
        assert_eq!(
            code(buy(&c, &v, &m, &s, -20, Side::Long, UNIT, u64::MAX)),
            ours(UnwickedError::NavStale)
        );
    }

    #[test]
    fn dust_and_rounding() {
        let (c, v, m, mut s) = (config(), vault(), market(), series(KIND_DAILY));
        // the strike already has a slot: the $1 minimum applies
        s.slots[0] = StrikeSlot {
            idx: -20,
            used: true,
            long_qty: UNIT,
            short_qty: 0,
        };
        // $1 at $150: 666_667 qty (1e-8 units) is the smallest order
        let min_qty = (USDC as u128 * 100_000_000_000_000).div_ceil(S) as u64;
        assert_eq!(min_qty, 666_667);
        for qty in [0, 1, min_qty - 1] {
            assert_eq!(
                code(buy(&c, &v, &m, &s, -20, Side::Long, qty, u64::MAX)),
                ours(UnwickedError::BelowMinNotional),
                "qty {qty}"
            );
        }
        let q = buy(&c, &v, &m, &s, -20, Side::Long, min_qty, u64::MAX).unwrap();
        assert_eq!(q.notional_usdc, USDC);
        // the vault is paid more than the model, and pays back less
        assert!(q.cost_usdc > q.model_usdc);
        let bid = bid_usdc(
            q.model_usdc,
            q.intrinsic_usdc,
            q.fee_notional_usdc,
            m.spread_bps,
            m.min_fee_bps,
        );
        assert!(bid < q.model_usdc);
        // the open notional rounds up
        assert!(q.open_notional_usdc >= USDC);
    }

    /// Min fee and funding take the notional rounded up: 2,000,000.5
    /// micro-USDC at 5 bps is a 1,001 fee (1,000 on the floored notional).
    #[test]
    fn fee_notional_rounds_up() {
        let (c, v, mut m, mut s) = (config(), vault(), market(), series(KIND_DAILY));
        m.spread_bps = 0;
        m.funding_ppm_per_hour = 0;
        assert_eq!(m.min_fee_bps, 5);
        // a $1 underlying: qty 200_000_050 is worth 2_000_000.5 micro-USDC
        s.ref_price = FP;
        let (mark, qty) = (FP, 200_000_050u64);
        s.slots[0] = StrikeSlot {
            idx: -20,
            used: true,
            long_qty: qty,
            short_qty: 0,
        };
        let q = quote_buy(
            &c,
            &v,
            &m,
            &s,
            mark,
            NOW,
            SLOT,
            -20,
            Side::Long,
            qty,
            u64::MAX,
        )
        .unwrap();
        assert_eq!(
            (q.notional_usdc, q.fee_notional_usdc),
            (2_000_000, 2_000_001)
        );
        assert_eq!(q.cost_usdc - q.model_usdc, 1_001);
        let cq = quote_close(&c, &m, &s, mark, NOW, -20, Side::Long, qty, 0, u64::MAX).unwrap();
        assert_eq!(cq.fee_notional_usdc, 2_000_001);
        assert_eq!(cq.model_usdc - cq.proceeds_usdc, 1_001);
        // funding takes the rounded-up notional too
        m.funding_ppm_per_hour = 100;
        let q = quote_buy(
            &c,
            &v,
            &m,
            &s,
            mark,
            NOW,
            SLOT,
            -20,
            Side::Long,
            qty,
            u64::MAX,
        )
        .unwrap();
        let k = strike_at(s.ref_price, -20, s.spacing_bps).unwrap();
        let (_, mid) = strike_eval(&m.vol, mark, k, s.expiry_ts - NOW, 0, false).unwrap();
        assert_eq!(
            q.funding_usdc,
            funding_addon_usdc(2_000_001, mid.call_delta, 100, s.expiry_ts - NOW)
        );
    }

    #[test]
    fn opening_a_slot_needs_25_usd() {
        let (c, v, m, mut s) = (config(), vault(), market(), series(KIND_DAILY));
        // $25 at $150
        let q25 = (MIN_NEW_SLOT_NOTIONAL_USDC as u128 * 100_000_000_000_000).div_ceil(S) as u64;
        assert_eq!(
            code(buy(&c, &v, &m, &s, -20, Side::Long, q25 - 1, u64::MAX)),
            ours(UnwickedError::BelowMinNotional)
        );
        let q = buy(&c, &v, &m, &s, -20, Side::Long, q25, u64::MAX).unwrap();
        assert_eq!(q.notional_usdc, MIN_NEW_SLOT_NOTIONAL_USDC);
        // once the strike has its slot, $1 is enough
        s.slots[q.slot] = StrikeSlot {
            idx: -20,
            used: true,
            long_qty: q25,
            short_qty: 0,
        };
        let q1 = (USDC as u128 * 100_000_000_000_000).div_ceil(S) as u64;
        assert!(buy(&c, &v, &m, &s, -20, Side::Long, q1, u64::MAX).is_ok());
        // another strike still needs $25
        assert_eq!(
            code(buy(&c, &v, &m, &s, -21, Side::Long, q25 - 1, u64::MAX)),
            ours(UnwickedError::BelowMinNotional)
        );
    }

    #[test]
    fn notional_cap_is_inclusive() {
        let (c, v, mut m, s) = (config(), vault(), market(), series(KIND_DAILY));
        let q = buy(&c, &v, &m, &s, -20, Side::Long, UNIT, u64::MAX).unwrap();
        m.open_notional_usdc = 1_000 * USDC;
        m.max_open_notional_usdc = 1_000 * USDC + q.open_notional_usdc;
        assert!(buy(&c, &v, &m, &s, -20, Side::Long, UNIT, u64::MAX).is_ok());
        m.max_open_notional_usdc -= 1;
        assert_eq!(
            code(buy(&c, &v, &m, &s, -20, Side::Long, UNIT, u64::MAX)),
            ours(UnwickedError::NotionalCapExceeded)
        );
    }
}
