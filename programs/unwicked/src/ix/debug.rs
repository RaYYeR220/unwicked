//! Localnet-only probes (feature `localnet-debug`, absent from default and
//! mainnet builds), admin-signed. They drive the Phoenix CPI helpers
//! directly so the LiteSVM tests can prove PDA-signed trading and measure
//! its compute cost.

use crate::constants::*;
use crate::errors::UnwickedError;
use crate::phoenix::cpi::{
    cpi_deposit_collateral, cpi_market_order, cpi_phoenix_withdraw, cpi_register_subaccount,
    cpi_sync_parent_to_child, cpi_transfer_collateral, cpi_withdraw_collateral, EmberAccounts,
    HedgerCtx,
};
use crate::phoenix::read::{
    read_equity, read_mark, read_position, HawkeyeView, MarkView, PhoenixKeys, PositionView,
};
use crate::state::{Config, Market, Vault};
use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::set_return_data;
use anchor_spl::token::Token;
use phoenix_rise_ix::types::Side;
use solana_program::log::sol_log_compute_units;

/// Return data of `debug_read`.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct DebugReadOut {
    pub mark: MarkView,
    pub position: PositionView,
    pub equity: u64,
}

/// Price band around the mark for the probe's IOC orders.
const DEBUG_SLIPPAGE_BPS: u64 = 100;

/// Side 0 = buy, 1 = sell; the limit is the mark +/- 1%.
fn side_and_limit(side: u8, mark_ticks: u64) -> Result<(Side, u64)> {
    match side {
        0 => Ok((Side::Bid, mark_ticks * (BPS + DEBUG_SLIPPAGE_BPS) / BPS)),
        1 => Ok((Side::Ask, mark_ticks * (BPS - DEBUG_SLIPPAGE_BPS) / BPS)),
        _ => err!(UnwickedError::ParamOutOfBounds),
    }
}

fn ember_accounts<'a, 'info>(
    a: &'a DebugCollateral<'info>,
    token_program: &'a AccountInfo<'info>,
) -> Result<EmberAccounts<'a, 'info>> {
    EmberAccounts::new(
        &a.ember_program,
        &a.ember_state,
        &a.usdc_mint,
        &a.collateral_mint,
        &a.hedger_usdc,
        &a.hedger_collateral,
        &a.ember_vault,
        token_program,
        &a.config.usdc_mint,
    )
}

pub fn handle_debug_deposit<'info>(
    ctx: Context<'info, DebugCollateral<'info>>,
    amount: u64,
) -> Result<()> {
    let a = &ctx.accounts;
    let token_program = a.token_program.to_account_info();
    let (h, _) = HedgerCtx::new(
        &a.phoenix_program,
        &a.log_authority,
        &a.global_config,
        &a.hedger,
        a.vault.hedger_bump,
        ctx.remaining_accounts,
    )?;
    let ember = ember_accounts(a, &token_program)?;
    cpi_deposit_collateral(&h, &ember, &a.trader_account, &a.global_vault, amount)
}

pub fn handle_debug_withdraw<'info>(
    ctx: Context<'info, DebugCollateral<'info>>,
    amount: u64,
) -> Result<()> {
    let a = &ctx.accounts;
    let token_program = a.token_program.to_account_info();
    let (h, _) = HedgerCtx::new(
        &a.phoenix_program,
        &a.log_authority,
        &a.global_config,
        &a.hedger,
        a.vault.hedger_bump,
        ctx.remaining_accounts,
    )?;
    let ember = ember_accounts(a, &token_program)?;
    cpi_withdraw_collateral(
        &h,
        &ember,
        &a.trader_account,
        &a.perp_asset_map,
        &a.global_vault,
        &a.withdraw_queue,
        amount,
    )
    .map(|_| ())
}

/// The Phoenix leg of a withdrawal only: collateral lands in the hedger's
/// collateral account and stays wrapped. Stands in for Phoenix paying out a
/// queued request (the fixture has no queue crank builder).
pub fn handle_debug_withdraw_raw<'info>(
    ctx: Context<'info, DebugCollateral<'info>>,
    amount: u64,
) -> Result<()> {
    let a = &ctx.accounts;
    let token_program = a.token_program.to_account_info();
    let (h, _) = HedgerCtx::new(
        &a.phoenix_program,
        &a.log_authority,
        &a.global_config,
        &a.hedger,
        a.vault.hedger_bump,
        ctx.remaining_accounts,
    )?;
    let ember = ember_accounts(a, &token_program)?;
    let arrived = cpi_phoenix_withdraw(
        &h,
        &ember,
        &a.trader_account,
        &a.perp_asset_map,
        &a.global_vault,
        &a.withdraw_queue,
        amount,
    )?;
    msg!("arrived {}", arrived);
    Ok(())
}

