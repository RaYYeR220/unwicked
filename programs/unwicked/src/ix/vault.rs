//! Vault NAV (`refresh_nav`) and underwriter shares (`deposit`, `withdraw`).
//!
//! NAV = idle vault USDC + Phoenix equity of the hedger's accounts
//!       + the hedger's USDC and Phoenix-collateral token balances (funds
//!         in transit between vault-usdc and Phoenix)
//!       - sum of live series liabilities - pending payouts, floored at 0.
//! A withdrawal Phoenix queued stays in the trader account, so Phoenix
//! equity keeps counting it until Phoenix pays it into the hedger's
//! collateral account, which counts as in transit; `sweep_collateral` then
//! moves it to vault-usdc. `vault.pending_phoenix_withdraw_usdc` is not
//! added (it would count the queued amount twice). Collateral counts 1:1 as
//! micro-USDC (Ember's 1:1 wrap), guarded by its mint having 6 decimals.
//!
//! Only active markets (a live series or a recorded hedge) need a fresh
//! mark; an idle market's stale mark doesn't stop NAV.
//!
//! Deposits and withdrawals need a NAV from the last
//! `DEPOSIT_NAV_FRESH_SLOTS` slots whose oldest series cache is within the
//! mark window (`nav_min_cache_slot`), so every input is about as fresh as
//! the Phoenix equity next to it. Shares are priced on the share mint's
//! supply plus a virtual offset (see `deposit_shares`).
//!
//! An empty series (`Series::is_empty`: no strike slot holds a long or a
//! short quantity, read from the account itself) owes nothing at any mark:
//! its liability and stress count as exactly 0 whatever its stored cache
//! says, its cache may be stale, and it stays out of `nav_min_cache_slot`.
//! It must still be passed (the live set is checked in full). The first
//! buy into an empty series sets its cache to the trade's own values and
//! stamps `cache_slot` (`ix::trade`), so it counts at once; later buys leave
//! `cache_slot` alone, so a series with positions whose cache aged past
//! `cache_fresh_slots` is refused with `CacheStale` until an
//! `update_series`.
//!
//! Stress: per market, `loss_up = sum(stress_up - liability) - hedge_up` and
//! `loss_down = sum(stress_down - liability) + hedge_up`, where `hedge_up`
//! is the P&L of the market's recorded hedge (`Market.hedge_base_lots`) on
//! an up move of `gap_bps`; the market contributes `max(loss_up, loss_down,
//! 0)` and the vault's `stress_loss_usdc` is the sum over markets.
//! `hedge_base_lots` is what `hedge` or `sync_hedge` last read from Phoenix,
//! not a live read: the keeper must call `sync_hedge` regularly (`ix::hedge`).
//!
//! `refresh_nav` accounts after the named ones (`remaining_accounts`):
//! 1. every registered market, in Config order;
//! 2. Phoenix's global trader index group then active trader buffer group;
//! 3. every live series, market by market in Config order, each market's
//!    in `live_series` slot order;
//! 4. the hedger's trader account of every distinct non-zero
//!    `Market.isolated_sub`, ascending.
//!
//! The main (cross) trader account is the named `trader_account`. A trader
//! account that does not exist yet (the hedger's trader PDA, empty) counts
//! as 0 equity.

use crate::constants::*;
use crate::errors::UnwickedError;
use crate::events::{Deposited, NavRefreshed, Withdrawn};
use crate::math::quote::{mul_div, Rounding};
use crate::phoenix::cpi::require_token_account;
use crate::phoenix::read::{
    hedger_address, phoenix_program_id, read_equity, read_mark_entry, HawkeyeView, PhoenixKeys,
    TraderTail,
};
use crate::state::{Config, Market, SeriesCacheView, Vault};
use anchor_lang::error::ErrorCode;
use anchor_lang::prelude::*;
use anchor_spl::associated_token::get_associated_token_address_with_program_id;
use anchor_spl::token::{self, Token, TokenAccount};
use anchor_spl::token_2022::{self, Token2022};
use anchor_spl::token_interface::{Mint, TokenAccount as ShareAccount};

fn overflow() -> Error {
    error!(UnwickedError::MathOverflow)
}

