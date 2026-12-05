//! Devnet build only: the mark mirror's instructions, NAV without Phoenix,
//! and the stop on every hedging instruction.
//!
//! `init_mark_mirror(relayer)` (admin): creates the `MarkMirror` PDA
//! (`state::mirror`) with no entries and `relayer` as its only poster.
//! `set_mark_relayer(relayer)` (admin): replaces the relayer.
//!
//! `post_marks(entries)`, signed by the mirror's relayer (else
//! `Unauthorized`), 1 to `MAX_MARKETS` entries (else `ParamOutOfBounds`).
//! Each entry, in order:
//! 1. `mark_ticks > 0`, else `ParamOutOfBounds`;
//! 2. an entry with this `asset_index` exists and the post repeats its
//!    static fields (symbol, market account, tick size, asset id, base-lot
//!    decimals) exactly, else `ParamOutOfBounds`; or there is none yet, a
//!    free slot (`count < MAX_MARKETS`), a tick size above 0 and a market
//!    account, else `ParamOutOfBounds`, and the post creates it with these
//!    static fields for good;
//! 3. the mainnet `source_slot` is later than the stored one, else
//!    `MarkStale` (no replay, no going back);
//! 4. an existing entry was posted in an earlier devnet slot, else
//!    `ParamStepTooLarge`: one post per entry per slot, so the bound of
//!    check 5 holds per slot, not per post (a repeated `asset_index` in one
//!    call, or a second call in the same slot, can't stack steps);
//! 5. if the stored mark was posted within `CACHE_FRESH_SLOTS` devnet
//!    slots, `|new - old| <= 10%` of it (`MIRROR_MAX_STEP_BPS`), else
//!    `ParamStepTooLarge`; after a longer gap the post re-anchors freely;
//! 6. the mark converts to a positive price (`qlpbl_to_fp`), else
//!    `ParamOutOfBounds` (or `MathOverflow`), so a stored mark always reads.
//!
//! Then it stores the mark, the source slot and the current devnet slot as
//! `posted_slot`. One refusal reverts the whole call. It runs while paused:
//! `close` works while paused and needs a fresh mark. Emits `MarksPosted`.
//!
//! The relayer can only write marks: it signs nothing else here, and a
//! mark moves no USDC by itself. Sales still need a fresh mark, a fresh NAV
//! and the stress cap.
//!
//! NAV (`refresh_nav` in this build) = idle vault USDC - live series
//! liabilities - pending payouts, floored at 0. No Phoenix equity, no
//! hedger token balances: the vault does not hedge. The walk and its checks
//! are `ix::vault`'s: remaining accounts are every registered market in
//! Config order, then every live series market by market in `live_series`
//! slot order, then nothing (`InvalidSeriesSet`); active markets need a
//! fresh mark (from the mirror), series with positions a fresh cache
//! (`CacheStale`), empty series count 0. Stress is computed as on mainnet
//! with the recorded hedge, which stays 0 here. The named Phoenix and
//! hedger accounts of `RefreshNav` are not read; `global_config` and
//! `perp_asset_map` must be the mirror.
//!
//! Hedging: `init_hedger`, `hedge`, `sync_hedge`, `move_collateral` and
//! `sweep_collateral` fail with `HedgingUnavailable` once their account
//! checks pass (`hedging_unavailable`, the first call of each of those
//! instructions in `lib.rs`).

use crate::constants::*;
use crate::errors::UnwickedError;
use crate::events::{MarkMirrorInitialized, MarkRelayerSet, MarksPosted, NavRefreshed, PostedMark};
use crate::ix::vault::{hedge_shock_usdc, market_stress_loss, nav_usdc, RefreshNav};
use crate::marks::{read_mark_entry, MarkSource};
use crate::phoenix::read::qlpbl_to_fp;
use crate::state::mirror::{within_step, MarkMirror, MarkPost, MirrorEntry, MARKS_SEED};
use crate::state::{Config, Market, SeriesCacheView};
use anchor_lang::prelude::*;

/// Every hedging instruction of the devnet build stops here.
pub fn hedging_unavailable() -> Result<()> {
    err!(UnwickedError::HedgingUnavailable)
}

pub fn handle_init_mark_mirror(ctx: Context<InitMarkMirror>, relayer: Pubkey) -> Result<()> {
    let m = &mut ctx.accounts.mark_mirror;
    m.relayer = relayer;
    m.bump = ctx.bumps.mark_mirror;
    m.count = 0;
    m.entries = [MirrorEntry::default(); MAX_MARKETS];
    emit!(MarkMirrorInitialized {
        mirror: m.key(),
        relayer,
    });
    Ok(())
}

