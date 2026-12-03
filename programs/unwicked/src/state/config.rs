use crate::constants::MAX_MARKETS;
use anchor_lang::prelude::*;

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub risk_authority: Pubkey,
    pub keeper: Pubkey,
    pub usdc_mint: Pubkey,
    pub paused: bool,
    pub mark_fresh_slots: u64,
    pub cache_fresh_slots: u64,
    pub nav_fresh_slots: u64,
    pub params_stale_secs: i64,
    pub stress_cap_bps: u16,
    /// `Pubkey::default()` means empty slot.
    pub markets: [Pubkey; MAX_MARKETS],
    pub market_count: u8,
    /// Live series across all markets (`create_series` increments it;
    /// settlement must decrement it when it frees the market's slot).
    pub total_live_series: u16,
    pub bump: u8,
}