/// idle + equity - liabilities - pending, floored at 0 (and capped at
/// u64::MAX).
pub fn nav_usdc(idle: u64, equity: u64, liability: u128, pending: u64) -> u64 {
    let assets = idle as i128 + equity as i128;
    let owed = (liability.min(i128::MAX as u128) as i128).saturating_add(pending as i128);
    assets.saturating_sub(owed).clamp(0, u64::MAX as i128) as u64
}

/// P&L (micro-USDC) of `base_lots` (long > 0) on an up move of `gap_bps`,
/// where one base lot is worth `quote_lots_per_base_lot` micro-USDC. The
/// magnitude floors; a down move is the negation.
pub fn hedge_shock_usdc(
    base_lots: i64,
    quote_lots_per_base_lot: u128,
    gap_bps: u16,
) -> Result<i128> {
    let notional = (base_lots.unsigned_abs() as u128)
        .checked_mul(quote_lots_per_base_lot)
        .ok_or_else(overflow)?;
    let shock = mul_div(notional, gap_bps as u128, BPS, Rounding::Floor)?;
    let shock = i128::try_from(shock).map_err(|_| overflow())?;
    Ok(if base_lots < 0 { -shock } else { shock })
}

/// max(sum_up - hedge_up, sum_down + hedge_up, 0).
pub fn market_stress_loss(sum_up: i128, sum_down: i128, hedge_up: i128) -> u128 {
    let up = sum_up.saturating_sub(hedge_up);
    let down = sum_down.saturating_add(hedge_up);
    up.max(down).max(0) as u128
}

/// Shares for a deposit, priced through the virtual offset
/// `V = VIRTUAL_OFFSET` (ERC-4626 style):
/// `floor(amount * (supply + V) / (nav + V))`. The first deposit (supply 0,
/// NAV 0) mints 1:1. With V virtual shares and V virtual micro-USDC in the
/// price, a holder who shrinks the supply to dust and donates to the vault
/// loses the donation instead of rounding the next depositor down, and a
/// dust supply (a lost key) never blocks deposits. Minting 0 shares is
/// refused.
pub fn deposit_shares(usdc_amount: u64, supply: u64, nav: u64) -> Result<u64> {
    let den = nav.checked_add(VIRTUAL_OFFSET).ok_or_else(overflow)?;
    let shares = mul_div(
        usdc_amount as u128,
        supply as u128 + VIRTUAL_OFFSET as u128,
        den,
        Rounding::Floor,
    )?;
    require!(shares > 0, UnwickedError::BelowMinNotional);
    u64::try_from(shares).map_err(|_| overflow())
}

/// USDC for burning `shares`: `floor(shares * (nav + V) / (supply + V))`,
/// never more than NAV (below a share price of 1 the virtual micro-USDC
/// would otherwise pay out). Paying 0 is refused. The virtual shares keep
/// their slice, so the last holder out leaves about `V * (price - 1)`
/// behind.
pub fn withdraw_usdc(shares: u64, supply: u64, nav: u64) -> Result<u64> {
    require!(shares > 0 && supply > 0, UnwickedError::BelowMinNotional);
    require!(shares <= supply, UnwickedError::MathOverflow);
    let den = supply.checked_add(VIRTUAL_OFFSET).ok_or_else(overflow)?;
    let usdc = mul_div(
        shares as u128,
        nav as u128 + VIRTUAL_OFFSET as u128,
        den,
        Rounding::Floor,
    )?
    .min(nav as u128) as u64;
    require!(usdc > 0, UnwickedError::BelowMinNotional);
    Ok(usdc)
}

/// stress_loss <= floor(nav_after * cap_bps / 1e4).
pub fn stress_within_cap(stress_loss: u64, nav_after: u64, cap_bps: u16) -> bool {
    stress_loss as u128 <= nav_after as u128 * cap_bps as u128 / BPS as u128
}

/// NAV from the last `DEPOSIT_NAV_FRESH_SLOTS` slots, built on series caches
/// no older than the mark window.
fn require_deposit_fresh_nav(vault: &Vault, config: &Config) -> Result<()> {
    let slot = Clock::get()?.slot;
    require!(
        vault.nav_slot > 0
            && slot.saturating_sub(vault.nav_slot) <= DEPOSIT_NAV_FRESH_SLOTS
            && slot.saturating_sub(vault.nav_min_cache_slot) <= config.mark_fresh_slots,
        UnwickedError::NavStale
    );
    Ok(())
}