pub fn handle_set_mark_relayer(ctx: Context<SetMarkRelayer>, relayer: Pubkey) -> Result<()> {
    ctx.accounts.mark_mirror.relayer = relayer;
    emit!(MarkRelayerSet { relayer });
    Ok(())
}

/// Apply one post to the mirror at devnet slot `slot` (checks 1-6 of the
/// module doc). A refused post leaves the mirror as it was.
pub fn apply_post(m: &mut MarkMirror, p: &MarkPost, slot: u64) -> Result<()> {
    require!(p.mark_ticks > 0, UnwickedError::ParamOutOfBounds);
    let n = m.count as usize;
    let found = m.entries[..n]
        .iter()
        .position(|e| e.asset_index == p.asset_index);
    let stored = match found {
        Some(i) => {
            require!(m.entries[i].same_static(p), UnwickedError::ParamOutOfBounds);
            m.entries[i]
        }
        None => {
            require!(
                n < MAX_MARKETS && p.tick_size > 0 && p.market_account != Pubkey::default(),
                UnwickedError::ParamOutOfBounds
            );
            MirrorEntry::created(p)
        }
    };
    require!(p.source_slot > stored.source_slot, UnwickedError::MarkStale);
    require!(
        found.is_none() || stored.posted_slot < slot,
        UnwickedError::ParamStepTooLarge
    );
    // Invariant: `config.mark_fresh_slots <= CACHE_FRESH_SLOTS`. Then a
    // stored mark old enough to re-anchor freely is already too old to
    // price anything (MarkStale); a longer mark window would let a sale use
    // a mark while the next post jumps without bound. `init_config` takes
    // any window, so the devnet launch keeps the default 50 (DEPLOY.md).
    if stored.mark_ticks > 0 && slot.saturating_sub(stored.posted_slot) <= CACHE_FRESH_SLOTS {
        require!(
            within_step(stored.mark_ticks, p.mark_ticks),
            UnwickedError::ParamStepTooLarge
        );
    }
    let quote_lots = (p.mark_ticks as u128)
        .checked_mul(p.tick_size as u128)
        .ok_or(UnwickedError::MathOverflow)?;
    require!(
        qlpbl_to_fp(quote_lots, p.base_lot_decimals)? > 0,
        UnwickedError::ParamOutOfBounds
    );
    m.entries[found.unwrap_or(n)] = MirrorEntry {
        mark_ticks: p.mark_ticks,
        source_slot: p.source_slot,
        posted_slot: slot,
        ..stored
    };
    if found.is_none() {
        m.count += 1;
    }
    Ok(())
}

pub fn handle_post_marks(ctx: Context<PostMarks>, entries: Vec<MarkPost>) -> Result<()> {
    require!(
        !entries.is_empty() && entries.len() <= MAX_MARKETS,
        UnwickedError::ParamOutOfBounds
    );
    let slot = Clock::get()?.slot;
    let m = &mut ctx.accounts.mark_mirror;
    for p in &entries {
        apply_post(m, p, slot)?;
    }
    emit!(MarksPosted {
        slot,
        marks: entries
            .iter()
            .map(|p| PostedMark {
                asset_index: p.asset_index,
                mark_ticks: p.mark_ticks,
                source_slot: p.source_slot,
            })
            .collect(),
    });
    Ok(())
}

