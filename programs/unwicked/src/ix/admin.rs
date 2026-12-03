use crate::constants::*;
use crate::errors::UnwickedError;
use crate::events::*;
use crate::math::bs::VolParams;
use crate::state::{Config, Market, Vault};
use anchor_lang::prelude::*;
use anchor_spl::token::{Mint as UsdcMint, Token, TokenAccount};
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::Mint;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct InitConfigParams {
    pub risk_authority: Pubkey,
    pub keeper: Pubkey,
    pub mark_fresh_slots: u64,
    pub cache_fresh_slots: u64,
    pub nav_fresh_slots: u64,
    pub params_stale_secs: i64,
    pub stress_cap_bps: u16,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct AddMarketArgs {
    pub symbol: [u8; 16],
    pub phoenix_market: Pubkey,
    pub asset_index: u32,
    pub tick_size: u64,
    pub base_lots_decimals: u8,
    pub isolated_sub: u8,
    pub hedge_band_usdc: u64,
    pub max_hedge_step_lots: u64,
    pub slippage_bps: u16,
    pub max_lev: u8,
    pub spacing_bps: u16,
    pub gap_bps: u16,
    pub max_open_notional_usdc: u64,
    pub vol: VolParams,
    pub sigma_min_ppm: u64,
    pub sigma_max_ppm: u64,
    pub spread_bps: u16,
    pub min_fee_bps: u16,
    pub funding_ppm_per_hour: u64,
}

/// Mutable-after-creation market knobs (identity stays fixed).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct UpdateMarketArgs {
    pub isolated_sub: u8,
    pub hedge_band_usdc: u64,
    pub max_hedge_step_lots: u64,
    pub slippage_bps: u16,
    pub max_lev: u8,
    pub spacing_bps: u16,
    pub gap_bps: u16,
    pub max_open_notional_usdc: u64,
    pub sigma_min_ppm: u64,
    pub sigma_max_ppm: u64,
}

#[allow(clippy::too_many_arguments)]
fn check_limits(
    max_lev: u8,
    spacing_bps: u16,
    gap_bps: u16,
    slippage_bps: u16,
    sigma_min: u64,
    sigma_max: u64,
) -> Result<()> {
    require!(
        max_lev >= 1 && max_lev <= MAX_LEVERAGE,
        UnwickedError::ParamOutOfBounds
    );
    require!(
        spacing_bps > 0 && spacing_bps as u64 <= BPS && gap_bps as u64 <= BPS,
        UnwickedError::ParamOutOfBounds
    );
    require!(
        slippage_bps <= MAX_SLIPPAGE_BPS,
        UnwickedError::ParamOutOfBounds
    );
    require!(
        sigma_min > 0 && sigma_min <= sigma_max,
        UnwickedError::ParamOutOfBounds
    );
    Ok(())
}

/// Another registered market (other than index `skip`) already hedges on
/// `(phoenix_market, sub)`.
fn book_taken(cfg: &Config, phoenix_market: &Pubkey, sub: u8, skip: Option<usize>) -> bool {
    (0..cfg.market_count as usize).any(|i| {
        Some(i) != skip && cfg.hedge_books[i] == *phoenix_market && cfg.hedge_subs[i] == sub
    })
}

/// Non-empty ASCII uppercase/digits, then zero padding only.
pub fn valid_symbol(s: &[u8; 16]) -> bool {
    let n = s.iter().position(|&b| b == 0).unwrap_or(s.len());
    n > 0
        && s[..n]
            .iter()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        && s[n..].iter().all(|&b| b == 0)
}

pub fn handle_init_config(ctx: Context<InitConfig>, p: InitConfigParams) -> Result<()> {
    require!(
        p.stress_cap_bps > 0
            && p.stress_cap_bps as u64 <= BPS
            && p.params_stale_secs > 0
            && p.mark_fresh_slots > 0
            && p.cache_fresh_slots > 0
            && p.nav_fresh_slots > 0,
        UnwickedError::ParamOutOfBounds
    );
    let c = &mut ctx.accounts.config;
    c.admin = ctx.accounts.admin.key();
    c.risk_authority = p.risk_authority;
    c.keeper = p.keeper;
    c.usdc_mint = ctx.accounts.usdc_mint.key();
    c.paused = false;
    c.mark_fresh_slots = p.mark_fresh_slots;
    c.cache_fresh_slots = p.cache_fresh_slots;
    c.nav_fresh_slots = p.nav_fresh_slots;
    c.params_stale_secs = p.params_stale_secs;
    c.stress_cap_bps = p.stress_cap_bps;
    c.markets = [Pubkey::default(); MAX_MARKETS];
    c.market_count = 0;
    c.total_live_series = 0;
    c.bump = ctx.bumps.config;
    c.hedge_books = [Pubkey::default(); MAX_MARKETS];
    c.hedge_subs = [0; MAX_MARKETS];
    emit!(ConfigInitialized {
        admin: c.admin,
        usdc_mint: c.usdc_mint
    });
    Ok(())
}

