//! Delta hedge of one market on Phoenix (`hedge`), the hedge position's
//! bookkeeping (`sync_hedge`) and the hedger PDA's admin marker.
//!
//! `hedge` (permissionless):
//! - One order per market per slot: a market that already placed a hedge
//!   order this slot (`Market.last_order_slot`) is refused with
//!   `HedgeBandNotExceeded`. Otherwise stacked `hedge` instructions in one
//!   transaction would walk the whole gap at once, each re-reading the
//!   position, and one sandwich could make the vault pay the full slippage
//!   band (`slippage_bps`, at most `MAX_SLIPPAGE_BPS`) on all of it.
//! - target = sum of `net_delta_fp` over every live series of the market
//!   (each cache within `cache_fresh_slots`), in base lots rounded toward
//!   zero. An empty series (`Series::is_empty`) adds exactly 0 and needs no
//!   fresh cache; it must still be passed. The series caches hold the
//!   users' delta; the vault, short those options, holds `+target` of the
//!   underlying. An expired series stays
//!   live (cache at intrinsic) until `finalize_settlement` takes it out of
//!   `live_series`; from then on the target leaves it out and the next
//!   hedge unwinds its share.
//! - current = the hedger's position on the market's subaccount
//!   (`Market.isolated_sub`, 0 = cross), read through Hawkeye.
//! - |target - current| worth less than `hedge_band_usdc` at the mark (or
//!   no difference at all) -> `HedgeBandNotExceeded`.
//! - Otherwise one IOC order of min(|diff|, `max_hedge_step_lots`) toward
//!   the target, capped at mark * (1 + slippage) for a buy and floored at
//!   mark * (1 - slippage) for a sell; reduce-only when it only shrinks the
//!   position (|target| < |current|, target 0 or on the same side).
//! - The position is read again after the order (partial fills, a
//!   liquidated subaccount) and stored in `Market.hedge_base_lots` with the
//!   slot; `refresh_nav`'s stress test uses it.
//!
//! `refresh_nav` trusts `Market.hedge_base_lots` without reading Phoenix.
//! Between hedges the position can still change (a liquidation, an
//! isolated subaccount wiped out), so the keeper must call `sync_hedge` for
//! every market with a hedge on a regular schedule, not only after errors.
//!
//! Accounts after the named ones (`remaining_accounts`): Phoenix's global
//! trader index group then active trader buffer group (writable), then
//! every live series of the market in `live_series` slot order, nothing
//! else.
//!
//! `sync_hedge` (permissionless) only re-reads the position and stores it,
//! e.g. after Phoenix liquidated an isolated subaccount; its remaining
//! accounts are the two groups.

use crate::constants::*;
use crate::errors::UnwickedError;
use crate::events::{HedgeSynced, Hedged, HedgerInitialized};
use crate::math::fixed::FP;
use crate::math::quote::{mul_div, Rounding};
use crate::phoenix::cpi::{cpi_market_order, HedgerCtx};
use crate::phoenix::read::{
    hedger_address, phoenix_program_id, read_mark_entry, read_position, HawkeyeView,
};
use crate::state::{Config, Market, SeriesCacheView, Vault};
use anchor_lang::error::ErrorCode;
use anchor_lang::prelude::*;
use phoenix_rise_ix::types::Side;

fn overflow() -> Error {
    error!(UnwickedError::MathOverflow)
}

/// Admin marker for the hedger PDA: stores its bump on the vault. The
/// Phoenix-side registration (trader account + capabilities) happens outside
/// the program: the LiteSVM fixture on localnet, Phoenix's onboarding API on
/// mainnet.
pub fn handle_init_hedger(ctx: Context<InitHedger>) -> Result<()> {
    ctx.accounts.vault.hedger_bump = ctx.bumps.hedger;
    emit!(HedgerInitialized {
        hedger: ctx.accounts.hedger.key(),
        bump: ctx.bumps.hedger,
    });
    Ok(())
}

/// Underlying units (FP, signed) to Phoenix base lots of
/// `10^-base_lot_decimals` units (decimals may be negative), rounded toward
/// zero.
pub fn delta_to_base_lots(delta_fp: i128, base_lot_decimals: i8) -> Result<i64> {
    let scale = 10i128
        .checked_pow(base_lot_decimals.unsigned_abs() as u32)
        .ok_or_else(overflow)?;
    let lots = if base_lot_decimals >= 0 {
        delta_fp.checked_mul(scale).ok_or_else(overflow)? / FP as i128
    } else {
        delta_fp / (FP as i128).checked_mul(scale).ok_or_else(overflow)?
    };
    i64::try_from(lots).map_err(|_| overflow())
}