/// `refresh_nav` of the devnet build (module doc).
pub fn handle_refresh_nav_without_phoenix<'info>(
    ctx: Context<'info, RefreshNav<'info>>,
) -> Result<()> {
    let a = ctx.accounts;
    let slot = Clock::get()?.slot;
    let cfg = &a.config;
    let n = cfg.market_count as usize;
    let rem = ctx.remaining_accounts;
    require!(rem.len() >= n, UnwickedError::InvalidSeriesSet);
    let (market_infos, series_infos) = rem.split_at(n);
    require!(
        market_infos
            .iter()
            .zip(cfg.markets.iter())
            .all(|(info, key)| info.key() == *key),
        UnwickedError::InvalidSeriesSet
    );
    let source = MarkSource::load(&a.global_config)?;

    let mut liability: u128 = 0;
    let mut stress: u128 = 0;
    let mut min_cache_slot = slot;
    let mut next = 0usize;
    for info in market_infos {
        let m: Account<Market> = Account::try_from(info)?;
        let has_series = m.live_series.iter().any(|k| *k != Pubkey::default());
        if !has_series && m.hedge_base_lots == 0 {
            // idle market: nothing to value, its mark may be stale
            continue;
        }
        let (_, entry) = read_mark_entry(
            &source,
            &a.perp_asset_map,
            &m.phoenix_market,
            m.asset_index,
            slot,
            cfg.mark_fresh_slots,
        )?;
        let (mut sum_up, mut sum_down) = (0i128, 0i128);
        for live in m.live_series.iter().filter(|k| **k != Pubkey::default()) {
            let info = series_infos
                .get(next)
                .ok_or(UnwickedError::InvalidSeriesSet)?;
            next += 1;
            require!(info.key() == *live, UnwickedError::InvalidSeriesSet);
            let s = SeriesCacheView::load(info)?;
            require!(s.market == m.key(), UnwickedError::InvalidSeriesSet);
            if s.empty {
                // no open quantity: exactly 0 whatever the stored cache says
                continue;
            }
            require!(
                slot.saturating_sub(s.cache_slot) <= cfg.cache_fresh_slots,
                UnwickedError::CacheStale
            );
            min_cache_slot = min_cache_slot.min(s.cache_slot);
            let mid = s.liability_usdc as i128;
            liability += s.liability_usdc as u128;
            sum_up += s.stress_up_usdc as i128 - mid;
            sum_down += s.stress_down_usdc as i128 - mid;
        }
        let hedge_up = hedge_shock_usdc(
            m.hedge_base_lots,
            entry.quote_lots_per_base_lot()?,
            m.gap_bps,
        )?;
        stress = stress.saturating_add(market_stress_loss(sum_up, sum_down, hedge_up));
    }
    // the live series, then nothing else
    require!(next == series_infos.len(), UnwickedError::InvalidSeriesSet);

    let idle = a.vault_usdc.amount;
    let v = &mut a.vault;
    let nav = nav_usdc(idle, 0, liability, v.pending_payouts);
    v.nav_usdc = nav;
    v.nav_slot = slot;
    v.nav_min_cache_slot = min_cache_slot;
    v.stress_loss_usdc = u64::try_from(stress).unwrap_or(u64::MAX);
    emit!(NavRefreshed {
        nav_usdc: nav,
        idle_usdc: idle,
        phoenix_equity_usdc: 0,
        liability_usdc: u64::try_from(liability).unwrap_or(u64::MAX),
        pending_payouts: v.pending_payouts,
        stress_loss_usdc: v.stress_loss_usdc,
        slot,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct InitMarkMirror<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ UnwickedError::Unauthorized,
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(
        init,
        payer = admin,
        space = 8 + MarkMirror::INIT_SPACE,
        seeds = [MARKS_SEED],
        bump
    )]
    pub mark_mirror: Box<Account<'info, MarkMirror>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetMarkRelayer<'info> {
    pub admin: Signer<'info>,
    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ UnwickedError::Unauthorized,
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [MARKS_SEED], bump = mark_mirror.bump)]
    pub mark_mirror: Box<Account<'info, MarkMirror>>,
}

