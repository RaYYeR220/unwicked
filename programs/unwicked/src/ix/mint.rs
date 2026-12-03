use crate::constants::*;
use crate::errors::UnwickedError;
use crate::events::PositionMintInitialized;
use crate::math::bs::Side;
use crate::math::quote::strike_at;
use crate::state::{Market, Series};
use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_2022_extensions::{token_metadata_initialize, TokenMetadataInitialize};
use anchor_spl::token_interface::Mint;

/// Token-2022 needs the mint to hold rent for the metadata TLV before the
/// metadata is initialised: top the mint up from `payer`, then initialise
/// name/symbol/uri with `authority` (a PDA signing by `seeds`) as both mint
/// and update authority.
#[allow(clippy::too_many_arguments)]
pub fn init_mint_metadata<'info>(
    token_program: &Program<'info, Token2022>,
    mint: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    system_program: &Program<'info, System>,
    name: &str,
    symbol: &str,
    uri: &str,
    seeds: &[&[u8]],
) -> Result<()> {
    let extra = 4 + 32 + 32 + (4 + name.len()) + (4 + symbol.len()) + (4 + uri.len()) + 4 + 64;
    let need = Rent::get()?
        .minimum_balance(mint.data_len() + extra)
        .saturating_sub(mint.lamports());
    if need > 0 {
        system_program::transfer(
            CpiContext::new(
                system_program.key(),
                system_program::Transfer {
                    from: payer.clone(),
                    to: mint.clone(),
                },
            ),
            need,
        )?;
    }
    token_metadata_initialize(
        CpiContext::new_with_signer(
            token_program.key(),
            TokenMetadataInitialize {
                program_id: token_program.to_account_info(),
                metadata: mint.clone(),
                update_authority: authority.clone(),
                mint: mint.clone(),
                mint_authority: authority.clone(),
            },
            &[seeds],
        ),
        name.to_string(),
        symbol.to_string(),
        uri.to_string(),
    )
}

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// (month 1-12, day 1-31) of a unix day number (days since 1970-01-01),
/// proleptic Gregorian (days-to-civil).
fn civil_month_day(days: i64) -> (usize, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as usize;
    let _ = era;
    (m, d)
}

/// "05 Dec 21:00" (UTC) of a unix timestamp.
pub fn format_expiry(ts: i64) -> String {
    let (m, d) = civil_month_day(ts.div_euclid(86_400));
    let sod = ts.rem_euclid(86_400);
    format!(
        "{:02} {} {:02}:{:02}",
        d,
        MONTHS[m - 1],
        sod / 3_600,
        sod % 3_600 / 60
    )
}

/// Strike (FP = 1e12) with exactly two decimals, rounded half-up.
pub fn format_strike(k_fp: u128) -> String {
    const CENT: u128 = 10_000_000_000; // FP / 100
    let cents = k_fp / CENT + u128::from(k_fp % CENT >= CENT / 2);
    format!("{}.{:02}", cents / 100, cents % 100)
}

/// `"{SYM} {↑|↓} {floor|ceiling} {K:.2} · {dd Mon HH:MM} UTC"`.
pub fn position_name(symbol: &[u8; 16], side: Side, strike_fp: u128, expiry_ts: i64) -> String {
    let n = symbol.iter().position(|&b| b == 0).unwrap_or(symbol.len());
    let sym = String::from_utf8_lossy(&symbol[..n]);
    let (arrow, kind) = match side {
        Side::Long => ("↑", "floor"),
        Side::Short => ("↓", "ceiling"),
    };
    format!(
        "{} {} {} {} · {} UTC",
        sym,
        arrow,
        kind,
        format_strike(strike_fp),
        format_expiry(expiry_ts)
    )
}

pub fn position_symbol(symbol: &[u8; 16]) -> String {
    let n = symbol.iter().position(|&b| b == 0).unwrap_or(symbol.len());
    format!("UW-{}", String::from_utf8_lossy(&symbol[..n]))
}