/// IOC price limit in ticks: `mark * (1 + slippage)` floored for a buy,
/// `mark * (1 - slippage)` rounded up for a sell, so the order never goes
/// past the band.
pub fn limit_ticks(mark_ticks: u64, slippage_bps: u16, buy: bool) -> Result<u64> {
    let bps = BPS as u128;
    let slip = slippage_bps as u128;
    let t = if buy {
        mul_div(mark_ticks as u128, bps + slip, BPS, Rounding::Floor)?
    } else {
        mul_div(
            mark_ticks as u128,
            bps.saturating_sub(slip),
            BPS,
            Rounding::Ceil,
        )?
    };
    u64::try_from(t).map_err(|_| overflow())
}

/// The order `hedge` sends.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HedgeOrder {
    pub buy: bool,
    pub lots: u64,
    pub reduce_only: bool,
}

/// The step from `current` toward `target` (signed base lots), or
/// `HedgeBandNotExceeded` when the gap is worth less than `band_usdc` at
/// `quote_lots_per_base_lot` micro-USDC per lot (or is zero).
pub fn plan_hedge(
    target: i64,
    current: i64,
    quote_lots_per_base_lot: u128,
    band_usdc: u64,
    max_step_lots: u64,
) -> Result<HedgeOrder> {
    let diff = target as i128 - current as i128;
    let gap = diff.unsigned_abs();
    let gap_usdc = gap
        .checked_mul(quote_lots_per_base_lot)
        .ok_or_else(overflow)?;
    require!(
        gap > 0 && gap_usdc >= band_usdc as u128,
        UnwickedError::HedgeBandNotExceeded
    );
    require!(max_step_lots > 0, UnwickedError::ParamOutOfBounds);
    let lots = gap.min(max_step_lots as u128) as u64;
    let reduce_only = current != 0
        && target.unsigned_abs() < current.unsigned_abs()
        && (target == 0 || (target > 0) == (current > 0));
    Ok(HedgeOrder {
        buy: diff > 0,
        lots,
        reduce_only,
    })
}

/// Sum of `net_delta_fp` over the market's live series, which `accounts`
/// must hold exactly, in `live_series` slot order, each cache no older than
/// `fresh_slots`. An empty series (no open quantity) adds exactly 0 and its
/// cache may be stale.
pub fn live_series_delta(
    market: &Market,
    market_key: &Pubkey,
    accounts: &[AccountInfo],
    slot: u64,
    fresh_slots: u64,
) -> Result<i128> {
    let mut live = market
        .live_series
        .iter()
        .filter(|k| **k != Pubkey::default());
    let mut delta: i128 = 0;
    for info in accounts {
        let want = live.next().ok_or(UnwickedError::InvalidSeriesSet)?;
        require_keys_eq!(info.key(), *want, UnwickedError::InvalidSeriesSet);
        let s = SeriesCacheView::load(info)?;
        require_keys_eq!(s.market, *market_key, UnwickedError::InvalidSeriesSet);
        if s.empty {
            // no open quantity: no delta, whatever the stored cache says
            continue;
        }
        require!(
            slot.saturating_sub(s.cache_slot) <= fresh_slots,
            UnwickedError::CacheStale
        );
        delta = delta.checked_add(s.net_delta_fp).ok_or_else(overflow)?;
    }
    require!(live.next().is_none(), UnwickedError::InvalidSeriesSet);
    Ok(delta)
}

pub fn handle_hedge<'info>(ctx: Context<'info, Hedge<'info>>) -> Result<()> {
    let a = &ctx.accounts;
    let slot = Clock::get()?.slot;
    let market = &a.market;
    // one order per market per slot (module docs)
    require!(
        slot > market.last_order_slot,
        UnwickedError::HedgeBandNotExceeded
    );
    let sub = market.isolated_sub;
    let bump = a.vault.hedger_bump;
    let (h, series) = HedgerCtx::new(
        &a.phoenix_program,
        &a.log_authority,
        &a.global_config,
        &a.hedger,
        bump,
        ctx.remaining_accounts,
    )?;
    let delta = live_series_delta(
        market,
        &market.key(),
        series,
        slot,
        a.config.cache_fresh_slots,
    )?;
    let (mark, entry) = read_mark_entry(
        h.keys(),
        &a.perp_asset_map,
        &market.phoenix_market,
        market.asset_index,
        slot,
        a.config.mark_fresh_slots,
    )?;
    let target = delta_to_base_lots(delta, entry.base_lot_decimals)?;

    let (view, _) = HawkeyeView::new(
        &a.hawkeye_program,
        &a.phoenix_program,
        &a.global_config,
        &a.perp_asset_map,
        &a.trader_account,
        bump,
        sub,
        ctx.remaining_accounts,
    )?;
    let before = read_position(&view, &market.phoenix_market, market.asset_index)?.base_lots;
    let order = plan_hedge(
        target,
        before,
        entry.quote_lots_per_base_lot()?,
        market.hedge_band_usdc,
        market.max_hedge_step_lots,
    )?;
    let side = if order.buy { Side::Bid } else { Side::Ask };
    cpi_market_order(
        &h,
        &a.trader_account,
        &a.perp_asset_map,
        &a.orderbook,
        &a.spline_collection,
        &market.phoenix_market,
        market.asset_index,
        side,
        order.lots,
        limit_ticks(mark.ticks, market.slippage_bps, order.buy)?,
        order.reduce_only,
        sub,
    )?;
    let after = read_position(&view, &market.phoenix_market, market.asset_index)?.base_lots;

    let key = market.key();
    let m = &mut ctx.accounts.market;
    m.hedge_base_lots = after;
    m.hedge_slot = slot;
    m.last_order_slot = slot;
    emit!(Hedged {
        market: key,
        before,
        after,
        target,
        mark: mark.price_fp,
        lots: order.lots,
        reduce_only: order.reduce_only,
        slot,
    });
    Ok(())
}

