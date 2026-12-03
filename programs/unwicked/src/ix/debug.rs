//! Localnet-only probes (feature `localnet-debug`, absent from default and
//! mainnet builds). They drive the Phoenix CPI helpers directly so the
//! LiteSVM tests can prove PDA-signed trading and measure its compute cost.

use crate::constants::*;
use crate::errors::UnwickedError;
use crate::phoenix::cpi::{
    cpi_deposit_collateral, cpi_market_order, cpi_register_subaccount, cpi_sync_parent_to_child,
    cpi_transfer_collateral, cpi_withdraw_collateral, EmberAccounts, HedgerCtx, TraderTail,
};
use crate::phoenix::read::{
    read_equity, read_mark, read_position, HawkeyeView, MarkView, PositionView,
};
use crate::state::{Config, Vault};
use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::set_return_data;
use anchor_spl::token::Token;
use phoenix_rise_ix::types::Side;

/// Return data of `debug_read`.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct DebugReadOut {
    pub mark: MarkView,
    pub position: PositionView,
    pub equity: u64,
}

/// Logs "Program consumption: N units remaining" (the runtime syscall).
fn sol_log_compute_units() {
    #[cfg(target_os = "solana")]
    {
        extern "C" {
            fn sol_log_compute_units_();
        }
        // SAFETY: argument-free logging syscall.
        unsafe { sol_log_compute_units_() }
    }
}

/// Price band around the mark for the probe's IOC orders.
const DEBUG_SLIPPAGE_BPS: u64 = 100;

fn hedger_ctx<'a, 'info>(
    phoenix_program: &'a AccountInfo<'info>,
    log_authority: &'a AccountInfo<'info>,
    global_config: &'a AccountInfo<'info>,
    hedger: &'a AccountInfo<'info>,
    hedger_bump: u8,
    remaining: &'a [AccountInfo<'info>],
) -> Result<HedgerCtx<'a, 'info>> {
    Ok(HedgerCtx {
        phoenix_program,
        log_authority,
        global_config,
        hedger,
        hedger_bump,
        tail: TraderTail::split(remaining)?,
    })
}

pub fn handle_debug_deposit<'info>(
    ctx: Context<'info, DebugCollateral<'info>>,
    amount: u64,
) -> Result<()> {
    let a = &ctx.accounts;
    let token_program = a.token_program.to_account_info();
    let h = hedger_ctx(
        &a.phoenix_program,
        &a.log_authority,
        &a.global_config,
        &a.hedger,
        a.vault.hedger_bump,
        ctx.remaining_accounts,
    )?;
    let ember = ember_accounts(a, &token_program);
    cpi_deposit_collateral(&h, &ember, &a.trader_account, &a.global_vault, amount)
}

pub fn handle_debug_withdraw<'info>(
    ctx: Context<'info, DebugCollateral<'info>>,
    amount: u64,
) -> Result<()> {
    let a = &ctx.accounts;
    let token_program = a.token_program.to_account_info();
    let h = hedger_ctx(
        &a.phoenix_program,
        &a.log_authority,
        &a.global_config,
        &a.hedger,
        a.vault.hedger_bump,
        ctx.remaining_accounts,
    )?;
    let ember = ember_accounts(a, &token_program);
    cpi_withdraw_collateral(
        &h,
        &ember,
        &a.trader_account,
        &a.perp_asset_map,
        &a.global_vault,
        &a.withdraw_queue,
        amount,
    )
}

fn ember_accounts<'a, 'info>(
    a: &'a DebugCollateral<'info>,
    token_program: &'a AccountInfo<'info>,
) -> EmberAccounts<'a, 'info> {
    EmberAccounts {
        ember_program: &a.ember_program,
        ember_state: &a.ember_state,
        usdc_mint: &a.usdc_mint,
        collateral_mint: &a.collateral_mint,
        hedger_usdc: &a.hedger_usdc,
        hedger_collateral: &a.hedger_collateral,
        ember_vault: &a.ember_vault,
        token_program,
    }
}

/// Side 0 = buy, 1 = sell; the limit is the mark +/- 1%.
fn side_and_limit(side: u8, mark_ticks: u64) -> Result<(Side, u64)> {
    match side {
        0 => Ok((Side::Bid, mark_ticks * (BPS + DEBUG_SLIPPAGE_BPS) / BPS)),
        1 => Ok((Side::Ask, mark_ticks * (BPS - DEBUG_SLIPPAGE_BPS) / BPS)),
        _ => err!(UnwickedError::ParamOutOfBounds),
    }
}

