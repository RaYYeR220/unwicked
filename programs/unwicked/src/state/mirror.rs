//! Devnet build only: `MarkMirror`, the program's copy of Phoenix marks.
//!
//! Phoenix has no devnet. The keeper reads the PerpAssetMap entries of our
//! markets on mainnet and posts them here (`post_marks`, `ix::mirror`);
//! `crate::marks` reads them back in the shape `phoenix::read` returns.
//!
//! One account at PDA `[b"marks"]` (`MARK_MIRROR_ID`). Borsh, fixed size:
//!
//! | offset | field |
//! | --- | --- |
//! | 0 | discriminator (8) |
//! | 8 | `relayer`: the only signer of `post_marks` (32) |
//! | 40 | `bump` (1) |
//! | 41 | `count`: entries in use, `entries[..count]` (1) |
//! | 42 | `entries`: `MAX_MARKETS` x `MirrorEntry` (89 each) |
//!
//! `MirrorEntry` (89 bytes): `asset_index` u32 @0, `symbol` [u8; 16] @4,
//! `market_account` @20, `tick_size` u64 @52, `asset_id` u32 @60,
//! `base_lot_decimals` i8 @64, `mark_ticks` u64 @65, `source_slot` u64 @73,
//! `posted_slot` u64 @81. Mark reads find the entry by `asset_index` and
//! decode it in place (`MarkMirror::entry_of`); `refresh_nav` reads one
//! per active market, and a whole-account decode each time would cost
//! twelve times the bytes.

use crate::constants::MAX_MARKETS;
use crate::errors::UnwickedError;
use anchor_lang::error::ErrorCode;
use anchor_lang::prelude::*;
use anchor_lang::Discriminator;

pub const MARKS_SEED: &[u8] = b"marks";
/// The MarkMirror PDA, `[MARKS_SEED]` under the program id (bump 255),
/// pinned by `mirror_id_is_the_pda`. Mark reads check accounts against it.
pub const MARK_MIRROR_ID: Pubkey = pubkey!("GPdQ9hJMZGmTz6qoYGhHWFF8DRwpiqZiMp9dPGBzvZyM");
/// Largest move of a mark between two posts (bps of the stored mark) while
/// the stored one is fresh, i.e. posted within `CACHE_FRESH_SLOTS` devnet
/// slots; after a longer gap the next post re-anchors freely.
pub const MIRROR_MAX_STEP_BPS: u64 = 1_000;

/// Byte offsets (discriminator included), pinned against Borsh by
/// `offsets_match_borsh`.
pub const MIRROR_COUNT_OFFSET: usize = 41;
pub const MIRROR_ENTRIES_OFFSET: usize = 42;
pub const MIRROR_ENTRY_LEN: usize = 89;

/// One mirrored PerpAssetMap entry. The static fields are set when the
/// entry is created and never change; the mark fields change with every
/// post.
#[derive(
    AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq, InitSpace,
)]
pub struct MirrorEntry {
    /// Slot index of the market in Phoenix's mainnet PerpAssetMap, the
    /// `Market.asset_index` that finds it.
    pub asset_index: u32,
    pub symbol: [u8; 16],
    /// Phoenix market account (`Market.phoenix_market` must equal it).
    pub market_account: Pubkey,
    /// Quote lots per base lot per tick.
    pub tick_size: u64,
    pub asset_id: u32,
    pub base_lot_decimals: i8,
    pub mark_ticks: u64,
    /// Mainnet slot of the Phoenix mark; each post must carry a later one.
    pub source_slot: u64,
    /// Devnet slot of the post that wrote the mark: the mark's slot for
    /// every freshness rule.
    pub posted_slot: u64,
}

/// One entry of a `post_marks` call: the PerpAssetMap fields of one market
/// as read on mainnet. The static fields must match the stored entry, or
/// create it.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct MarkPost {
    pub asset_index: u32,
    pub symbol: [u8; 16],
    pub market_account: Pubkey,
    pub tick_size: u64,
    pub asset_id: u32,
    pub base_lot_decimals: i8,
    pub mark_ticks: u64,
    pub source_slot: u64,
}

