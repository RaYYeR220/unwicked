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
    /// Collateral `move_collateral` asked Phoenix for that did not arrive in
    /// the same transaction (Phoenix queued it), less what came home since,
    /// capped by Phoenix's total queued amount. Bookkeeping for the keeper
    /// only: a queued request stays in the trader account, so Hawkeye's
    /// equity, and NAV, still count it until Phoenix pays it out to the
    /// hedger's collateral account. Kept last so the earlier field offsets
    /// stay put.
    pub pending_phoenix_withdraw_usdc: u64,
}
