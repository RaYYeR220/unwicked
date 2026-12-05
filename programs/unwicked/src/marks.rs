//! The mark source of this build. Every instruction that prices off the
//! mark (`create_series`, `update_series`, `buy`, `close`, `record_sample`,
//! and the devnet `refresh_nav`) reads it through these three names:
//! `MarkSource::load(global_config)`, then `read_mark` or `read_mark_entry`
//! with the `perp_asset_map` account, the market's `phoenix_market` and
//! `asset_index`, the clock slot and `mark_fresh_slots`.
//!
//! - Mainnet build (default features): Phoenix's PerpAssetMap. These are
//!   `phoenix::read`'s `PhoenixKeys`, `read_mark` and `read_mark_entry`.
//! - Devnet build (`devnet` feature): the program's `MarkMirror`
//!   (`state::mirror`), which the keeper fills from Phoenix mainnet. Both
//!   account slots must be the mirror (address and owner). The entry is the
//!   one with the market's `asset_index` and must name `expected_market` as
//!   its Phoenix market (`ConstraintAddress`); no entry is `MarkStale`. The
//!   returned `MarkView` and `MapEntry` carry the devnet slot of the post as
//!   the mark slot, so the mark window, cache and NAV freshness and the
//!   settlement sampling rules all apply unchanged.
//!
//! `hedge`, `sync_hedge` and the mainnet `refresh_nav` read Phoenix itself
//! (positions, equity); none of that runs in the devnet build.

#[cfg(not(feature = "devnet"))]
pub use crate::phoenix::read::{read_mark, read_mark_entry, PhoenixKeys as MarkSource};

#[cfg(feature = "devnet")]
pub use mirror::{read_mark, read_mark_entry, MarkSource};

#[cfg(feature = "devnet")]
mod mirror {
    use crate::errors::UnwickedError;
    use crate::phoenix::read::{qlpbl_to_fp, MapEntry, MarkView};
    use crate::state::mirror::{MarkMirror, MARK_MIRROR_ID};
    use anchor_lang::error::ErrorCode;
    use anchor_lang::prelude::*;

    /// Proof that the `global_config` slot held the mirror. Built only by
    /// `load`.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub struct MarkSource(());

    impl MarkSource {
        pub fn load(global_config: &AccountInfo) -> Result<Self> {
            require_mirror(global_config)?;
            Ok(Self(()))
        }
    }

    fn require_mirror(info: &AccountInfo) -> Result<()> {
        require_keys_eq!(info.key(), MARK_MIRROR_ID, ErrorCode::ConstraintAddress);
        require_keys_eq!(*info.owner, crate::ID, ErrorCode::ConstraintOwner);
        Ok(())
    }

    /// The mirrored mark of `expected_market` (entry `asset_index`);
    /// `MarkStale` if it was posted more than `fresh_slots` devnet slots
    /// ago.
    pub fn read_mark(
        source: &MarkSource,
        perp_asset_map: &AccountInfo,
        expected_market: &Pubkey,
        asset_index: u32,
        current_slot: u64,
        fresh_slots: u64,
    ) -> Result<MarkView> {
        read_mark_entry(
            source,
            perp_asset_map,
            expected_market,
            asset_index,
            current_slot,
            fresh_slots,
        )
        .map(|(mark, _)| mark)
    }

    /// `read_mark` plus the entry in `phoenix::read`'s shape, `mark_slot`
    /// being the devnet slot of the post.
    pub fn read_mark_entry(
        _source: &MarkSource,
        perp_asset_map: &AccountInfo,
        expected_market: &Pubkey,
        asset_index: u32,
        current_slot: u64,
        fresh_slots: u64,
    ) -> Result<(MarkView, MapEntry)> {
        require_mirror(perp_asset_map)?;
        let m = MarkMirror::entry_of(&perp_asset_map.try_borrow_data()?, asset_index)?;
        require_keys_eq!(
            m.market_account,
            *expected_market,
            ErrorCode::ConstraintAddress
        );
        require!(
            m.mark_ticks > 0 && current_slot.saturating_sub(m.posted_slot) <= fresh_slots,
            UnwickedError::MarkStale
        );
        let e = MapEntry {
            symbol: m.symbol,
            mark_slot: m.posted_slot,
            mark_ticks: m.mark_ticks,
            market_account: m.market_account.to_bytes(),
            tick_size: m.tick_size,
            asset_id: m.asset_id,
            base_lot_decimals: m.base_lot_decimals,
        };
        let mark = MarkView {
            price_fp: qlpbl_to_fp(e.quote_lots_per_base_lot()?, e.base_lot_decimals)?,
            slot: e.mark_slot,
            ticks: e.mark_ticks,
        };
        Ok((mark, e))
    }
}