pub fn handle_init_vault(ctx: Context<InitVault>) -> Result<()> {
    let v = &mut ctx.accounts.vault;
    v.usdc = ctx.accounts.vault_usdc.key();
    v.share_mint = ctx.accounts.share_mint.key();
    v.nav_usdc = 0;
    v.nav_slot = 0;
    v.nav_min_cache_slot = 0;
    v.pending_payouts = 0;
    v.stress_loss_usdc = 0;
    v.hedger_bump = Pubkey::find_program_address(&[HEDGER_SEED], &crate::ID).1;
    v.bump = ctx.bumps.vault;
    v.pending_phoenix_withdraw_usdc = 0;

    let seeds: &[&[u8]] = &[VAULT_SEED, &[v.bump]];
    crate::ix::mint::init_mint_metadata(
        &ctx.accounts.token_2022_program,
        &ctx.accounts.share_mint.to_account_info(),
        &ctx.accounts.vault.to_account_info(),
        &ctx.accounts.admin.to_account_info(),
        &ctx.accounts.system_program,
        SHARE_NAME,
        SHARE_SYMBOL,
        "",
        seeds,
    )?;
    emit!(VaultInitialized {
        vault: ctx.accounts.vault.key(),
        share_mint: ctx.accounts.share_mint.key()
    });
    Ok(())
}

pub fn handle_add_market(ctx: Context<AddMarket>, a: AddMarketArgs) -> Result<()> {
    require!(valid_symbol(&a.symbol), UnwickedError::ParamOutOfBounds);
    require!(a.tick_size > 0, UnwickedError::ParamOutOfBounds);
    check_limits(
        a.max_lev,
        a.spacing_bps,
        a.gap_bps,
        a.slippage_bps,
        a.sigma_min_ppm,
        a.sigma_max_ppm,
    )?;
    require!(
        a.vol.sigma_atm_ppm >= a.sigma_min_ppm && a.vol.sigma_atm_ppm <= a.sigma_max_ppm,
        UnwickedError::ParamOutOfBounds
    );
    require!(
        a.vol.skew_put_ppm <= MAX_SKEW_PPM
            && a.vol.skew_call_ppm <= MAX_SKEW_PPM
            && a.funding_ppm_per_hour <= MAX_FUNDING_PPM_PER_HOUR,
        UnwickedError::ParamOutOfBounds
    );
    require!(
        a.spread_bps <= MAX_SPREAD_BPS && a.min_fee_bps <= MAX_MIN_FEE_BPS,
        UnwickedError::ParamOutOfBounds
    );
    let cfg = &mut ctx.accounts.config;
    require!(
        (cfg.market_count as usize) < MAX_MARKETS,
        UnwickedError::ParamOutOfBounds
    );
    require!(
        !book_taken(cfg, &a.phoenix_market, a.isolated_sub, None),
        UnwickedError::ParamOutOfBounds
    );

    let m = &mut ctx.accounts.market;
    m.symbol = a.symbol;
    m.phoenix_market = a.phoenix_market;
    m.asset_index = a.asset_index;
    m.tick_size = a.tick_size;
    m.base_lots_decimals = a.base_lots_decimals;
    m.isolated_sub = a.isolated_sub;
    m.hedge_band_usdc = a.hedge_band_usdc;
    m.max_hedge_step_lots = a.max_hedge_step_lots;
    m.slippage_bps = a.slippage_bps;
    m.hedge_base_lots = 0;
    m.hedge_slot = 0;
    m.max_lev = a.max_lev;
    m.spacing_bps = a.spacing_bps;
    m.gap_bps = a.gap_bps;
    m.max_open_notional_usdc = a.max_open_notional_usdc;
    m.open_notional_usdc = 0;
    m.vol = a.vol;
    m.sigma_min_ppm = a.sigma_min_ppm;
    m.sigma_max_ppm = a.sigma_max_ppm;
    m.spread_bps = a.spread_bps;
    m.min_fee_bps = a.min_fee_bps;
    m.funding_ppm_per_hour = a.funding_ppm_per_hour;
    m.params_ts = Clock::get()?.unix_timestamp;
    m.live_series = [Pubkey::default(); MAX_LIVE_SERIES];
    m.bump = ctx.bumps.market;
    m.last_order_slot = 0;

    let n = cfg.market_count as usize;
    cfg.markets[n] = m.key();
    cfg.hedge_books[n] = a.phoenix_market;
    cfg.hedge_subs[n] = a.isolated_sub;
    cfg.market_count += 1;
    emit!(MarketAdded {
        market: m.key(),
        symbol: m.symbol
    });
    Ok(())
}

