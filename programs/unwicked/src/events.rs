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
