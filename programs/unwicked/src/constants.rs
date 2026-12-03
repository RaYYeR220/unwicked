//! Protocol constants. Tunable ones are copied into `Config` / `Market` at init.

// PDA seeds
pub const CONFIG_SEED: &[u8] = b"config";
pub const VAULT_SEED: &[u8] = b"vault";
pub const VAULT_USDC_SEED: &[u8] = b"vault-usdc";
pub const SHARE_MINT_SEED: &[u8] = b"share-mint";
pub const HEDGER_SEED: &[u8] = b"hedger";
pub const MARKET_SEED: &[u8] = b"market";
pub const SERIES_SEED: &[u8] = b"series";
pub const POS_SEED: &[u8] = b"pos";

// Freshness (slots)
pub const MARK_FRESH_SLOTS: u64 = 50;
pub const CACHE_FRESH_SLOTS: u64 = 150;
pub const NAV_FRESH_SLOTS: u64 = 150;
/// Deposits and withdrawals need a NAV this recent (refresh in the same
/// transaction in practice); sales keep `nav_fresh_slots`.
pub const DEPOSIT_NAV_FRESH_SLOTS: u64 = 2;
/// Risk params older than this (seconds) block sales.
pub const PARAMS_STALE_SECS: i64 = 10_800;

// Risk
pub const STRESS_CAP_BPS: u16 = 3_000;
/// Max relative change of sigma_atm per update (bps), admin bypasses.
pub const SIGMA_MAX_STEP_BPS: u64 = 2_500;
/// Max skew slope (ppm) either side.
pub const MAX_SKEW_PPM: u64 = 1_500_000;
/// Max funding rate (ppm of notional per hour).
pub const MAX_FUNDING_PPM_PER_HOUR: u64 = 500;

// Capacity
pub const MAX_LIVE_SERIES: usize = 4;
/// Live series across all markets. `refresh_nav` passes every one of them in
/// a single transaction (64 account locks on mainnet).
pub const MAX_TOTAL_LIVE_SERIES: u16 = 24;
pub const MAX_MARKETS: usize = 12;
pub const MAX_STRIKE_SLOTS: usize = 16;
pub const STRIKE_IDX_MAX: i16 = 200;

// Pricing / fees
/// Default spread on the option's time value (`add_market` callers pass it).
pub const DEFAULT_SPREAD_BPS: u16 = 2_000;
pub const MIN_FEE_BPS: u16 = 5;
pub const MAX_SPREAD_BPS: u16 = 5_000;
pub const MAX_MIN_FEE_BPS: u16 = 100;
/// Cap on a market's hedge price band (`Market.slippage_bps`): every hedge
/// order may pay up to this much past the mark, and a sandwich around the
/// permissionless `hedge` can take all of it.
pub const MAX_SLIPPAGE_BPS: u16 = 100;
/// Hedge price band `add_market` callers pass by default: a few spreads of
/// a liquid Phoenix book, so an IOC fills in normal markets, while a
/// sandwich gains at most 0.3% of an order's notional.
pub const DEFAULT_SLIPPAGE_BPS: u16 = 30;
pub const BPS: u64 = 10_000;
/// USDC decimals; Phoenix collateral (Ember's 1:1 wrap of USDC) must match.
pub const USDC_DECIMALS: u8 = 6;
/// Virtual shares and virtual micro-USDC added on both sides of the vault
/// share price (ERC-4626 style offset; 1:1 start, = $1).
pub const VIRTUAL_OFFSET: u64 = 1_000_000;
/// $1 in micro-USDC.
pub const MIN_NOTIONAL_USDC: u64 = 1_000_000;
/// A buy that opens a new strike slot needs this much notional ($25): with
/// 16 slots per series, $1 orders could otherwise fill a series for pennies.
pub const MIN_NEW_SLOT_NOTIONAL_USDC: u64 = 25_000_000;
pub const MAX_LEVERAGE: u8 = 50;
/// Leverage cap of weekly and event series (daily series use the market's
/// `max_lev`): a longer horizon at high leverage costs most of the margin.
pub const MAX_LEVERAGE_LONG_SERIES: u8 = 10;

// Settlement
pub const SETTLE_WINDOW_SECS: i64 = 300;
pub const SETTLE_MIN_SAMPLES: u8 = 3;
/// Settlement buckets: `(now - expiry) / SETTLE_MIN_SAMPLE_GAP_SECS`, one
/// sample per bucket.
pub const SETTLE_MIN_SAMPLE_GAP_SECS: i64 = 20;
/// A sample is taken only in the first seconds of its bucket, so the
/// sampler can't wait inside a bucket for a print it likes.
pub const SETTLE_SAMPLE_ACCEPT_SECS: i64 = 5;

// Sale cutoff before expiry (seconds)
pub const SALE_CUTOFF_DAILY_SECS: i64 = 600;
pub const SALE_CUTOFF_LONG_SECS: i64 = 1_800;

// Series kinds / status
pub const KIND_DAILY: u8 = 0;
pub const KIND_WEEKLY: u8 = 1;
pub const KIND_EVENT: u8 = 2;
pub const STATUS_OPEN: u8 = 0;
pub const STATUS_SETTLING: u8 = 1;
pub const STATUS_SETTLED: u8 = 2;

// Share token
pub const SHARE_DECIMALS: u8 = 6;
pub const SHARE_NAME: &str = "Unwicked Vault Share";
pub const SHARE_SYMBOL: &str = "UWV";

// Position tokens
pub const POSITION_DECIMALS: u8 = 8;
/// Host of the off-chain metadata JSON; the mint address is appended. Set
/// `UNWICKED_METADATA_URI_BASE` (trailing slash included) when building to
/// point it elsewhere; without it the planned Vercel origin is used. It is
/// stored in every position mint, so it is fixed per deployed binary.
pub const METADATA_URI_BASE: &str = match option_env!("UNWICKED_METADATA_URI_BASE") {
    Some(v) => v,
    None => "https://unwicked.vercel.app/api/meta/",
};

// Series creation window
pub const MIN_EXPIRY_SECS: i64 = 3_600;
pub const MAX_EXPIRY_SECS: i64 = 14 * 86_400;
