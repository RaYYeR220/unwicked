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