/// NAV counts Phoenix collateral 1:1 as micro-USDC: Ember wraps USDC into
/// the collateral token one for one. Guard the unit by requiring the
/// collateral mint (classic SPL Token) to have USDC's 6 decimals.
fn require_collateral_decimals(mint: &AccountInfo, expected: &Pubkey) -> Result<()> {
    require_keys_eq!(mint.key(), *expected, ErrorCode::ConstraintAddress);
    require_keys_eq!(
        *mint.owner,
        token::ID,
        ErrorCode::AccountOwnedByWrongProgram
    );
    let d = mint.try_borrow_data()?;
    // SPL Mint: decimals at 44, is_initialized at 45
    require!(
        d.len() >= 82 && d[45] == 1,
        ErrorCode::AccountDidNotDeserialize
    );
    require!(d[44] == USDC_DECIMALS, UnwickedError::MathOverflow);
    Ok(())
}

/// Balance of the hedger's associated token account for `mint` (classic
/// SPL Token). The address is pinned, so a caller can't swap in another
/// hedger-owned account; not created yet counts as 0.
fn hedger_token_balance(account: &AccountInfo, hedger: &Pubkey, mint: &Pubkey) -> Result<u64> {
    let ata = get_associated_token_address_with_program_id(hedger, mint, &token::ID);
    require_keys_eq!(account.key(), ata, ErrorCode::ConstraintAddress);
    if *account.owner != token::ID && account.data_is_empty() {
        return Ok(0);
    }
    require_token_account(account, hedger, mint)
}

/// Equity of the hedger's trader account `sub`: Hawkeye's view for an
/// existing account, 0 for the not-yet-created trader PDA.
fn trader_equity<'a, 'info>(
    a: &'a RefreshNav<'info>,
    tail: &'a [AccountInfo<'info>],
    trader: &'a AccountInfo<'info>,
    sub: u8,
) -> Result<u64> {
    let program = phoenix_program_id();
    let bump = a.vault.hedger_bump;
    if *trader.owner != program && trader.data_is_empty() {
        let hedger = hedger_address(bump)?;
        let (pda, _) =
            Pubkey::find_program_address(&[b"trader", hedger.as_ref(), &[0, sub]], &program);
        require_keys_eq!(trader.key(), pda, ErrorCode::ConstraintSeeds);
        return Ok(0);
    }
    let (view, _) = HawkeyeView::new(
        &a.hawkeye_program,
        &a.phoenix_program,
        &a.global_config,
        &a.perp_asset_map,
        trader,
        bump,
        sub,
        tail,
    )?;
    read_equity(&view)
}

/// Sum of the equity of the cross account and of every isolated sub in
/// `sub_ids` order (`sub_traders` must match it one to one).
fn phoenix_equity<'a, 'info>(
    a: &'a RefreshNav<'info>,
    tail: &'a [AccountInfo<'info>],
    sub_traders: &'a [AccountInfo<'info>],
    sub_ids: &[u8],
) -> Result<u64> {
    require!(
        sub_traders.len() == sub_ids.len(),
        UnwickedError::InvalidSeriesSet
    );
    let mut equity = trader_equity(a, tail, &a.trader_account, 0)? as u128;
    for (trader, sub) in sub_traders.iter().zip(sub_ids) {
        equity += trader_equity(a, tail, trader, *sub)? as u128;
    }
    Ok(u64::try_from(equity).unwrap_or(u64::MAX))
}

