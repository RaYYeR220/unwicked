//! Collateral between the vault's idle USDC and the hedger's Phoenix
//! accounts.
//!
//! `move_collateral(amount, to_phoenix, sub)`, signed by the keeper or the
//! admin:
//! - to Phoenix: vault-usdc -> the hedger's USDC account (vault signs) ->
//!   Ember -> Phoenix collateral of the hedger's cross account; for an
//!   isolated subaccount (`sub != 0`) then cross -> sub, registering the
//!   subaccount and copying the cross account's capabilities first if it
//!   doesn't exist yet (the signer pays its rent). Payouts owed to
//!   redeemers (`vault.pending_payouts`) stay in vault-usdc.
//! - from Phoenix: (`sub != 0`: sub -> cross) -> Phoenix withdrawal to the
//!   hedger's collateral account -> Ember -> the hedger's USDC account ->
//!   vault-usdc (hedger signs; every USDC the hedger holds goes home).
//!   Phoenix may queue the withdrawal: nothing arrives in this transaction
//!   and `vault.pending_phoenix_withdraw_usdc` grows by `amount`.
//!
//! The pending amount never exceeds what Phoenix's withdraw queue holds for
//! all traders (`total_queued_amount`), and a withdrawal that arrives resets
//! it to 0: Phoenix drops a trader's queued requests when the same trader
//! withdraws again, and a request it drops never arrives.
//!
//! `sweep_collateral` (permissionless): unwraps whatever Phoenix collateral
//! the hedger's collateral account holds (a queued withdrawal Phoenix paid
//! out later), sends every USDC the hedger holds to vault-usdc and lowers
//! the pending amount by what it unwrapped (saturating, and capped by the
//! queue's total).
//!
//! No account that can receive funds is caller-chosen: vault-usdc is
//! `vault.usdc`; the hedger's USDC and collateral accounts are its
//! associated token accounts (addresses pinned, owner and mint checked
//! again by the helpers); trader accounts must be the hedger's (helpers);
//! the collateral mint, global vault and withdraw queue are the ones in
//! Phoenix's global config.
//!
//! NAV is unchanged by either instruction (fees aside): `refresh_nav`
//! counts vault-usdc, both hedger token accounts and Phoenix equity. A
//! queued withdrawal stays in the trader account, so Phoenix equity still
//! counts it until Phoenix pays it into the collateral account; the pending
//! amount is bookkeeping for the keeper and is not added to NAV.
//!
//! Remaining accounts of `move_collateral`: Phoenix's global trader index
//! group then active trader buffer group, then for `sub != 0` the hedger's
//! trader account of `sub` and a `Market` whose `isolated_sub` is `sub`
//! (collateral only goes to subaccounts `refresh_nav` counts).

use crate::constants::*;
use crate::errors::UnwickedError;
use crate::events::{CollateralMoved, CollateralSwept};
use crate::phoenix::cpi::{
    cpi_deposit_collateral, cpi_register_subaccount, cpi_sync_parent_to_child,
    cpi_transfer_collateral, cpi_unwrap_collateral, cpi_withdraw_collateral, EmberAccounts,
    HedgerCtx,
};
use crate::phoenix::read::{phoenix_program_id, read_queued_total, PhoenixKeys};
use crate::state::{Config, Market, Vault};
use anchor_lang::error::ErrorCode;
use anchor_lang::prelude::*;
use anchor_spl::associated_token::get_associated_token_address_with_program_id;
use anchor_spl::token::{self, Token, TokenAccount};

/// The isolated subaccount's trader account, after checking that `sub`
/// belongs to a market (`[sub trader, market]` after the trader tail).
fn sub_trader<'a, 'info>(
    rest: &'a [AccountInfo<'info>],
    sub: u8,
) -> Result<Option<&'a AccountInfo<'info>>> {
    if sub == 0 {
        require!(rest.is_empty(), UnwickedError::ParamOutOfBounds);
        return Ok(None);
    }
    require!(rest.len() == 2, UnwickedError::ParamOutOfBounds);
    let info = &rest[1];
    require_keys_eq!(
        *info.owner,
        crate::ID,
        ErrorCode::AccountOwnedByWrongProgram
    );
    let market = Market::try_deserialize(&mut &info.try_borrow_data()?[..])?;
    require!(market.isolated_sub == sub, UnwickedError::ParamOutOfBounds);
    Ok(Some(&rest[0]))
}