impl MirrorEntry {
    /// A new entry with `p`'s static fields and no mark yet.
    pub fn created(p: &MarkPost) -> Self {
        Self {
            asset_index: p.asset_index,
            symbol: p.symbol,
            market_account: p.market_account,
            tick_size: p.tick_size,
            asset_id: p.asset_id,
            base_lot_decimals: p.base_lot_decimals,
            mark_ticks: 0,
            source_slot: 0,
            posted_slot: 0,
        }
    }

    /// `p` carries this entry's static fields.
    pub fn same_static(&self, p: &MarkPost) -> bool {
        self.asset_index == p.asset_index
            && self.symbol == p.symbol
            && self.market_account == p.market_account
            && self.tick_size == p.tick_size
            && self.asset_id == p.asset_id
            && self.base_lot_decimals == p.base_lot_decimals
    }
}

#[account]
#[derive(InitSpace)]
pub struct MarkMirror {
    pub relayer: Pubkey,
    pub bump: u8,
    pub count: u8,
    pub entries: [MirrorEntry; MAX_MARKETS],
}

impl MarkMirror {
    /// The entry of `asset_index`, decoded in place from raw account bytes
    /// (discriminator + Borsh). No entry for it: `MarkStale`, as Phoenix's
    /// map answers for a slot without a live perp.
    pub fn entry_of(data: &[u8], asset_index: u32) -> Result<MirrorEntry> {
        require!(
            data.len() >= 8 + MarkMirror::INIT_SPACE,
            ErrorCode::AccountDidNotDeserialize
        );
        require!(
            data.starts_with(MarkMirror::DISCRIMINATOR),
            ErrorCode::AccountDiscriminatorMismatch
        );
        let count = (data[MIRROR_COUNT_OFFSET] as usize).min(MAX_MARKETS);
        let want = asset_index.to_le_bytes();
        for i in 0..count {
            let o = MIRROR_ENTRIES_OFFSET + i * MIRROR_ENTRY_LEN;
            if data[o..o + 4] == want {
                return MirrorEntry::deserialize(&mut &data[o..o + MIRROR_ENTRY_LEN])
                    .map_err(|_| error!(ErrorCode::AccountDidNotDeserialize));
            }
        }
        err!(UnwickedError::MarkStale)
    }
}