pub fn handle_refresh_nav<'info>(ctx: Context<'info, RefreshNav<'info>>) -> Result<()> {
    let a = ctx.accounts;
    let clock = Clock::get()?;
    let slot = clock.slot;
    let cfg = &a.config;
    let n = cfg.market_count as usize;
    let rem = ctx.remaining_accounts;
    require!(rem.len() >= n, UnwickedError::InvalidSeriesSet);
    let (market_infos, after_markets) = rem.split_at(n);
    require!(
        market_infos
            .iter()
            .zip(cfg.markets.iter())
            .all(|(info, key)| info.key() == *key),
        UnwickedError::InvalidSeriesSet
    );
    let keys = PhoenixKeys::load(&a.global_config)?;
    let (_, after_tail) = TraderTail::load(&keys, after_markets)?;

    let mut liability: u128 = 0;
    let mut stress: u128 = 0;
    let mut min_cache_slot = slot;
    let mut subs = [false; 256];
    let mut next = 0usize;
    for info in market_infos {
        let m: Account<Market> = Account::try_from(info)?;
        subs[m.isolated_sub as usize] = true;
        let has_series = m.live_series.iter().any(|k| *k != Pubkey::default());
        if !has_series && m.hedge_base_lots == 0 {
            // idle market: nothing to value, its mark may be stale
            continue;
        }
        let (_, entry) = read_mark_entry(
            &keys,
            &a.perp_asset_map,
            &m.phoenix_market,
            m.asset_index,
            slot,
            cfg.mark_fresh_slots,
        )?;
        let (mut sum_up, mut sum_down) = (0i128, 0i128);
        for live in m.live_series.iter().filter(|k| **k != Pubkey::default()) {
            let info = after_tail
                .get(next)
                .ok_or(UnwickedError::InvalidSeriesSet)?;
            next += 1;
            require!(info.key() == *live, UnwickedError::InvalidSeriesSet);
            let s = SeriesCacheView::load(info)?;
            require!(s.market == m.key(), UnwickedError::InvalidSeriesSet);
            if s.empty {
                // no open quantity: exactly 0 whatever the stored cache says
                continue;
            }
            require!(
                slot.saturating_sub(s.cache_slot) <= cfg.cache_fresh_slots,
                UnwickedError::CacheStale
            );
            min_cache_slot = min_cache_slot.min(s.cache_slot);
            let mid = s.liability_usdc as i128;
            liability += s.liability_usdc as u128;
            sum_up += s.stress_up_usdc as i128 - mid;
            sum_down += s.stress_down_usdc as i128 - mid;
        }
        let hedge_up = hedge_shock_usdc(
            m.hedge_base_lots,
            entry.quote_lots_per_base_lot()?,
            m.gap_bps,
        )?;
        stress = stress.saturating_add(market_stress_loss(sum_up, sum_down, hedge_up));
    }

    // isolated subs, ascending, then nothing else
    let sub_ids: Vec<u8> = (1..=u8::MAX).filter(|s| subs[*s as usize]).collect();
    let equity = phoenix_equity(a, after_markets, &after_tail[next..], &sub_ids)?;

    // funds in transit through the hedger's own token accounts
    require_collateral_decimals(&a.collateral_mint, &keys.collateral_mint())?;
    let hedger = hedger_address(a.vault.hedger_bump)?;
    let in_transit =
        (hedger_token_balance(&a.hedger_usdc, &hedger, &cfg.usdc_mint)? as u128).saturating_add(
            hedger_token_balance(&a.hedger_collateral, &hedger, &keys.collateral_mint())? as u128,
        );
    let equity = u64::try_from(equity as u128 + in_transit).unwrap_or(u64::MAX);

    let idle = a.vault_usdc.amount;
    let v = &mut a.vault;
    let nav = nav_usdc(idle, equity, liability, v.pending_payouts);
    v.nav_usdc = nav;
    v.nav_slot = slot;
    v.nav_min_cache_slot = min_cache_slot;
    v.stress_loss_usdc = u64::try_from(stress).unwrap_or(u64::MAX);
    emit!(NavRefreshed {
        nav_usdc: nav,
        idle_usdc: idle,
        phoenix_equity_usdc: equity,
        liability_usdc: u64::try_from(liability).unwrap_or(u64::MAX),
        pending_payouts: v.pending_payouts,
        stress_loss_usdc: v.stress_loss_usdc,
        slot,
    });
    Ok(())
}

