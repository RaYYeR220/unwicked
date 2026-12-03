use anchor_lang::prelude::*;

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub usdc: Pubkey,
    pub share_mint: Pubkey,
    pub total_shares: u64,
    pub nav_usdc: u64,
    pub nav_slot: u64,
    pub pending_payouts: u64,
    /// Worst-case loss under the per-market stress gaps, hedges held fixed
    /// (stored by `refresh_nav`, checked by withdraw and buy).
    pub stress_loss_usdc: u64,
    pub hedger_bump: u8,
    pub bump: u8,
}
