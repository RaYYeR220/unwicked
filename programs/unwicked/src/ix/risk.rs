use crate::constants::*;
use crate::errors::UnwickedError;
use crate::events::RiskParamsSet;
use crate::math::bs::VolParams;
use crate::state::{Config, Market};
use anchor_lang::prelude::*;

pub fn handle_set_risk_params(
    ctx: Context<SetRiskParams>,
    vol: VolParams,
    spread_bps: u16,
    min_fee_bps: u16,
    funding_ppm_per_hour: u64,
) -> Result<()> {
    let signer = ctx.accounts.signer.key();
    let cfg = &ctx.accounts.config;
    let is_admin = signer == cfg.admin;
    require!(
        is_admin || signer == cfg.risk_authority,
        UnwickedError::Unauthorized
    );

    let m = &mut ctx.accounts.market;
    let new = vol.sigma_atm_ppm;
    require!(
        new >= m.sigma_min_ppm && new <= m.sigma_max_ppm,
        UnwickedError::ParamOutOfBounds
    );
    require!(
        spread_bps <= MAX_SPREAD_BPS && min_fee_bps <= MAX_MIN_FEE_BPS,
        UnwickedError::ParamOutOfBounds
    );
    let old = m.vol.sigma_atm_ppm;
    if old > 0 && !is_admin {
        let diff = new.abs_diff(old) as u128;
        require!(
            diff * BPS as u128 <= (old as u128) * SIGMA_MAX_STEP_BPS as u128,
            UnwickedError::ParamStepTooLarge
        );
    }
    m.vol = vol;
    m.spread_bps = spread_bps;
    m.min_fee_bps = min_fee_bps;
    m.funding_ppm_per_hour = funding_ppm_per_hour;
    m.params_ts = Clock::get()?.unix_timestamp;
    emit!(RiskParamsSet {
        market: m.key(),
        sigma_atm_ppm: new,
        spread_bps,
        min_fee_bps,
        params_ts: m.params_ts
    });
    Ok(())
}

#[derive(Accounts)]
pub struct SetRiskParams<'info> {
    pub signer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [MARKET_SEED, market.symbol.as_ref()], bump = market.bump)]
    pub market: Account<'info, Market>,
}