#[derive(Accounts)]
pub struct PostMarks<'info> {
    pub relayer: Signer<'info>,
    #[account(
        mut,
        seeds = [MARKS_SEED],
        bump = mark_mirror.bump,
        has_one = relayer @ UnwickedError::Unauthorized,
    )]
    pub mark_mirror: Box<Account<'info, MarkMirror>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn code(r: Result<()>) -> u32 {
        match r {
            Err(anchor_lang::error::Error::AnchorError(e)) => e.error_code_number,
            other => panic!("expected an error, got {other:?}"),
        }
    }
    fn ours(e: UnwickedError) -> u32 {
        6000 + e as u32
    }

    fn empty() -> MarkMirror {
        MarkMirror {
            relayer: Pubkey::new_unique(),
            bump: 255,
            count: 0,
            entries: [MirrorEntry::default(); MAX_MARKETS],
        }
    }

    fn post(asset_index: u32, mark_ticks: u64, source_slot: u64) -> MarkPost {
        MarkPost {
            asset_index,
            symbol: [b'S'; 16],
            market_account: Pubkey::new_from_array([asset_index as u8 + 1; 32]),
            tick_size: 100,
            asset_id: asset_index + 7,
            base_lot_decimals: 2,
            mark_ticks,
            source_slot,
        }
    }

    #[test]
    fn posts_create_then_update() {
        let mut m = empty();
        apply_post(&mut m, &post(4, 7_335, 1_000), 50).unwrap();
        apply_post(&mut m, &post(9, 9_000_000, 1_000), 50).unwrap();
        assert_eq!(m.count, 2);
        assert_eq!(
            (
                m.entries[0].mark_ticks,
                m.entries[0].source_slot,
                m.entries[0].posted_slot
            ),
            (7_335, 1_000, 50)
        );
        apply_post(&mut m, &post(4, 7_400, 1_001), 60).unwrap();
        assert_eq!(m.count, 2);
        assert_eq!(
            (
                m.entries[0].mark_ticks,
                m.entries[0].source_slot,
                m.entries[0].posted_slot
            ),
            (7_400, 1_001, 60)
        );
        assert_eq!(m.entries[0].asset_id, 11);
    }

    #[test]
    fn refusals() {
        let mut m = empty();
        assert_eq!(
            code(apply_post(&mut m, &post(1, 0, 5), 10)),
            ours(UnwickedError::ParamOutOfBounds)
        );
        let mut p = post(1, 100, 5);
        p.tick_size = 0;
        assert_eq!(
            code(apply_post(&mut m, &p, 10)),
            ours(UnwickedError::ParamOutOfBounds)
        );
        let mut p = post(1, 100, 5);
        p.market_account = Pubkey::default();
        assert_eq!(
            code(apply_post(&mut m, &p, 10)),
            ours(UnwickedError::ParamOutOfBounds)
        );
        // a price that floors to 0 (1 lot = 1e9 units, 1 quote lot)
        let mut p = post(1, 1, 5);
        p.tick_size = 1;
        p.base_lot_decimals = -9;
        assert_eq!(
            code(apply_post(&mut m, &p, 10)),
            ours(UnwickedError::ParamOutOfBounds)
        );
        assert_eq!(m.count, 0, "nothing created by a refused post");
        apply_post(&mut m, &post(1, 100, 5), 10).unwrap();
        // replay and older prints
        for s in [5, 4, 0] {
            assert_eq!(
                code(apply_post(&mut m, &post(1, 100, s), 11)),
                ours(UnwickedError::MarkStale)
            );
        }
    }

    #[test]
    fn step_bound_only_while_fresh() {
        let mut m = empty();
        apply_post(&mut m, &post(1, 1_000, 1), 1_000).unwrap();
        assert_eq!(
            code(apply_post(
                &mut m,
                &post(1, 1_101, 2),
                1_000 + CACHE_FRESH_SLOTS
            )),
            ours(UnwickedError::ParamStepTooLarge)
        );
        apply_post(&mut m, &post(1, 1_100, 2), 1_000 + CACHE_FRESH_SLOTS).unwrap();
        // posted at 1_150: 151 slots later the bound is off
        apply_post(&mut m, &post(1, 5_000, 3), 1_301).unwrap();
        assert_eq!(m.entries[0].mark_ticks, 5_000);
    }

    #[test]
    fn one_post_per_entry_per_slot() {
        let mut m = empty();
        apply_post(&mut m, &post(1, 1_000, 1), 100).unwrap();
        // the same slot again: refused even inside the bound
        assert_eq!(
            code(apply_post(&mut m, &post(1, 1_050, 2), 100)),
            ours(UnwickedError::ParamStepTooLarge)
        );
        // a second +10% step in the same slot would make +21% in one slot
        apply_post(&mut m, &post(1, 1_100, 2), 101).unwrap();
        assert_eq!(
            code(apply_post(&mut m, &post(1, 1_210, 3), 101)),
            ours(UnwickedError::ParamStepTooLarge)
        );
        assert_eq!(m.entries[0].mark_ticks, 1_100);
        // other entries are independent
        apply_post(&mut m, &post(2, 500, 1), 101).unwrap();
        apply_post(&mut m, &post(1, 1_210, 3), 102).unwrap();
    }

    #[test]
    fn cap_and_static_fields() {
        let mut m = empty();
        for i in 0..MAX_MARKETS as u32 {
            apply_post(&mut m, &post(i, 100, 1), 1).unwrap();
        }
        assert_eq!(
            code(apply_post(&mut m, &post(99, 100, 1), 1)),
            ours(UnwickedError::ParamOutOfBounds)
        );
        // existing entries still take marks
        apply_post(&mut m, &post(11, 105, 2), 2).unwrap();
        let mut p = post(3, 101, 2);
        p.tick_size = 10;
        assert_eq!(
            code(apply_post(&mut m, &p, 2)),
            ours(UnwickedError::ParamOutOfBounds)
        );
        assert_eq!(m.entries[3].tick_size, 100);
    }
}
