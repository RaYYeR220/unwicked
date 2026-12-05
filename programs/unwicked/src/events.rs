use anchor_lang::prelude::*;

#[event]
pub struct ConfigInitialized {
    pub admin: Pubkey,
    pub usdc_mint: Pubkey,
}

#[event]
pub struct VaultInitialized {
    pub vault: Pubkey,
    pub share_mint: Pubkey,
}

#[event]
pub struct HedgerInitialized {
    pub hedger: Pubkey,
    pub bump: u8,
}

#[event]
pub struct MarketAdded {
    pub market: Pubkey,
    pub symbol: [u8; 16],
}

#[event]
pub struct MarketUpdated {
    pub market: Pubkey,
}

#[event]
pub struct PausedSet {
    pub paused: bool,
}

#[event]
pub struct RiskParamsSet {
    pub market: Pubkey,
    pub sigma_atm_ppm: u64,
    pub spread_bps: u16,
    pub min_fee_bps: u16,
    pub params_ts: i64,
}

#[event]
pub struct SeriesCreated {
    pub series: Pubkey,
    pub market: Pubkey,
    pub expiry_ts: i64,
    pub kind: u8,
    pub ref_price: u128,
}

#[event]
pub struct PositionMintInitialized {
    pub series: Pubkey,
    pub mint: Pubkey,
    pub strike_idx: i16,
    pub side: u8,
    pub strike: u128,
}

#[event]
pub struct SeriesUpdated {
    pub series: Pubkey,
    pub mark: u128,
    pub net_delta_fp: i128,
    pub liability_usdc: u64,
    pub stress_up_usdc: u64,
    pub stress_down_usdc: u64,
    pub slot: u64,
}

#[event]
pub struct NavRefreshed {
    pub nav_usdc: u64,
    pub idle_usdc: u64,
    pub phoenix_equity_usdc: u64,
    pub liability_usdc: u64,
    pub pending_payouts: u64,
    pub stress_loss_usdc: u64,
    pub slot: u64,
}

#[event]
pub struct Deposited {
    pub user: Pubkey,
    pub usdc_amount: u64,
    pub shares: u64,
    pub nav_usdc: u64,
    pub share_supply: u64,
}

#[event]
pub struct Withdrawn {
    pub user: Pubkey,
    pub shares: u64,
    pub usdc_amount: u64,
    pub nav_usdc: u64,
    pub share_supply: u64,
}

#[event]
pub struct Bought {
    pub series: Pubkey,
    pub idx: i16,
    pub side: u8,
    pub qty: u64,
    pub cost: u64,
    pub model: u64,
    pub mark: u128,
}

#[event]
pub struct Closed {
    pub series: Pubkey,
    pub idx: i16,
    pub side: u8,
    pub qty: u64,
    pub proceeds: u64,
    pub model: u64,
    pub mark: u128,
}

/// One `hedge` order: positions in signed base lots (long > 0) before and
/// after the order (re-read from Phoenix), the target from the series
/// caches, the order size and the mark (USD per unit, FP).
#[event]
pub struct Hedged {
    pub market: Pubkey,
    pub before: i64,
    pub after: i64,
    pub target: i64,
    pub mark: u128,
    pub lots: u64,
    pub reduce_only: bool,
    pub slot: u64,
}

#[event]
pub struct HedgeSynced {
    pub market: Pubkey,
    pub base_lots: i64,
    pub slot: u64,
}

/// `to_phoenix`: `amount` left vault-usdc for subaccount `sub`. Otherwise
/// `amount` was asked from `sub`; `arrived` came out of Phoenix in the same
/// transaction and `returned` is the USDC that reached vault-usdc.
#[event]
pub struct CollateralMoved {
    pub amount: u64,
    pub to_phoenix: bool,
    pub sub: u8,
    pub arrived: u64,
    pub returned: u64,
    pub pending_withdraw_usdc: u64,
}

#[event]
pub struct CollateralSwept {
    pub unwrapped: u64,
    pub returned: u64,
    pub pending_withdraw_usdc: u64,
}

/// One settlement sample: the mark (FP) printed at Phoenix slot
/// `mark_slot`, taken at `ts` in settlement bucket `bucket`, and the
/// series' sample count after it.
#[event]
pub struct SampleRecorded {
    pub series: Pubkey,
    pub mark: u128,
    pub mark_slot: u64,
    pub samples: u8,
    pub bucket: u64,
    pub ts: i64,
}

/// A series settled at `settle_price` (FP, floor mean of `samples` marks);
/// `total_payout` (micro-USDC) moved into `vault.pending_payouts`.
#[event]
pub struct Settled {
    pub series: Pubkey,
    pub settle_price: u128,
    pub samples: u8,
    pub total_payout: u64,
}

#[event]
pub struct Redeemed {
    pub series: Pubkey,
    pub idx: i16,
    pub side: u8,
    pub qty: u64,
    pub payout: u64,
    pub settle_price: u128,
}

// Devnet build only: the mark mirror (`ix::mirror`).

#[cfg(feature = "devnet")]
#[event]
pub struct MarkMirrorInitialized {
    pub mirror: Pubkey,
    pub relayer: Pubkey,
}

#[cfg(feature = "devnet")]
#[event]
pub struct MarkRelayerSet {
    pub relayer: Pubkey,
}

/// One mark of a `post_marks` call.
#[cfg(feature = "devnet")]
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct PostedMark {
    pub asset_index: u32,
    pub mark_ticks: u64,
    /// Mainnet slot of the Phoenix mark.
    pub source_slot: u64,
}

/// `slot` is the devnet slot the marks were posted at.
#[cfg(feature = "devnet")]
#[event]
pub struct MarksPosted {
    pub slot: u64,
    pub marks: Vec<PostedMark>,
}