pub fn handle_sync_hedge<'info>(ctx: Context<'info, SyncHedge<'info>>) -> Result<()> {
    let a = &ctx.accounts;
    let slot = Clock::get()?.slot;
    let market = &a.market;
    let bump = a.vault.hedger_bump;
    let sub = market.isolated_sub;
    let trader = &a.trader_account;
    let base_lots = if *trader.owner != phoenix_program_id() && trader.data_is_empty() {
        // the subaccount was never opened: no position
        let (pda, _) = Pubkey::find_program_address(
            &[b"trader", hedger_address(bump)?.as_ref(), &[0, sub]],
            &phoenix_program_id(),
        );
        require_keys_eq!(trader.key(), pda, ErrorCode::ConstraintSeeds);
        0
    } else {
        let (view, _) = HawkeyeView::new(
            &a.hawkeye_program,
            &a.phoenix_program,
            &a.global_config,
            &a.perp_asset_map,
            trader,
            bump,
            sub,
            ctx.remaining_accounts,
        )?;
        read_position(&view, &market.phoenix_market, market.asset_index)?.base_lots
    };
    let key = market.key();
    let m = &mut ctx.accounts.market;
    m.hedge_base_lots = base_lots;
    m.hedge_slot = slot;
    emit!(HedgeSynced {
        market: key,
        base_lots,
        slot,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct InitHedger<'info> {
    pub admin: Signer<'info>,
    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ UnwickedError::Unauthorized,
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    /// CHECK: address only; the Phoenix trader authority, signs by seeds.
    #[account(seeds = [HEDGER_SEED], bump)]
    pub hedger: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Hedge<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [MARKET_SEED, market.symbol.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    /// CHECK: the hedger PDA, Phoenix trader authority (signs by seeds)
    #[account(seeds = [HEDGER_SEED], bump = vault.hedger_bump)]
    pub hedger: UncheckedAccount<'info>,
    /// CHECK: the hedger's trader account for `market.isolated_sub`, checked
    /// by the CPI and read helpers
    #[account(mut)]
    pub trader_account: UncheckedAccount<'info>,
    /// CHECK: pinned to the Phoenix global config (CPI helpers)
    #[account(mut)]
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: must be market.phoenix_market (CPI helpers)
    #[account(mut)]
    pub orderbook: UncheckedAccount<'info>,
    /// CHECK: checked by Phoenix against the orderbook
    #[account(mut)]
    pub spline_collection: UncheckedAccount<'info>,
    /// CHECK: pinned address (CPI helpers)
    #[account(mut)]
    pub global_config: UncheckedAccount<'info>,
    /// CHECK: pinned address (CPI helpers)
    pub log_authority: UncheckedAccount<'info>,
    /// CHECK: program id checked by the CPI helpers
    pub phoenix_program: UncheckedAccount<'info>,
    /// CHECK: program id checked by the read helpers
    pub hawkeye_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct SyncHedge<'info> {
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [MARKET_SEED, market.symbol.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    /// CHECK: the hedger's trader account for `market.isolated_sub` (read
    /// helpers), or its not-yet-created trader PDA
    pub trader_account: UncheckedAccount<'info>,
    /// CHECK: pinned to the Phoenix global config (read helpers)
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: pinned address (read helpers)
    pub global_config: UncheckedAccount<'info>,
    /// CHECK: program id checked by the read helpers
    pub phoenix_program: UncheckedAccount<'info>,
    /// CHECK: program id checked by the read helpers
    pub hawkeye_program: UncheckedAccount<'info>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn code<T: core::fmt::Debug>(r: Result<T>) -> u32 {
        match r {
            Err(anchor_lang::error::Error::AnchorError(e)) => e.error_code_number,
            other => panic!("expected an error, got {other:?}"),
        }
    }
    fn ours(e: UnwickedError) -> u32 {
        6000 + e as u32
    }

    const F: i128 = FP as i128;

    #[test]
    fn delta_converts_to_lots_toward_zero() {
        // SOL: 0.01 SOL per lot
        assert_eq!(delta_to_base_lots(17 * F + F / 2, 2).unwrap(), 1_750);
        assert_eq!(delta_to_base_lots(F / 100 - 1, 2).unwrap(), 0);
        assert_eq!(delta_to_base_lots(-(F / 100) - 1, 2).unwrap(), -1);
        assert_eq!(delta_to_base_lots(-(3 * F) / 1_000, 2).unwrap(), 0);
        // BTC: 1e-4 BTC per lot
        assert_eq!(delta_to_base_lots(F / 3, 4).unwrap(), 3_333);
        // negative decimals: 1 lot = 10 units
        assert_eq!(delta_to_base_lots(25 * F, -1).unwrap(), 2);
        assert_eq!(delta_to_base_lots(-25 * F, -1).unwrap(), -2);
        assert_eq!(delta_to_base_lots(0, 0).unwrap(), 0);
        assert_eq!(
            code(delta_to_base_lots(i128::MAX, 2)),
            ours(UnwickedError::MathOverflow)
        );
        // more lots than an i64 holds
        assert_eq!(
            code(delta_to_base_lots(i64::MAX as i128 * F, 2)),
            ours(UnwickedError::MathOverflow)
        );
    }

    #[test]
    fn limits_stay_inside_the_band() {
        assert_eq!(limit_ticks(150_000, 50, true).unwrap(), 150_750);
        assert_eq!(limit_ticks(150_000, 50, false).unwrap(), 149_250);
        // odd ticks: buy floors, sell rounds up
        assert_eq!(limit_ticks(150_001, 50, true).unwrap(), 150_751);
        assert_eq!(limit_ticks(150_001, 50, false).unwrap(), 149_251);
        assert_eq!(limit_ticks(7, 0, true).unwrap(), 7);
        assert_eq!(limit_ticks(7, 0, false).unwrap(), 7);
    }

    #[test]
    fn plan_steps_toward_target() {
        // 1.5e6 micro-USDC per lot ($150 SOL, 0.01 SOL lots), $100 band
        let (q, band) = (1_500_000u128, 100_000_000u64);
        assert_eq!(
            plan_hedge(1_750, 0, q, band, 10_000).unwrap(),
            HedgeOrder {
                buy: true,
                lots: 1_750,
                reduce_only: false
            }
        );
        // capped at the step
        assert_eq!(plan_hedge(1_750, 0, q, band, 1_000).unwrap().lots, 1_000);
        // shrinking a long: reduce-only sell
        assert_eq!(
            plan_hedge(1_500, 1_750, q, band, 10_000).unwrap(),
            HedgeOrder {
                buy: false,
                lots: 250,
                reduce_only: true
            }
        );
        // to flat: reduce-only
        assert!(plan_hedge(0, 1_750, q, band, 10_000).unwrap().reduce_only);
        assert!(plan_hedge(0, -900, q, band, 10_000).unwrap().reduce_only);
        // shrinking a short: reduce-only buy
        let o = plan_hedge(-500, -900, q, band, 10_000).unwrap();
        assert!(o.buy && o.reduce_only && o.lots == 400);
        // growing, or crossing to the other side, is not
        assert!(
            !plan_hedge(2_000, 1_750, q, band, 10_000)
                .unwrap()
                .reduce_only
        );
        assert!(
            !plan_hedge(-100, 1_750, q, band, 10_000)
                .unwrap()
                .reduce_only
        );
        assert!(!plan_hedge(-1_000, 0, q, band, 10_000).unwrap().reduce_only);
    }

    #[test]
    fn plan_respects_the_band() {
        let q = 1_500_000u128;
        // 66 lots = $99 < $100
        assert_eq!(
            code(plan_hedge(66, 0, q, 100_000_000, 1_000)),
            ours(UnwickedError::HedgeBandNotExceeded)
        );
        // 67 lots = $100.50
        assert_eq!(plan_hedge(67, 0, q, 100_000_000, 1_000).unwrap().lots, 67);
        // exactly on target, even with a zero band
        assert_eq!(
            code(plan_hedge(5, 5, q, 0, 1_000)),
            ours(UnwickedError::HedgeBandNotExceeded)
        );
        assert_eq!(plan_hedge(6, 5, q, 0, 1_000).unwrap().lots, 1);
        // a zero step can't place an order
        assert_eq!(
            code(plan_hedge(6, 5, q, 0, 0)),
            ours(UnwickedError::ParamOutOfBounds)
        );
        // extreme lots don't overflow the gap
        assert!(plan_hedge(i64::MAX, i64::MIN, q, u64::MAX, u64::MAX).is_ok());
    }
}
