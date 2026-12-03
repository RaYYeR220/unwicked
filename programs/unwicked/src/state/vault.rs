use anchor_lang::prelude::*;

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub usdc: Pubkey,
    pub share_mint: Pubkey,
    pub nav_usdc: u64,
    pub nav_slot: u64,
    /// Oldest series cache behind `nav_usdc` (= `nav_slot` with no live
    /// series). Deposits and withdrawals need it within the mark window.
    pub nav_min_cache_slot: u64,
    pub pending_payouts: u64,
    /// Worst-case loss under the per-market stress gaps, hedges held fixed
    /// (stored by `refresh_nav`, checked by withdraw and buy).
    pub stress_loss_usdc: u64,
    pub hedger_bump: u8,
    pub bump: u8,
}