/// IOC order of `lots` on `market` (PerpAssetMap entry `asset`) from the
/// cross account.
pub fn handle_debug_hedge<'info>(
    ctx: Context<'info, DebugHedge<'info>>,
    asset: u32,
    side: u8,
    lots: u64,
) -> Result<()> {
    let a = &ctx.accounts;
    let (h, _) = HedgerCtx::new(
        &a.phoenix_program,
        &a.log_authority,
        &a.global_config,
        &a.hedger,
        a.vault.hedger_bump,
        ctx.remaining_accounts,
    )?;
    let mark = read_mark(
        h.keys(),
        &a.perp_asset_map,
        &a.market.phoenix_market,
        asset,
        Clock::get()?.slot,
        a.config.mark_fresh_slots,
    )?;
    let (side, limit) = side_and_limit(side, mark.ticks)?;
    sol_log_compute_units();
    let fill = cpi_market_order(
        &h,
        &a.trader_account,
        &a.perp_asset_map,
        &a.orderbook,
        &a.spline_collection,
        &a.market.phoenix_market,
        asset,
        side,
        lots,
        limit,
        false,
        0,
    )?;
    sol_log_compute_units();
    msg!(
        "fill base in {} out {} quote in {} out {}",
        fill.base_lots_in,
        fill.base_lots_out,
        fill.quote_lots_in,
        fill.quote_lots_out
    );
    Ok(())
}

/// Mark, position and equity of the hedger's subaccount `sub` in `market`
/// (PerpAssetMap entry `asset`), as return data.
pub fn handle_debug_read<'info>(
    ctx: Context<'info, DebugRead<'info>>,
    asset: u32,
    sub: u8,
) -> Result<()> {
    let a = &ctx.accounts;
    let slot = Clock::get()?.slot;
    sol_log_compute_units();
    let keys = PhoenixKeys::load(&a.global_config)?;
    let mark = read_mark(
        &keys,
        &a.perp_asset_map,
        &a.market.phoenix_market,
        asset,
        slot,
        a.config.mark_fresh_slots,
    )?;
    sol_log_compute_units();
    let (view, _) = HawkeyeView::new(
        &a.hawkeye_program,
        &a.phoenix_program,
        &a.global_config,
        &a.perp_asset_map,
        &a.trader_account,
        a.vault.hedger_bump,
        sub,
        ctx.remaining_accounts,
    )?;
    sol_log_compute_units();
    let position = read_position(&view, &a.market.phoenix_market, asset)?;
    sol_log_compute_units();
    let equity = read_equity(&view)?;
    sol_log_compute_units();
    let mut out = Vec::new();
    DebugReadOut {
        mark,
        position,
        equity,
    }
    .serialize(&mut out)?;
    set_return_data(&out);
    Ok(())
}

/// Open isolated subaccount `sub`: register, copy capabilities, move
/// `amount` of collateral from the cross account, then an IOC order of
/// `lots` on `market` (entry `asset`) from the subaccount.
pub fn handle_debug_open_isolated<'info>(
    ctx: Context<'info, DebugIsolated<'info>>,
    sub: u8,
    amount: u64,
    asset: u32,
    side: u8,
    lots: u64,
) -> Result<()> {
    let a = &ctx.accounts;
    let payer = a.admin.to_account_info();
    let system_program = a.system_program.to_account_info();
    let (h, _) = HedgerCtx::new(
        &a.phoenix_program,
        &a.log_authority,
        &a.global_config,
        &a.hedger,
        a.vault.hedger_bump,
        ctx.remaining_accounts,
    )?;
    cpi_register_subaccount(&h, &payer, &a.child_trader_account, &system_program, sub)?;
    cpi_sync_parent_to_child(&h, &a.parent_trader_account, &a.child_trader_account, sub)?;
    cpi_transfer_collateral(
        &h,
        &a.parent_trader_account,
        &a.child_trader_account,
        &a.perp_asset_map,
        0,
        sub,
        amount,
    )?;
    let mark = read_mark(
        h.keys(),
        &a.perp_asset_map,
        &a.market.phoenix_market,
        asset,
        Clock::get()?.slot,
        a.config.mark_fresh_slots,
    )?;
    let (side, limit) = side_and_limit(side, mark.ticks)?;
    cpi_market_order(
        &h,
        &a.child_trader_account,
        &a.perp_asset_map,
        &a.orderbook,
        &a.spline_collection,
        &a.market.phoenix_market,
        asset,
        side,
        lots,
        limit,
        false,
        sub,
    )?;
    Ok(())
}

