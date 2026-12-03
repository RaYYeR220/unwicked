use anchor_lang::prelude::*;
#[cfg(feature = "localnet-debug")]
use anchor_lang::solana_program::program::set_return_data;
use math::bs::VolParams;

pub mod constants;
pub mod errors;
pub mod events;
pub mod ix;
pub mod math;
pub mod phoenix;
pub mod state;

pub use ix::admin::*;
pub use ix::risk::*;

declare_id!("uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG");

#[program]
pub mod unwicked {
    use super::*;

    /// Compute-cost probe: one pricing bundle (ln + sqrt + 2x norm_cdf).
    /// Only exists in `localnet-debug` builds.
    #[cfg(feature = "localnet-debug")]
    pub fn bench_math(_ctx: Context<Ping>, x: i128) -> Result<()> {
        let u = x.unsigned_abs().max(1);
        let l = crate::math::fixed::ln_fp(u)?;
        let s = crate::math::fixed::sqrt_fp(u)?;
        let c1 = crate::math::fixed::norm_cdf_fp(l);
        let c2 = crate::math::fixed::norm_cdf_fp(l - s as i128);
        set_return_data(&(c1 ^ c2 ^ s).to_le_bytes());
        Ok(())
    }

    /// Per-function probe: which = 1 ln, 2 sqrt, 3 cdf, 4 exp, other = empty.
    #[cfg(feature = "localnet-debug")]
    pub fn bench_math_part(_ctx: Context<Ping>, x: i128, which: u8) -> Result<()> {
        let u = x.unsigned_abs().max(1);
        let r: u128 = match which {
            1 => crate::math::fixed::ln_fp(u)? as u128,
            2 => crate::math::fixed::sqrt_fp(u)?,
            3 => crate::math::fixed::norm_cdf_fp(x),
            4 => crate::math::fixed::exp_fp(x)?,
            _ => u,
        };
        set_return_data(&r.to_le_bytes());
        Ok(())
    }

    /// "Price + delta" probe for one strike: sigma_at + total_variance +
    /// call price + call delta. `combined` uses the shared-d1 path.
    #[cfg(feature = "localnet-debug")]
    pub fn bench_price_delta(
        _ctx: Context<Ping>,
        s: u128,
        k: u128,
        secs: i64,
        sigma_atm_ppm: u64,
        skew_put_ppm: u64,
        skew_call_ppm: u64,
        combined: bool,
    ) -> Result<()> {
        use crate::math::bs::*;
        let p = VolParams {
            sigma_atm_ppm,
            skew_put_ppm,
            skew_call_ppm,
        };
        let (c, d) = if combined {
            let e = call_eval(&p, s, k, secs, 0, false)?;
            (e.price, e.delta)
        } else {
            let sigma = sigma_at(&p, s, k)?;
            let w = total_variance(sigma, secs, 0, false)?;
            (call_price(s, k, w)?, call_delta(s, k, w)?)
        };
        set_return_data(&(c ^ d).to_le_bytes());
        Ok(())
    }

    pub fn init_config(ctx: Context<InitConfig>, params: InitConfigParams) -> Result<()> {
        ix::admin::handle_init_config(ctx, params)
    }

    pub fn init_vault(ctx: Context<InitVault>) -> Result<()> {
        ix::admin::handle_init_vault(ctx)
    }

    pub fn add_market(ctx: Context<AddMarket>, args: AddMarketArgs) -> Result<()> {
        ix::admin::handle_add_market(ctx, args)
    }

    pub fn update_market(ctx: Context<UpdateMarket>, args: UpdateMarketArgs) -> Result<()> {
        ix::admin::handle_update_market(ctx, args)
    }

    pub fn set_paused(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
        ix::admin::handle_set_paused(ctx, paused)
    }

    pub fn set_risk_params(
        ctx: Context<SetRiskParams>,
        vol: VolParams,
        spread_bps: u16,
        min_fee_bps: u16,
        funding_ppm_per_hour: u64,
    ) -> Result<()> {
        ix::risk::handle_set_risk_params(ctx, vol, spread_bps, min_fee_bps, funding_ppm_per_hour)
    }
}

#[derive(Accounts)]
pub struct Ping {}