pub fn handle_deposit(ctx: Context<Deposit>, usdc_amount: u64, min_shares: u64) -> Result<()> {
    let a = ctx.accounts;
    require!(!a.config.paused, UnwickedError::Paused);
    require_deposit_fresh_nav(&a.vault, &a.config)?;
    let supply = a.share_mint.supply;
    let shares = deposit_shares(usdc_amount, supply, a.vault.nav_usdc)?;
    require!(shares >= min_shares, UnwickedError::SlippageExceeded);

    token::transfer(
        CpiContext::new(
            a.token_program.key(),
            token::Transfer {
                from: a.user_usdc.to_account_info(),
                to: a.vault_usdc.to_account_info(),
                authority: a.user.to_account_info(),
            },
        ),
        usdc_amount,
    )?;
    let bump = [a.vault.bump];
    let seeds: &[&[u8]] = &[VAULT_SEED, &bump];
    token_2022::mint_to(
        CpiContext::new_with_signer(
            a.token_2022_program.key(),
            token_2022::MintTo {
                mint: a.share_mint.to_account_info(),
                to: a.user_shares.to_account_info(),
                authority: a.vault.to_account_info(),
            },
            &[seeds],
        ),
        shares,
    )?;

    let v = &mut a.vault;
    v.nav_usdc = v.nav_usdc.saturating_add(usdc_amount);
    emit!(Deposited {
        user: a.user.key(),
        usdc_amount,
        shares,
        nav_usdc: v.nav_usdc,
        share_supply: supply.checked_add(shares).ok_or_else(overflow)?,
    });
    Ok(())
}