/// Every USDC the hedger holds -> vault-usdc, signed by the hedger PDA.
/// Returns the amount.
fn return_hedger_usdc<'info>(
    ember: &EmberAccounts<'_, 'info>,
    hedger: &AccountInfo<'info>,
    hedger_bump: u8,
    hedger_usdc: &AccountInfo<'info>,
    vault_usdc: &AccountInfo<'info>,
    token_program: &Pubkey,
) -> Result<u64> {
    let amount = ember.hedger_usdc_balance(hedger.key)?;
    if amount > 0 {
        let seeds: &[&[u8]] = &[HEDGER_SEED, &[hedger_bump]];
        token::transfer(
            CpiContext::new_with_signer(
                *token_program,
                token::Transfer {
                    from: hedger_usdc.clone(),
                    to: vault_usdc.clone(),
                    authority: hedger.clone(),
                },
                &[seeds],
            ),
            amount,
        )?;
    }
    Ok(amount)
}

pub fn handle_move_collateral<'info>(
    ctx: Context<'info, MoveCollateral<'info>>,
    amount: u64,
    to_phoenix: bool,
    sub: u8,
) -> Result<()> {
    require!(amount > 0, UnwickedError::ParamOutOfBounds);
    let a = &ctx.accounts;
    let bump = a.vault.hedger_bump;
    let token_program = a.token_program.to_account_info();
    let (h, rest) = HedgerCtx::new(
        &a.phoenix_program,
        &a.log_authority,
        &a.global_config,
        &a.hedger,
        bump,
        ctx.remaining_accounts,
    )?;
    let ember = EmberAccounts::new(
        &a.ember_program,
        &a.ember_state,
        &a.usdc_mint,
        &a.collateral_mint,
        &a.hedger_usdc,
        &a.hedger_collateral,
        &a.ember_vault,
        &token_program,
        &a.config.usdc_mint,
    )?;
    let child = sub_trader(rest, sub)?;

    let (mut arrived, mut returned, mut unwrapped, mut queued) = (0u64, 0u64, 0u64, 0u64);
    if to_phoenix {
        require!(
            a.vault_usdc.amount.saturating_sub(a.vault.pending_payouts) >= amount,
            UnwickedError::InsufficientLiquidity
        );
        let vault_bump = [a.vault.bump];
        let seeds: &[&[u8]] = &[VAULT_SEED, &vault_bump];
        token::transfer(
            CpiContext::new_with_signer(
                a.token_program.key(),
                token::Transfer {
                    from: a.vault_usdc.to_account_info(),
                    to: a.hedger_usdc.to_account_info(),
                    authority: a.vault.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )?;
        cpi_deposit_collateral(&h, &ember, &a.trader_account, &a.global_vault, amount)?;
        if let Some(child) = child {
            if *child.owner != phoenix_program_id() && child.data_is_empty() {
                let (pda, _) = Pubkey::find_program_address(
                    &[b"trader", a.hedger.key.as_ref(), &[0, sub]],
                    &phoenix_program_id(),
                );
                require_keys_eq!(child.key(), pda, ErrorCode::ConstraintSeeds);
                let payer = a.signer.to_account_info();
                let system_program = a.system_program.to_account_info();
                cpi_register_subaccount(&h, &payer, child, &system_program, sub)?;
                cpi_sync_parent_to_child(&h, &a.trader_account, child, sub)?;
            }
            cpi_transfer_collateral(
                &h,
                &a.trader_account,
                child,
                &a.perp_asset_map,
                0,
                sub,
                amount,
            )?;
        }
    } else {
        if let Some(child) = child {
            cpi_transfer_collateral(
                &h,
                child,
                &a.trader_account,
                &a.perp_asset_map,
                sub,
                0,
                amount,
            )?;
        }
        let out = cpi_withdraw_collateral(
            &h,
            &ember,
            &a.trader_account,
            &a.perp_asset_map,
            &a.global_vault,
            &a.withdraw_queue,
            amount,
        )?;
        arrived = out.arrived;
        unwrapped = out.unwrapped;
        queued = read_queued_total(h.keys(), &a.withdraw_queue)?;
        returned = return_hedger_usdc(
            &ember,
            &a.hedger,
            bump,
            &a.hedger_usdc,
            &a.vault_usdc.to_account_info(),
            &a.token_program.key(),
        )?;
    }

    let v = &mut ctx.accounts.vault;
    if !to_phoenix {
        v.pending_phoenix_withdraw_usdc = if arrived > 0 {
            // Phoenix drops the trader's earlier queued requests when a
            // later withdrawal goes through
            0
        } else {
            // collateral that sat in the account before this withdrawal was
            // an earlier (queued) one, now home
            let earlier = unwrapped.saturating_sub(arrived);
            v.pending_phoenix_withdraw_usdc
                .saturating_sub(earlier)
                .saturating_add(amount)
        }
        .min(queued);
    }
    emit!(CollateralMoved {
        amount,
        to_phoenix,
        sub,
        arrived,
        returned,
        pending_withdraw_usdc: v.pending_phoenix_withdraw_usdc,
    });
    Ok(())
}

pub fn handle_sweep_collateral(ctx: Context<SweepCollateral>) -> Result<()> {
    let a = &ctx.accounts;
    let bump = a.vault.hedger_bump;
    let token_program = a.token_program.to_account_info();
    let keys = PhoenixKeys::load(&a.global_config)?;
    let ember = EmberAccounts::new(
        &a.ember_program,
        &a.ember_state,
        &a.usdc_mint,
        &a.collateral_mint,
        &a.hedger_usdc,
        &a.hedger_collateral,
        &a.ember_vault,
        &token_program,
        &a.config.usdc_mint,
    )?;
    let unwrapped = cpi_unwrap_collateral(&ember, &a.hedger, bump, &keys)?;
    let returned = return_hedger_usdc(
        &ember,
        &a.hedger,
        bump,
        &a.hedger_usdc,
        &a.vault_usdc.to_account_info(),
        &a.token_program.key(),
    )?;
    let queued = read_queued_total(&keys, &a.withdraw_queue)?;
    let v = &mut ctx.accounts.vault;
    v.pending_phoenix_withdraw_usdc = v
        .pending_phoenix_withdraw_usdc
        .saturating_sub(unwrapped)
        .min(queued);
    emit!(CollateralSwept {
        unwrapped,
        returned,
        pending_withdraw_usdc: v.pending_phoenix_withdraw_usdc,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct MoveCollateral<'info> {
    /// The keeper or the admin; pays the rent of a new isolated subaccount.
    #[account(mut)]
    pub signer: Signer<'info>,
    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump,
        constraint = signer.key() == config.keeper || signer.key() == config.admin
            @ UnwickedError::Unauthorized,
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, address = vault.usdc)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    /// CHECK: the hedger PDA, Phoenix trader authority (signs by seeds)
    #[account(seeds = [HEDGER_SEED], bump = vault.hedger_bump)]
    pub hedger: UncheckedAccount<'info>,
    /// CHECK: the hedger's cross trader account, checked by the CPI helpers
    #[account(mut)]
    pub trader_account: UncheckedAccount<'info>,
    /// CHECK: the hedger's USDC associated token account (address pinned;
    /// owner and mint checked by the helpers)
    #[account(
        mut,
        address = get_associated_token_address_with_program_id(
            hedger.key,
            &config.usdc_mint,
            &token::ID,
        ),
    )]
    pub hedger_usdc: UncheckedAccount<'info>,
    /// CHECK: the hedger's associated token account of `collateral_mint`
    /// (address pinned; the mint is pinned to Phoenix's by the helpers)
    #[account(
        mut,
        address = get_associated_token_address_with_program_id(
            hedger.key,
            collateral_mint.key,
            &token::ID,
        ),
    )]
    pub hedger_collateral: UncheckedAccount<'info>,
    /// CHECK: config.usdc_mint
    #[account(address = config.usdc_mint)]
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
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SweepCollateral<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, address = vault.usdc)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    /// CHECK: the hedger PDA (signs by seeds)
    #[account(seeds = [HEDGER_SEED], bump = vault.hedger_bump)]
    pub hedger: UncheckedAccount<'info>,
    /// CHECK: the hedger's USDC associated token account (address pinned)
    #[account(
        mut,
        address = get_associated_token_address_with_program_id(
            hedger.key,
            &config.usdc_mint,
            &token::ID,
        ),
    )]
    pub hedger_usdc: UncheckedAccount<'info>,
    /// CHECK: the hedger's associated token account of `collateral_mint`
    /// (address pinned; the mint is pinned to Phoenix's by the helpers)
    #[account(
        mut,
        address = get_associated_token_address_with_program_id(
            hedger.key,
            collateral_mint.key,
            &token::ID,
        ),
    )]
    pub hedger_collateral: UncheckedAccount<'info>,
    /// CHECK: config.usdc_mint
    #[account(address = config.usdc_mint)]
    pub usdc_mint: UncheckedAccount<'info>,
    /// CHECK: pinned to the Phoenix global config (helpers)
    #[account(mut)]
    pub collateral_mint: UncheckedAccount<'info>,
    /// CHECK: checked by Ember
    pub ember_state: UncheckedAccount<'info>,
    /// CHECK: checked by Ember
    #[account(mut)]
    pub ember_vault: UncheckedAccount<'info>,
    /// CHECK: pinned address (helpers)
    pub global_config: UncheckedAccount<'info>,
    /// CHECK: pinned to the Phoenix global config (read helper)
    pub withdraw_queue: UncheckedAccount<'info>,
    /// CHECK: program id checked by the helpers
    pub ember_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}