pub fn handle_update_market(ctx: Context<UpdateMarket>, a: UpdateMarketArgs) -> Result<()> {
    check_limits(
        a.max_lev,
        a.spacing_bps,
        a.gap_bps,
        a.slippage_bps,
        a.sigma_min_ppm,
        a.sigma_max_ppm,
    )?;
    let m = &mut ctx.accounts.market;
    // the hedge's subaccount can't move under live series or an open hedge,
    // nor onto a subaccount another market hedges on the same book
    if a.isolated_sub != m.isolated_sub {
        let live = m.live_series.iter().any(|k| *k != Pubkey::default());
        require!(
            !live && m.hedge_base_lots == 0,
            UnwickedError::ParamOutOfBounds
        );
        let cfg = &mut ctx.accounts.config;
        let key = m.key();
        let i = cfg.markets[..cfg.market_count as usize]
            .iter()
            .position(|k| *k == key)
            .ok_or(UnwickedError::ParamOutOfBounds)?;
        require!(
            !book_taken(cfg, &m.phoenix_market, a.isolated_sub, Some(i)),
            UnwickedError::ParamOutOfBounds
        );
        cfg.hedge_subs[i] = a.isolated_sub;
    }
    // keep the stored sigma inside the new bounds
    require!(
        m.vol.sigma_atm_ppm >= a.sigma_min_ppm && m.vol.sigma_atm_ppm <= a.sigma_max_ppm,
        UnwickedError::ParamOutOfBounds
    );
    m.isolated_sub = a.isolated_sub;
    m.hedge_band_usdc = a.hedge_band_usdc;
    m.max_hedge_step_lots = a.max_hedge_step_lots;
    m.slippage_bps = a.slippage_bps;
    m.max_lev = a.max_lev;
    m.spacing_bps = a.spacing_bps;
    m.gap_bps = a.gap_bps;
    m.max_open_notional_usdc = a.max_open_notional_usdc;
    m.sigma_min_ppm = a.sigma_min_ppm;
    m.sigma_max_ppm = a.sigma_max_ppm;
    emit!(MarketUpdated { market: m.key() });
    Ok(())
}

pub fn handle_set_paused(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
    ctx.accounts.config.paused = paused;
    emit!(PausedSet { paused });
    Ok(())
}

#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        init,
        payer = admin,
        space = 8 + Config::INIT_SPACE,
        seeds = [CONFIG_SEED],
        bump
    )]
    pub config: Box<Account<'info, Config>>,
    pub usdc_mint: Account<'info, UsdcMint>,
    /// This program; its upgrade authority is the only party allowed to init.
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ UnwickedError::Unauthorized)]
    pub program: Program<'info, crate::program::Unwicked>,
    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ UnwickedError::Unauthorized)]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitVault<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ UnwickedError::Unauthorized,
        has_one = usdc_mint,
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(
        init,
        payer = admin,
        space = 8 + Vault::INIT_SPACE,
        seeds = [VAULT_SEED],
        bump
    )]
    pub vault: Account<'info, Vault>,
    pub usdc_mint: Account<'info, UsdcMint>,
    #[account(
        init,
        payer = admin,
        seeds = [VAULT_USDC_SEED],
        bump,
        token::mint = usdc_mint,
        token::authority = vault,
        token::token_program = token_program,
    )]
    pub vault_usdc: Account<'info, TokenAccount>,
    #[account(
        init,
        payer = admin,
        seeds = [SHARE_MINT_SEED],
        bump,
        mint::decimals = SHARE_DECIMALS,
        mint::authority = vault,
        mint::token_program = token_2022_program,
        extensions::metadata_pointer::authority = vault,
        extensions::metadata_pointer::metadata_address = share_mint,
    )]
    pub share_mint: InterfaceAccount<'info, Mint>,
    pub token_program: Program<'info, Token>,
    pub token_2022_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(args: AddMarketArgs)]
pub struct AddMarket<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ UnwickedError::Unauthorized,
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(
        init,
        payer = admin,
        space = 8 + Market::INIT_SPACE,
        seeds = [MARKET_SEED, args.symbol.as_ref()],
        bump
    )]
    pub market: Account<'info, Market>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdateMarket<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ UnwickedError::Unauthorized,
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [MARKET_SEED, market.symbol.as_ref()], bump = market.bump)]
    pub market: Account<'info, Market>,
}

#[derive(Accounts)]
pub struct SetPaused<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ UnwickedError::Unauthorized,
    )]
    pub config: Box<Account<'info, Config>>,
}

#[cfg(test)]
mod tests {
    use super::valid_symbol;

    fn s(x: &[u8]) -> [u8; 16] {
        let mut a = [0u8; 16];
        a[..x.len()].copy_from_slice(x);
        a
    }

    #[test]
    fn symbol_rules() {
        assert!(valid_symbol(&s(b"BTC")));
        assert!(valid_symbol(&s(b"SOL2")));
        assert!(valid_symbol(&[b'A'; 16]));
        assert!(!valid_symbol(&[0u8; 16]));
        assert!(!valid_symbol(&s(b"btc")));
        assert!(!valid_symbol(&s(b"BT-C")));
        let mut a = s(b"BTC");
        a[5] = b'X';
        assert!(!valid_symbol(&a));
    }
}
