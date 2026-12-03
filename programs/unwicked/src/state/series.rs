use anchor_lang::prelude::*;

#[derive(
    AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq, InitSpace,
)]
pub struct StrikeSlot {
    pub idx: i16,
    pub used: bool,
    pub long_qty: u64,
    pub short_qty: u64,
}

/// Plain Borsh account (about 760 bytes). Borsh avoids the 16-byte alignment
/// traps of u128/i128 in zero-copy; load it as `Box<Account<Series>>`.
#[account]
#[derive(InitSpace)]
pub struct Series {
    pub market: Pubkey,
    pub expiry_ts: i64,
    /// 0 daily, 1 weekly, 2 event
    pub kind: u8,
    pub label: [u8; 24],
    pub event_ts: i64,
    pub event_var_ppm: u64,
    pub ref_price: u128,
    pub sale_cutoff_secs: i64,
    /// 0 open, 1 settling, 2 settled
    pub status: u8,
    pub slots: [StrikeSlot; 16],
    pub net_delta_fp: i128,
    pub liability_usdc: u64,
    pub stress_up_usdc: u64,
    pub stress_down_usdc: u64,
    pub cache_slot: u64,
    pub samples_sum: u128,
    pub sample_count: u8,
    pub last_sample_ts: i64,
    pub settle_price: u128,
    pub bump: u8,
}
