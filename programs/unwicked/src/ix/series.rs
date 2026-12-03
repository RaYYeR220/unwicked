use crate::constants::*;
use crate::errors::UnwickedError;
use crate::events::SeriesCreated;
use crate::phoenix::read::{read_mark, PhoenixKeys};
use crate::state::{Config, Market, Series};
use anchor_lang::prelude::*;

#[allow(clippy::too_many_arguments)]
pub fn handle_create_series(
    mut ctx: Context<CreateSeries>,
    expiry_ts: i64,
    kind: u8,
    label: [u8; 24],
    event_ts: i64,
    event_var_ppm: u64,
    sale_cutoff_secs: i64,
) -> Result<()> {
    let bump = ctx.bumps.series;
    let a = &mut ctx.accounts;
    let who = a.signer.key();
    require!(
        who == a.config.keeper || who == a.config.admin,
        UnwickedError::Unauthorized
    );
    let n = a.config.market_count as usize;
    require!(
        a.config.markets[..n].contains(&a.market.key()),
        UnwickedError::Unauthorized
    );
    require!(kind <= KIND_EVENT, UnwickedError::ParamOutOfBounds);

    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let min = now
        .checked_add(MIN_EXPIRY_SECS)
        .ok_or(UnwickedError::MathOverflow)?;
    let max = now
        .checked_add(MAX_EXPIRY_SECS)
        .ok_or(UnwickedError::MathOverflow)?;
    require!(
        expiry_ts >= min && expiry_ts <= max,
        UnwickedError::ExpiryOutOfRange
    );
    if kind == KIND_EVENT {
        require!(
            event_ts > now && event_ts <= expiry_ts,
            UnwickedError::ParamOutOfBounds
        );
    }
    require!(
        sale_cutoff_secs > 0 && sale_cutoff_secs < expiry_ts - now,
        UnwickedError::ParamOutOfBounds
    );

    let keys = PhoenixKeys::load(&a.global_config)?;
    let mark = read_mark(
        &keys,
        &a.perp_asset_map,
        &a.market.phoenix_market,
        a.market.asset_index,
        clock.slot,
        a.config.mark_fresh_slots,
    )?;

    let free = a
        .market
        .live_series
        .iter()
        .position(|k| *k == Pubkey::default())
        .ok_or(UnwickedError::SeriesNotOpen)?;
    require!(
        a.config.total_live_series < MAX_TOTAL_LIVE_SERIES,
        UnwickedError::SeriesNotOpen
    );
    a.config.total_live_series += 1;
    let series_key = a.series.key();
    a.market.live_series[free] = series_key;

    let s = &mut a.series;
    s.market = a.market.key();
    s.expiry_ts = expiry_ts;
    s.kind = kind;
    s.label = label;
    s.event_ts = if kind == KIND_EVENT { event_ts } else { 0 };
    s.event_var_ppm = if kind == KIND_EVENT { event_var_ppm } else { 0 };
    s.ref_price = mark.price_fp;
    s.sale_cutoff_secs = sale_cutoff_secs;
    s.status = STATUS_OPEN;
    s.spacing_bps = a.market.spacing_bps;
    // no positions yet: the all-zero cache is exact as of now
    s.cache_slot = clock.slot;
    s.bump = bump;
    emit!(SeriesCreated {
        series: series_key,
        market: s.market,
        expiry_ts,
        kind,
        ref_price: s.ref_price,
    });
    Ok(())
}

#[derive(Accounts)]
#[instruction(expiry_ts: i64)]
pub struct CreateSeries<'info> {
    /// Keeper or admin (checked in the handler); pays the series rent.
    #[account(mut)]
    pub signer: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [MARKET_SEED, market.symbol.as_ref()], bump = market.bump)]
    pub market: Account<'info, Market>,
    #[account(
        init,
        payer = signer,
        space = 8 + Series::INIT_SPACE,
        seeds = [SERIES_SEED, market.key().as_ref(), &expiry_ts.to_le_bytes()],
        bump
    )]
    pub series: Box<Account<'info, Series>>,
    /// CHECK: pinned to the Phoenix global config (read helpers)
    pub perp_asset_map: UncheckedAccount<'info>,
    /// CHECK: pinned address (read helpers)
    pub global_config: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}