/// IOC order of `lots` on PerpAssetMap entry `asset` from the cross
/// account.
pub fn handle_debug_hedge<'info>(
    ctx: Context<'info, DebugHedge<'info>>,
    asset: u32,
    side: u8,
    lots: u64,
) -> Result<()> {
    let a = &ctx.accounts;
    let slot = Clock::get()?.slot;
    let mark = read_mark(&a.perp_asset_map, asset, slot, a.config.mark_fresh_slots)?;
    let (side, limit) = side_and_limit(side, mark.ticks)?;
    let h = hedger_ctx(
        &a.phoenix_program,
        &a.log_authority,
        &a.global_config,
        &a.hedger,
        a.vault.hedger_bump,
        ctx.remaining_accounts,
    )?;
    sol_log_compute_units();
    let fill = cpi_market_order(
        &h,
        &a.trader_account,
        &a.perp_asset_map,
        &a.orderbook,
        &a.spline_collection,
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

/// Mark, position and equity of the hedger's subaccount `sub`, as return
/// data.
pub fn handle_debug_read<'info>(
    ctx: Context<'info, DebugRead<'info>>,
    asset: u32,
    sub: u8,
) -> Result<()> {
    let a = &ctx.accounts;
    let slot = Clock::get()?.slot;
    sol_log_compute_units();
    let mark = read_mark(&a.perp_asset_map, asset, slot, a.config.mark_fresh_slots)?;
    sol_log_compute_units();
    let tail = TraderTail::split(ctx.remaining_accounts)?;
    let view = HawkeyeView {
        hawkeye_program: &a.hawkeye_program,
        phoenix_program: &a.phoenix_program,
        global_config: &a.global_config,
        perp_asset_map: &a.perp_asset_map,
        trader_account: &a.trader_account,
        global_trader_index: tail.global_trader_index,
        active_trader_buffer: tail.active_trader_buffer,
    };
    sol_log_compute_units();
    let position = read_position(&view, a.hedger.key, sub, asset)?;
    sol_log_compute_units();
    let equity = read_equity(&view, a.hedger.key, sub)?;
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
/// `lots` on entry `asset` from the subaccount.
pub fn handle_debug_open_isolated<'info>(
    ctx: Context<'info, DebugIsolated<'info>>,
    sub: u8,
    amount: u64,
    asset: u32,
    side: u8,
    lots: u64,
) -> Result<()> {
    let a = &ctx.accounts;
    let payer = a.payer.to_account_info();
    let system_program = a.system_program.to_account_info();
    let h = hedger_ctx(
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
        &a.perp_asset_map,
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
    pub payer: Signer<'info>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    /// CHECK: the hedger PDA
    #[account(seeds = [HEDGER_SEED], bump = vault.hedger_bump)]
    pub hedger: UncheckedAccount<'info>,
    /// CHECK: checked against the hedger by `require_hedger_trader`
    #[account(mut)]
    pub trader_account: UncheckedAccount<'info>,
    /// CHECK: token account of the hedger, checked by Ember / SPL Token
    #[account(mut)]
    pub hedger_usdc: UncheckedAccount<'info>,
    /// CHECK: token account of the hedger, checked by Ember / Phoenix
    #[account(mut)]
    pub hedger_collateral: UncheckedAccount<'info>,
    /// CHECK: checked by Ember
    pub usdc_mint: UncheckedAccount<'info>,
    /// CHECK: checked by Ember
    #[account(mut)]
    pub collateral_mint: UncheckedAccount<'info>,
    /// CHECK: checked by Ember
    pub ember_state: UncheckedAccount<'info>,
    /// CHECK: checked by Ember
    #[account(mut)]
    pub ember_vault: UncheckedAccount<'info>,
    /// CHECK: checked by Phoenix
    #[account(mut)]
    pub global_vault: UncheckedAccount<'info>,
    /// CHECK: checked by Phoenix
    #[account(mut)]
    pub global_config: UncheckedAccount<'info>,
    /// CHECK: checked by Phoenix
    pub log_authority: UncheckedAccount<'info>,
    /// CHECK: checked by Phoenix
    #[account(mut)]
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: checked by Phoenix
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
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    /// CHECK: the hedger PDA
    #[account(seeds = [HEDGER_SEED], bump = vault.hedger_bump)]
    pub hedger: UncheckedAccount<'info>,
    /// CHECK: checked against the hedger by `require_hedger_trader`
    #[account(mut)]
    pub trader_account: UncheckedAccount<'info>,
    /// CHECK: owner checked by the read helpers
    #[account(mut)]
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: must be the market of the asset-map entry
    #[account(mut)]
    pub orderbook: UncheckedAccount<'info>,
    /// CHECK: checked by Phoenix
    #[account(mut)]
    pub spline_collection: UncheckedAccount<'info>,
    /// CHECK: checked by Phoenix
    #[account(mut)]
    pub global_config: UncheckedAccount<'info>,
    /// CHECK: checked by Phoenix
    pub log_authority: UncheckedAccount<'info>,
    /// CHECK: program id checked by the CPI helpers
    pub phoenix_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct DebugIsolated<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    /// CHECK: the hedger PDA
    #[account(seeds = [HEDGER_SEED], bump = vault.hedger_bump)]
    pub hedger: UncheckedAccount<'info>,
    /// CHECK: checked against the hedger by `require_hedger_trader`
    #[account(mut)]
    pub parent_trader_account: UncheckedAccount<'info>,
    /// CHECK: created by Phoenix at its trader PDA
    #[account(mut)]
    pub child_trader_account: UncheckedAccount<'info>,
    /// CHECK: owner checked by the read helpers
    #[account(mut)]
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: must be the market of the asset-map entry
    #[account(mut)]
    pub orderbook: UncheckedAccount<'info>,
    /// CHECK: checked by Phoenix
    #[account(mut)]
    pub spline_collection: UncheckedAccount<'info>,
    /// CHECK: checked by Phoenix
    #[account(mut)]
    pub global_config: UncheckedAccount<'info>,
    /// CHECK: checked by Phoenix
    pub log_authority: UncheckedAccount<'info>,
    /// CHECK: program id checked by the CPI helpers
    pub phoenix_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DebugRead<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    /// CHECK: the hedger PDA
    #[account(seeds = [HEDGER_SEED], bump = vault.hedger_bump)]
    pub hedger: UncheckedAccount<'info>,
    /// CHECK: checked against the hedger by `require_hedger_trader`
    pub trader_account: UncheckedAccount<'info>,
    /// CHECK: owner checked by the read helpers
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: checked by Hawkeye
    pub global_config: UncheckedAccount<'info>,
    /// CHECK: program id checked by the read helpers
    pub phoenix_program: UncheckedAccount<'info>,
    /// CHECK: program id checked by the read helpers
    pub hawkeye_program: UncheckedAccount<'info>,
}
