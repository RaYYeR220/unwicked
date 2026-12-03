use crate::constants::MAX_LIVE_SERIES;
use crate::math::bs::VolParams;
use anchor_lang::prelude::*;

#[account]
#[derive(InitSpace)]
pub struct Market {
    // identity
    pub symbol: [u8; 16],
    pub phoenix_market: Pubkey,
    pub asset_index: u32,
    // Phoenix price fields
    pub tick_size: u64,
    pub base_lots_decimals: u8,
    // hedging
    pub isolated_sub: u8,
    pub hedge_band_usdc: u64,
    pub max_hedge_step_lots: u64,
    pub slippage_bps: u16,
    /// The hedger's position in this market after the last `hedge` (signed
    /// base lots, long > 0) and the slot it was written. Stress uses it.
    pub hedge_base_lots: i64,
    pub hedge_slot: u64,
    // risk limits and stress
    pub max_lev: u8,
    pub spacing_bps: u16,
    pub gap_bps: u16,
    pub max_open_notional_usdc: u64,
    pub open_notional_usdc: u64,
    // vol, fees and funding
    pub vol: VolParams,
    pub sigma_min_ppm: u64,
    pub sigma_max_ppm: u64,
    pub spread_bps: u16,
    pub min_fee_bps: u16,
    pub funding_ppm_per_hour: u64,
    pub params_ts: i64,
    /// `Pubkey::default()` means empty slot.
    pub live_series: [Pubkey; MAX_LIVE_SERIES],
    pub bump: u8,
    /// Slot of the last order `hedge` placed (only `hedge` writes it): one
    /// hedge order per market per slot. Kept last so the earlier field
    /// offsets stay put.
    pub last_order_slot: u64,
}