/// `|new - old| <= old * MIRROR_MAX_STEP_BPS / 1e4`, in ticks (one entry's
/// tick size never changes, so ticks move like the price).
pub fn within_step(old_ticks: u64, new_ticks: u64) -> bool {
    let diff = old_ticks.abs_diff(new_ticks) as u128;
    diff * crate::constants::BPS as u128 <= old_ticks as u128 * MIRROR_MAX_STEP_BPS as u128
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(i: u32) -> MirrorEntry {
        MirrorEntry {
            asset_index: 1_000 + i,
            symbol: [b'A' + i as u8; 16],
            market_account: Pubkey::new_unique(),
            tick_size: 0x0102_0304_0506_0708 + i as u64,
            asset_id: 0x0A0B_0C0D + i,
            base_lot_decimals: -3 + i as i8,
            mark_ticks: 0x1111_2222_3333_4444 + i as u64,
            source_slot: 0x5555_6666_7777_8888 + i as u64,
            posted_slot: 0x9999_AAAA_BBBB_CCCC + i as u64,
        }
    }

    fn mirror(count: u8) -> MarkMirror {
        let mut entries = [MirrorEntry::default(); MAX_MARKETS];
        for (i, e) in entries.iter_mut().enumerate() {
            *e = entry(i as u32);
        }
        MarkMirror {
            relayer: Pubkey::new_unique(),
            bump: 255,
            count,
            entries,
        }
    }

    fn bytes(m: &MarkMirror) -> Vec<u8> {
        let mut buf = Vec::new();
        m.try_serialize(&mut buf).unwrap();
        buf
    }

    #[test]
    fn mirror_id_is_the_pda() {
        let (pda, bump) = Pubkey::find_program_address(&[MARKS_SEED], &crate::ID);
        assert_eq!(pda, MARK_MIRROR_ID);
        assert_eq!(bump, 255);
    }

    #[test]
    fn offsets_match_borsh() {
        assert_eq!(MirrorEntry::INIT_SPACE, MIRROR_ENTRY_LEN);
        assert_eq!(
            MarkMirror::INIT_SPACE,
            MIRROR_ENTRIES_OFFSET - 8 + MAX_MARKETS * MIRROR_ENTRY_LEN
        );
        let m = mirror(MAX_MARKETS as u8);
        let buf = bytes(&m);
        assert_eq!(buf.len(), 8 + MarkMirror::INIT_SPACE);
        assert_eq!(buf[MIRROR_COUNT_OFFSET], MAX_MARKETS as u8);
        for (i, e) in m.entries.iter().enumerate() {
            let o = MIRROR_ENTRIES_OFFSET + i * MIRROR_ENTRY_LEN;
            assert_eq!(buf[o..o + 4], e.asset_index.to_le_bytes());
            assert_eq!(buf[o + 20..o + 52], e.market_account.to_bytes());
            assert_eq!(buf[o + 65..o + 73], e.mark_ticks.to_le_bytes());
            assert_eq!(buf[o + 81..o + 89], e.posted_slot.to_le_bytes());
            assert_eq!(MarkMirror::entry_of(&buf, e.asset_index).unwrap(), *e);
        }
    }

    #[test]
    fn entry_of_reads_only_entries_in_use() {
        let m = mirror(3);
        let buf = bytes(&m);
        assert_eq!(MarkMirror::entry_of(&buf, 1_002).unwrap(), m.entries[2]);
        // past `count`, or never posted: no mark
        let stale = |r: Result<MirrorEntry>| match r {
            Err(Error::AnchorError(e)) => {
                assert_eq!(e.error_code_number, 6000 + UnwickedError::MarkStale as u32)
            }
            other => panic!("expected MarkStale, got {other:?}"),
        };
        stale(MarkMirror::entry_of(&buf, 1_003));
        stale(MarkMirror::entry_of(&buf, 7));
        // another account type, or a short buffer, is refused
        let mut other = buf.clone();
        other[0] ^= 1;
        assert!(MarkMirror::entry_of(&other, 1_000).is_err());
        assert!(MarkMirror::entry_of(&buf[..buf.len() - 1], 1_000).is_err());
    }

    #[test]
    fn step_bound_is_ten_percent_of_the_stored_mark() {
        assert!(within_step(150_000, 165_000));
        assert!(!within_step(150_000, 165_001));
        assert!(within_step(150_000, 135_000));
        assert!(!within_step(150_000, 134_999));
        assert!(within_step(7, 7));
        // a 1-tick mark can't move by a whole tick
        assert!(!within_step(1, 2));
        assert!(within_step(u64::MAX, u64::MAX - u64::MAX / 10));
        assert!(!within_step(u64::MAX / 2, u64::MAX));
    }

    #[test]
    fn static_fields_compare_in_full() {
        let e = entry(0);
        let p = MarkPost {
            asset_index: e.asset_index,
            symbol: e.symbol,
            market_account: e.market_account,
            tick_size: e.tick_size,
            asset_id: e.asset_id,
            base_lot_decimals: e.base_lot_decimals,
            mark_ticks: 1,
            source_slot: 1,
        };
        assert!(e.same_static(&p));
        let created = MirrorEntry::created(&p);
        assert!(created.same_static(&p));
        assert_eq!(
            (created.mark_ticks, created.source_slot, created.posted_slot),
            (0, 0, 0)
        );
        let edits: [fn(&mut MarkPost); 5] = [
            |p| p.symbol[0] ^= 1,
            |p| p.market_account = Pubkey::new_unique(),
            |p| p.tick_size += 1,
            |p| p.asset_id += 1,
            |p| p.base_lot_decimals += 1,
        ];
        for edit in edits {
            let mut q = p;
            edit(&mut q);
            assert!(!e.same_static(&q));
        }
    }
}