pub fn handle_withdraw(ctx: Context<Withdraw>, shares: u64, min_usdc: u64) -> Result<()> {
    let a = ctx.accounts;
    require_deposit_fresh_nav(&a.vault, &a.config)?;
    let v = &a.vault;
    let supply = a.share_mint.supply;
    let usdc = withdraw_usdc(shares, supply, v.nav_usdc)?;
    // payouts already owed to redeemers stay in vault-usdc
    require!(
        a.vault_usdc.amount.saturating_sub(v.pending_payouts) >= usdc,
        UnwickedError::InsufficientLiquidity
    );
    require!(
        stress_within_cap(
            v.stress_loss_usdc,
            v.nav_usdc - usdc,
            a.config.stress_cap_bps
        ),
        UnwickedError::StressCapExceeded
    );
    require!(usdc >= min_usdc, UnwickedError::SlippageExceeded);

    token_2022::burn(
        CpiContext::new(
            a.token_2022_program.key(),
            token_2022::Burn {
                mint: a.share_mint.to_account_info(),
                from: a.user_shares.to_account_info(),
                authority: a.user.to_account_info(),
            },
        ),
        shares,
    )?;
    let bump = [a.vault.bump];
    let seeds: &[&[u8]] = &[VAULT_SEED, &bump];
    token::transfer(
        CpiContext::new_with_signer(
            a.token_program.key(),
            token::Transfer {
                from: a.vault_usdc.to_account_info(),
                to: a.user_usdc.to_account_info(),
                authority: a.vault.to_account_info(),
            },
            &[seeds],
        ),
        usdc,
    )?;

    let v = &mut a.vault;
    v.nav_usdc -= usdc;
    emit!(Withdrawn {
        user: a.user.key(),
        shares,
        usdc_amount: usdc,
        nav_usdc: v.nav_usdc,
        share_supply: supply - shares,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct RefreshNav<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(address = vault.usdc)]
    pub vault_usdc: Account<'info, TokenAccount>,
    /// CHECK: the hedger's cross trader account (subaccount 0), checked by
    /// the read helpers (or as the empty trader PDA)
    pub trader_account: UncheckedAccount<'info>,
    /// CHECK: the hedger's USDC associated token account (address pinned)
    pub hedger_usdc: UncheckedAccount<'info>,
    /// CHECK: the hedger's Phoenix-collateral associated token account
    /// (address pinned)
    pub hedger_collateral: UncheckedAccount<'info>,
    /// CHECK: Phoenix's collateral mint (pinned to the global config); its
    /// decimals must equal USDC's
    pub collateral_mint: UncheckedAccount<'info>,
    /// CHECK: pinned to the Phoenix global config (read helpers)
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: pinned address (read helpers)
    pub global_config: UncheckedAccount<'info>,
    /// CHECK: program id checked by the read helpers
    pub phoenix_program: UncheckedAccount<'info>,
    /// CHECK: program id checked by the read helpers
    pub hawkeye_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    pub user: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump, has_one = share_mint)]
    pub vault: Account<'info, Vault>,
    #[account(mut, address = vault.usdc)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        mut,
        token::mint = config.usdc_mint,
        token::authority = user,
        token::token_program = token_program,
    )]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        token::mint = share_mint,
        token::authority = user,
        token::token_program = token_2022_program,
    )]
    pub user_shares: Box<InterfaceAccount<'info, ShareAccount>>,
    pub token_program: Program<'info, Token>,
    pub token_2022_program: Program<'info, Token2022>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub user: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump, has_one = share_mint)]
    pub vault: Account<'info, Vault>,
    #[account(mut, address = vault.usdc)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        mut,
        token::mint = config.usdc_mint,
        token::token_program = token_program,
    )]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        token::mint = share_mint,
        token::authority = user,
        token::token_program = token_2022_program,
    )]
    pub user_shares: Box<InterfaceAccount<'info, ShareAccount>>,
    pub token_program: Program<'info, Token>,
    pub token_2022_program: Program<'info, Token2022>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::errors::UnwickedError;

    fn code(r: Result<u64>) -> u32 {
        match r {
            Err(anchor_lang::error::Error::AnchorError(e)) => e.error_code_number,
            other => panic!("expected an error, got {other:?}"),
        }
    }
    fn ours(e: UnwickedError) -> u32 {
        6000 + e as u32
    }

    #[test]
    fn nav_formula_saturates() {
        assert_eq!(nav_usdc(1_000, 500, 300, 100), 1_100);
        assert_eq!(nav_usdc(100, 0, 300, 0), 0);
        assert_eq!(nav_usdc(100, 50, 100, 51), 0);
        assert_eq!(nav_usdc(u64::MAX, u64::MAX, 0, 0), u64::MAX);
        assert_eq!(nav_usdc(0, 0, u128::MAX, u64::MAX), 0);
    }

    #[test]
    fn first_deposit_one_to_one() {
        assert_eq!(deposit_shares(1_000_000, 0, 0).unwrap(), 1_000_000);
        // no minimum: the virtual offset makes a dust first deposit harmless
        assert_eq!(deposit_shares(1, 0, 0).unwrap(), 1);
        assert_eq!(
            code(deposit_shares(0, 0, 0)),
            ours(UnwickedError::BelowMinNotional)
        );
    }

    #[test]
    fn deposits_price_with_the_virtual_offset() {
        // NAV 1,100 for 1,000 shares: (1,000 + 1) / (1,100 + 1) shares per USDC
        assert_eq!(
            deposit_shares(1_000_000, 1_000_000_000, 1_100_000_000).unwrap(),
            909_173
        );
        assert_eq!(
            deposit_shares(110_000_000, 1_000_000_000, 1_100_000_000).unwrap(),
            100_009_082
        );
        // minting 0 shares is refused
        assert_eq!(
            code(deposit_shares(1, 1_000_000_000, 1_100_000_000)),
            ours(UnwickedError::BelowMinNotional)
        );
        assert_eq!(
            code(deposit_shares(0, 1_000_000_000, 1_100_000_000)),
            ours(UnwickedError::BelowMinNotional)
        );
        // a supply burned down to 1 share still takes deposits
        assert_eq!(deposit_shares(5_000_000, 1, 5_000_000).unwrap(), 833_334);
        // a wiped-out NAV with shares outstanding still has a price
        assert_eq!(deposit_shares(1_000_000, 1_000_000, 0).unwrap(), 2_000_000);
        // more shares than u64 holds, or NAV + offset past u64
        assert_eq!(
            code(deposit_shares(u64::MAX, u64::MAX, 0)),
            ours(UnwickedError::MathOverflow)
        );
        assert_eq!(
            code(deposit_shares(1, 1, u64::MAX)),
            ours(UnwickedError::MathOverflow)
        );
    }

    #[test]
    fn withdraw_floors_and_caps_at_nav() {
        // the virtual shares keep (price - 1) * offset: 1,099.900099 of 1,100
        assert_eq!(
            withdraw_usdc(1_000_000_000, 1_000_000_000, 1_100_000_000).unwrap(),
            1_099_900_099
        );
        // price far below 1: the formula exceeds NAV, the payout stops at NAV
        assert_eq!(withdraw_usdc(3_000_000, 7_000_000, 10).unwrap(), 10);
        assert_eq!(
            code(withdraw_usdc(1_000_000, 1_000_000, 0)),
            ours(UnwickedError::BelowMinNotional)
        );
        // withdrawing down to one share is fine
        assert_eq!(
            withdraw_usdc(999_999, 1_000_000, 1_000_000).unwrap(),
            999_999
        );
        assert_eq!(
            code(withdraw_usdc(0, 7, 10)),
            ours(UnwickedError::BelowMinNotional)
        );
        assert_eq!(
            code(withdraw_usdc(5, 0, 10)),
            ours(UnwickedError::BelowMinNotional)
        );
        assert_eq!(
            code(withdraw_usdc(8, 7, 10)),
            ours(UnwickedError::MathOverflow)
        );
    }

    #[test]
    fn inflation_attack_does_not_pay() {
        // one share left at NAV 1 micro-USDC, then a $1,000 donation; the
        // victim deposits $1,000 and leaves, then the attacker leaves
        let (x, d) = (1_000_000_000u64, 1_000_000_000u64);
        let vs = deposit_shares(d, 1, 1 + x).unwrap();
        let vo = withdraw_usdc(vs, 1 + vs, 1 + x + d).unwrap();
        assert!(d - vo < d / 1_000, "victim lost {}", d - vo);
        let ao = withdraw_usdc(1, 1, 1 + x + d - vo).unwrap();
        assert!(ao < x / 1_000, "attacker got {ao} back of {x}");
    }

    #[test]
    fn round_trip_never_gains() {
        for (amount, total, nav) in [
            (1_000_000u64, 3_000_000u64, 7_000_000u64),
            (123_456_789, 1_000_000_007, 1_300_000_011),
            (5_000_000, 999_999_999, 1_000_000_001),
            (7_777_777, 1_000_000, 999_999),
        ] {
            let sh = deposit_shares(amount, total, nav).unwrap();
            let back = withdraw_usdc(sh, total + sh, nav + amount).unwrap();
            assert!(back <= amount, "{amount} -> {sh} -> {back}");
        }
    }

    #[test]
    fn hedge_shock_in_quote_lots() {
        // 5,000 lots of 0.01 SOL at $150 (1.5e6 quote lots per lot), 15%
        assert_eq!(
            hedge_shock_usdc(5_000, 1_500_000, 1_500).unwrap(),
            1_125_000_000
        );
        assert_eq!(
            hedge_shock_usdc(-5_000, 1_500_000, 1_500).unwrap(),
            -1_125_000_000
        );
        assert_eq!(hedge_shock_usdc(0, 1_500_000, 1_500).unwrap(), 0);
        assert!(hedge_shock_usdc(i64::MIN, u64::MAX as u128, 10_000).unwrap() < 0);
    }

    #[test]
    fn market_loss_takes_the_worse_side() {
        // unhedged long calls: the up move loses 2,000, the down move gains 180
        assert_eq!(market_stress_loss(2_000, -180, 0), 2_000);
        // a long hedge gains 1,125 on the up move and loses it on the down move
        assert_eq!(market_stress_loss(2_000, -180, 1_125), 945);
        // users short (puts): the down move hurts, a short hedge offsets it
        assert_eq!(market_stress_loss(-100, 1_500, -1_000), 900);
        // a book that gains either way
        assert_eq!(market_stress_loss(-10, -20, 0), 0);
    }

    #[test]
    fn stress_cap() {
        assert!(stress_within_cap(3_000, 10_000, 3_000));
        assert!(!stress_within_cap(3_001, 10_000, 3_000));
        assert!(stress_within_cap(0, 0, 3_000));
        assert!(!stress_within_cap(1, 0, 3_000));
        assert!(stress_within_cap(u64::MAX, u64::MAX, 10_000));
    }
}
