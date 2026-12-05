use anchor_lang::prelude::*;
#[cfg(feature = "localnet-debug")]
use anchor_lang::solana_program::program::set_return_data;
use math::bs::{Side, VolParams};

pub mod constants;
pub mod errors;
pub mod events;
pub mod ix;
pub mod math;
pub mod phoenix;
pub mod state;

pub use ix::admin::*;
pub use ix::cache::*;
pub use ix::collateral::*;
#[cfg(feature = "localnet-debug")]
pub use ix::debug::*;
pub use ix::hedge::*;
pub use ix::mint::*;
pub use ix::risk::*;
pub use ix::series::*;
pub use ix::settle::*;
pub use ix::trade::*;
pub use ix::vault::*;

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

    pub fn init_hedger(ctx: Context<InitHedger>) -> Result<()> {
        #[cfg(feature = "devnet")]
        ix::mirror::hedging_unavailable()?;
        ix::hedge::handle_init_hedger(ctx)
    }

    /// Hedger PDA deposits USDC -> Ember -> Phoenix collateral by CPI.
    #[cfg(feature = "localnet-debug")]
    pub fn debug_deposit<'info>(
        ctx: Context<'info, DebugCollateral<'info>>,
        amount: u64,
    ) -> Result<()> {
        ix::debug::handle_debug_deposit(ctx, amount)
    }

    /// Hedger PDA withdraws Phoenix collateral -> Ember -> USDC by CPI.
    #[cfg(feature = "localnet-debug")]
    pub fn debug_withdraw<'info>(
        ctx: Context<'info, DebugCollateral<'info>>,
        amount: u64,
    ) -> Result<()> {
        ix::debug::handle_debug_withdraw(ctx, amount)
    }

    /// Phoenix withdrawal to the hedger's collateral account, no unwrap.
    #[cfg(feature = "localnet-debug")]
    pub fn debug_withdraw_raw<'info>(
        ctx: Context<'info, DebugCollateral<'info>>,
        amount: u64,
    ) -> Result<()> {
        ix::debug::handle_debug_withdraw_raw(ctx, amount)
    }

    /// Hedger PDA places an IOC market order by CPI.
    #[cfg(feature = "localnet-debug")]
    pub fn debug_hedge<'info>(
        ctx: Context<'info, DebugHedge<'info>>,
        asset: u32,
        side: u8,
        lots: u64,
    ) -> Result<()> {
        ix::debug::handle_debug_hedge(ctx, asset, side, lots)
    }

    /// Hedger PDA opens isolated subaccount `sub` and trades from it by CPI.
    #[cfg(feature = "localnet-debug")]
    pub fn debug_open_isolated<'info>(
        ctx: Context<'info, DebugIsolated<'info>>,
        sub: u8,
        amount: u64,
        asset: u32,
        side: u8,
        lots: u64,
    ) -> Result<()> {
        ix::debug::handle_debug_open_isolated(ctx, sub, amount, asset, side, lots)
    }

    /// Mark, Hawkeye position and equity of the hedger, as return data.
    #[cfg(feature = "localnet-debug")]
    pub fn debug_read<'info>(
        ctx: Context<'info, DebugRead<'info>>,
        asset: u32,
        sub: u8,
    ) -> Result<()> {
        ix::debug::handle_debug_read(ctx, asset, sub)
    }

    pub fn create_series(
        ctx: Context<CreateSeries>,
        expiry_ts: i64,
        kind: u8,
        label: [u8; 24],
        event_ts: i64,
        event_var_ppm: u64,
        sale_cutoff_secs: i64,
    ) -> Result<()> {
        ix::series::handle_create_series(
            ctx,
            expiry_ts,
            kind,
            label,
            event_ts,
            event_var_ppm,
            sale_cutoff_secs,
        )
    }

    pub fn init_position_mint(
        ctx: Context<InitPositionMint>,
        strike_idx: i16,
        side: Side,
    ) -> Result<()> {
        ix::mint::handle_init_position_mint(ctx, strike_idx, side)
    }

    /// Recompute a series' delta, mid liability and stress values at the
    /// fresh mark (permissionless).
    pub fn update_series(ctx: Context<UpdateSeries>) -> Result<()> {
        ix::cache::handle_update_series(ctx)
    }

    /// Recompute the vault NAV and stress loss from every live series cache
    /// and the hedger's Phoenix equity (permissionless; account layout in
    /// `ix::vault`).
    pub fn refresh_nav<'info>(ctx: Context<'info, RefreshNav<'info>>) -> Result<()> {
        // devnet: no Phoenix equity, the vault doesn't hedge (`ix::mirror`)
        #[cfg(feature = "devnet")]
        let handle = ix::mirror::handle_refresh_nav_without_phoenix;
        #[cfg(not(feature = "devnet"))]
        let handle = ix::vault::handle_refresh_nav;
        handle(ctx)
    }

    pub fn deposit(ctx: Context<Deposit>, usdc_amount: u64, min_shares: u64) -> Result<()> {
        ix::vault::handle_deposit(ctx, usdc_amount, min_shares)
    }

    pub fn withdraw(ctx: Context<Withdraw>, shares: u64, min_usdc: u64) -> Result<()> {
        ix::vault::handle_withdraw(ctx, shares, min_usdc)
    }

    /// Buy `qty` protected tokens of (series, strike, side) at the ask; the
    /// whole cost (margin + fee) is paid up front.
    pub fn buy(
        ctx: Context<Buy>,
        strike_idx: i16,
        side: Side,
        qty: u64,
        max_cost_usdc: u64,
    ) -> Result<()> {
        ix::trade::handle_buy(ctx, strike_idx, side, qty, max_cost_usdc)
    }

    /// Sell `qty` protected tokens back to the vault at the bid (burned).
    pub fn close(
        ctx: Context<Close>,
        strike_idx: i16,
        side: Side,
        qty: u64,
        min_proceeds_usdc: u64,
    ) -> Result<()> {
        ix::trade::handle_close(ctx, strike_idx, side, qty, min_proceeds_usdc)
    }

    /// Trade the market's Phoenix hedge toward the live series' delta, one
    /// IOC order (permissionless; account layout in `ix::hedge`).
    pub fn hedge<'info>(ctx: Context<'info, Hedge<'info>>) -> Result<()> {
        #[cfg(feature = "devnet")]
        ix::mirror::hedging_unavailable()?;
        ix::hedge::handle_hedge(ctx)
    }

    /// Re-read the market's Phoenix position into `Market.hedge_base_lots`
    /// (permissionless).
    pub fn sync_hedge<'info>(ctx: Context<'info, SyncHedge<'info>>) -> Result<()> {
        #[cfg(feature = "devnet")]
        ix::mirror::hedging_unavailable()?;
        ix::hedge::handle_sync_hedge(ctx)
    }

    /// Move collateral between vault-usdc and the hedger's Phoenix account
    /// `sub` (keeper or admin; account layout in `ix::collateral`).
    pub fn move_collateral<'info>(
        ctx: Context<'info, MoveCollateral<'info>>,
        amount: u64,
        to_phoenix: bool,
        sub: u8,
    ) -> Result<()> {
        #[cfg(feature = "devnet")]
        ix::mirror::hedging_unavailable()?;
        ix::collateral::handle_move_collateral(ctx, amount, to_phoenix, sub)
    }

    /// Bring collateral Phoenix paid out late (queued withdrawals) home to
    /// vault-usdc (permissionless).
    pub fn sweep_collateral(ctx: Context<SweepCollateral>) -> Result<()> {
        #[cfg(feature = "devnet")]
        ix::mirror::hedging_unavailable()?;
        ix::collateral::handle_sweep_collateral(ctx)
    }

    /// Add one Phoenix mark sample to an expired series: one per 20 s bucket,
    /// in its first 5 s, on a newer print (anyone in the window, keeper or
    /// admin after it; module doc in `ix::settle`).
    pub fn record_sample(ctx: Context<RecordSample>) -> Result<()> {
        ix::settle::handle_record_sample(ctx)
    }

    /// Settle an expired series on the mean of its samples: payouts move to
    /// `vault.pending_payouts` and the series leaves the live set
    /// (permissionless; module doc in `ix::settle`).
    pub fn finalize_settlement(ctx: Context<FinalizeSettlement>) -> Result<()> {
        ix::settle::handle_finalize_settlement(ctx)
    }

    /// Burn `qty` tokens of a settled series and receive their payoff in USDC.
    pub fn redeem(ctx: Context<Redeem>, strike_idx: i16, side: Side, qty: u64) -> Result<()> {
        ix::settle::handle_redeem(ctx, strike_idx, side, qty)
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

    /// Devnet: create the mark mirror (admin only) with its relayer, the
    /// only key that can post marks (module doc in `ix::mirror`).
    #[cfg(feature = "devnet")]
    pub fn init_mark_mirror(ctx: Context<InitMarkMirror>, relayer: Pubkey) -> Result<()> {
        ix::mirror::handle_init_mark_mirror(ctx, relayer)
    }

    /// Devnet: replace the mark mirror's relayer (admin only).
    #[cfg(feature = "devnet")]
    pub fn set_mark_relayer(ctx: Context<SetMarkRelayer>, relayer: Pubkey) -> Result<()> {
        ix::mirror::handle_set_mark_relayer(ctx, relayer)
    }

    /// Devnet: write Phoenix mainnet marks into the mirror (the relayer;
    /// works while paused).
    #[cfg(feature = "devnet")]
    pub fn post_marks(ctx: Context<PostMarks>, entries: Vec<MarkPost>) -> Result<()> {
        ix::mirror::handle_post_marks(ctx, entries)
    }
}

#[derive(Accounts)]
pub struct Ping {}

// Build switches, declared after the program module so that every line
// above keeps its place in the mainnet build (its binary is pinned by hash).
pub mod marks;
#[cfg(feature = "devnet")]
pub use ix::mirror::*;
#[cfg(feature = "devnet")]
pub use state::mirror::MarkPost;

/// Stand-in so the mainnet build's IDL compiles: Anchor's IDL generator
/// names the argument types of every instruction, compiled out or not, and
/// `post_marks` takes `MarkPost`. It adds nothing to the IDL (`create_type`
/// is `None`) and nothing to the program.
#[cfg(all(feature = "idl-build", not(feature = "devnet")))]
pub struct MarkPost;
#[cfg(all(feature = "idl-build", not(feature = "devnet")))]
impl anchor_lang::idl::build::IdlBuild for MarkPost {}

// The `localnet-debug` instructions trade on Phoenix by CPI; they must never
// ship in a devnet binary.
#[cfg(all(feature = "devnet", feature = "localnet-debug"))]
compile_error!("`devnet` and `localnet-debug` are separate builds: enable one of them");