pub fn handle_init_position_mint(
    ctx: Context<InitPositionMint>,
    strike_idx: i16,
    side: Side,
) -> Result<()> {
    let a = &ctx.accounts;
    require!(
        strike_idx.unsigned_abs() <= STRIKE_IDX_MAX as u16,
        UnwickedError::StrikeOffGrid
    );
    require!(a.series.status == STATUS_OPEN, UnwickedError::SeriesNotOpen);
    let strike = strike_at(a.series.ref_price, strike_idx, a.series.spacing_bps)?;
    let name = position_name(&a.market.symbol, side, strike, a.series.expiry_ts);
    let symbol = position_symbol(&a.market.symbol);
    let uri = format!("{}{}", METADATA_URI_BASE, a.position_mint.key());

    let market_key = a.series.market;
    let expiry = a.series.expiry_ts.to_le_bytes();
    let bump = [a.series.bump];
    let seeds: &[&[u8]] = &[SERIES_SEED, market_key.as_ref(), &expiry, &bump];
    init_mint_metadata(
        &a.token_2022_program,
        &a.position_mint.to_account_info(),
        &a.series.to_account_info(),
        &a.payer.to_account_info(),
        &a.system_program,
        &name,
        &symbol,
        &uri,
        seeds,
    )?;
    emit!(PositionMintInitialized {
        series: a.series.key(),
        mint: a.position_mint.key(),
        strike_idx,
        side: side as u8,
        strike,
    });
    Ok(())
}

#[derive(Accounts)]
#[instruction(strike_idx: i16, side: Side)]
pub struct InitPositionMint<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        seeds = [SERIES_SEED, series.market.as_ref(), &series.expiry_ts.to_le_bytes()],
        bump = series.bump
    )]
    pub series: Box<Account<'info, Series>>,
    #[account(
        address = series.market,
        seeds = [MARKET_SEED, market.symbol.as_ref()],
        bump = market.bump
    )]
    pub market: Account<'info, Market>,
    #[account(
        init,
        payer = payer,
        seeds = [POS_SEED, series.key().as_ref(), &strike_idx.to_le_bytes(), &[side as u8]],
        bump,
        mint::decimals = POSITION_DECIMALS,
        mint::authority = series,
        mint::token_program = token_2022_program,
        extensions::metadata_pointer::authority = series,
        extensions::metadata_pointer::metadata_address = position_mint,
    )]
    pub position_mint: InterfaceAccount<'info, Mint>,
    pub token_2022_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates() {
        assert_eq!(format_expiry(0), "01 Jan 00:00");
        // 2026-12-05 21:00:00 UTC
        assert_eq!(format_expiry(1_796_504_400), "05 Dec 21:00");
        // leap day 2024-02-29 13:07:59
        assert_eq!(format_expiry(1_709_212_079), "29 Feb 13:07");
        // 2000-03-01 00:00:00, 1969-12-31 23:59:00
        assert_eq!(format_expiry(951_868_800), "01 Mar 00:00");
        assert_eq!(format_expiry(-60), "31 Dec 23:59");
        // 2100 is not a leap year: 2100-03-01 00:00:00
        assert_eq!(format_expiry(4_107_542_400), "01 Mar 00:00");
    }

    #[test]
    fn strikes() {
        let fp = 1_000_000_000_000u128;
        assert_eq!(format_strike(135 * fp), "135.00");
        assert_eq!(format_strike(fp / 200 - 1), "0.00");
        assert_eq!(format_strike(fp / 200), "0.01"); // half-up
        assert_eq!(format_strike(1_234_565_000_000_000), "1234.57");
        assert_eq!(format_strike(1_234_564_999_999_999), "1234.56");
    }

    #[test]
    fn names() {
        let mut sym = [0u8; 16];
        sym[..3].copy_from_slice(b"SOL");
        let fp = 1_000_000_000_000u128;
        assert_eq!(
            position_name(&sym, Side::Long, 135 * fp, 1_796_504_400),
            "SOL ↑ floor 135.00 · 05 Dec 21:00 UTC"
        );
        assert_eq!(
            position_name(&sym, Side::Short, 165 * fp, 1_796_504_400),
            "SOL ↓ ceiling 165.00 · 05 Dec 21:00 UTC"
        );
        assert_eq!(position_symbol(&sym), "UW-SOL");
    }

    #[test]
    fn metadata_uri_prefix() {
        if option_env!("UNWICKED_METADATA_URI_BASE").is_none() {
            assert_eq!(METADATA_URI_BASE, "https://unwicked.vercel.app/api/meta/");
        }
        assert!(METADATA_URI_BASE.starts_with("https://"));
        assert!(METADATA_URI_BASE.ends_with('/'));
        // base + 44-char mint stays well inside the 200-byte metadata URI convention
        assert!(METADATA_URI_BASE.len() + 44 <= 200);
    }
}