#[derive(Accounts)]
pub struct DebugCollateral<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ UnwickedError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    /// CHECK: the hedger PDA
    #[account(seeds = [HEDGER_SEED], bump = vault.hedger_bump)]
    pub hedger: UncheckedAccount<'info>,
    /// CHECK: checked against the hedger by the CPI helpers
    #[account(mut)]
    pub trader_account: UncheckedAccount<'info>,
    /// CHECK: owner + mint checked by the CPI helpers
    #[account(mut)]
    pub hedger_usdc: UncheckedAccount<'info>,
    /// CHECK: owner + mint checked by the CPI helpers
    #[account(mut)]
    pub hedger_collateral: UncheckedAccount<'info>,
    /// CHECK: must be config.usdc_mint (CPI helpers)
    pub usdc_mint: UncheckedAccount<'info>,
    /// CHECK: pinned to the Phoenix global config (CPI helpers)
    #[account(mut)]
    pub collateral_mint: UncheckedAccount<'info>,
    /// CHECK: checked by Ember
    pub ember_state: UncheckedAccount<'info>,
    /// CHECK: checked by Ember
    #[account(mut)]
    pub ember_vault: UncheckedAccount<'info>,
    /// CHECK: pinned to the Phoenix global config (CPI helpers)
    #[account(mut)]
    pub global_vault: UncheckedAccount<'info>,
    /// CHECK: pinned address (CPI helpers)
    #[account(mut)]
    pub global_config: UncheckedAccount<'info>,
    /// CHECK: pinned address (CPI helpers)
    pub log_authority: UncheckedAccount<'info>,
    /// CHECK: pinned to the Phoenix global config (CPI helpers)
    #[account(mut)]
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: pinned to the Phoenix global config (CPI helpers)
    #[account(mut)]
    pub withdraw_queue: UncheckedAccount<'info>,
    /// CHECK: program id checked by the CPI helpers
    pub phoenix_program: UncheckedAccount<'info>,
    /// CHECK: program id checked by the CPI helpers
    pub ember_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct DebugHedge<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ UnwickedError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(seeds = [MARKET_SEED, market.symbol.as_ref()], bump = market.bump)]
    pub market: Account<'info, Market>,
    /// CHECK: the hedger PDA
    #[account(seeds = [HEDGER_SEED], bump = vault.hedger_bump)]
    pub hedger: UncheckedAccount<'info>,
    /// CHECK: checked against the hedger by the CPI helpers
    #[account(mut)]
    pub trader_account: UncheckedAccount<'info>,
    /// CHECK: pinned to the Phoenix global config (CPI helpers)
    #[account(mut)]
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: must be market.phoenix_market (CPI helpers)
    #[account(mut)]
    pub orderbook: UncheckedAccount<'info>,
    /// CHECK: checked by Phoenix
    #[account(mut)]
    pub spline_collection: UncheckedAccount<'info>,
    /// CHECK: pinned address (CPI helpers)
    #[account(mut)]
    pub global_config: UncheckedAccount<'info>,
    /// CHECK: pinned address (CPI helpers)
    pub log_authority: UncheckedAccount<'info>,
    /// CHECK: program id checked by the CPI helpers
    pub phoenix_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct DebugIsolated<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ UnwickedError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(seeds = [MARKET_SEED, market.symbol.as_ref()], bump = market.bump)]
    pub market: Account<'info, Market>,
    /// CHECK: the hedger PDA
    #[account(seeds = [HEDGER_SEED], bump = vault.hedger_bump)]
    pub hedger: UncheckedAccount<'info>,
    /// CHECK: checked against the hedger by the CPI helpers
    #[account(mut)]
    pub parent_trader_account: UncheckedAccount<'info>,
    /// CHECK: created by Phoenix at its trader PDA
    #[account(mut)]
    pub child_trader_account: UncheckedAccount<'info>,
    /// CHECK: pinned to the Phoenix global config (CPI helpers)
    #[account(mut)]
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: must be market.phoenix_market (CPI helpers)
    #[account(mut)]
    pub orderbook: UncheckedAccount<'info>,
    /// CHECK: checked by Phoenix
    #[account(mut)]
    pub spline_collection: UncheckedAccount<'info>,
    /// CHECK: pinned address (CPI helpers)
    #[account(mut)]
    pub global_config: UncheckedAccount<'info>,
    /// CHECK: pinned address (CPI helpers)
    pub log_authority: UncheckedAccount<'info>,
    /// CHECK: program id checked by the CPI helpers
    pub phoenix_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DebugRead<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ UnwickedError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(seeds = [MARKET_SEED, market.symbol.as_ref()], bump = market.bump)]
    pub market: Account<'info, Market>,
    /// CHECK: checked against the hedger by the read helpers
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
