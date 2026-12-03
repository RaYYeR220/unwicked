use crate::constants::{KIND_EVENT, MAX_STRIKE_SLOTS};
use anchor_lang::error::ErrorCode;
use anchor_lang::prelude::*;
use anchor_lang::Discriminator;

#[derive(
    AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq, InitSpace,
)]
pub struct StrikeSlot {
    pub idx: i16,
    pub used: bool,
    pub long_qty: u64,
    pub short_qty: u64,
}

/// Plain Borsh account (518 bytes + 8 discriminator). Borsh avoids the 16-byte alignment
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
    pub slots: [StrikeSlot; MAX_STRIKE_SLOTS],
    pub net_delta_fp: i128,
    pub liability_usdc: u64,
    pub stress_up_usdc: u64,
    pub stress_down_usdc: u64,
    pub cache_slot: u64,
    pub samples_sum: u128,
    pub sample_count: u8,
    pub last_sample_ts: i64,
    pub settle_price: u128,
    /// The market's strike spacing when the series was created: strikes of
    /// a series never move when the market's spacing changes.
    pub spacing_bps: u16,
    pub bump: u8,
    /// Settlement bucket of the last sample, `(ts - expiry_ts) /
    /// SETTLE_MIN_SAMPLE_GAP_SECS`: one sample per bucket (`ix::settle`).
    /// Kept after `bump` (with the next field) so the earlier field offsets
    /// stay put.
    pub last_sample_bucket: u64,
    /// Phoenix mark slot of the last sample: each sample needs a newer print.
    pub last_sample_mark_slot: u64,
}

impl Series {
    /// The event variance still applies: an event series whose event has not
    /// happened yet (`create_series` keeps `event_ts <= expiry_ts`).
    pub fn event_ahead(&self, now: i64) -> bool {
        self.kind == KIND_EVENT && now < self.event_ts
    }

    /// No open quantity: every strike slot has `long_qty == 0` and
    /// `short_qty == 0`. An empty series owes nothing at any mark, so
    /// `refresh_nav` and `hedge` count it as exactly 0 without a fresh
    /// cache, and it settles without samples (`ix::settle`).
    pub fn is_empty(&self) -> bool {
        self.slots
            .iter()
            .all(|s| s.long_qty == 0 && s.short_qty == 0)
    }
}

/// Byte offsets (discriminator included) of the fields `SeriesCacheView`
/// reads; pinned against Borsh by `cache_view_offsets_match_borsh`.
pub const SERIES_MARKET_OFFSET: usize = 8;
pub const SERIES_NET_DELTA_OFFSET: usize = 418;
pub const SERIES_LIABILITY_OFFSET: usize = 434;
pub const SERIES_STRESS_UP_OFFSET: usize = 442;
pub const SERIES_STRESS_DOWN_OFFSET: usize = 450;
pub const SERIES_CACHE_SLOT_OFFSET: usize = 458;
/// First strike slot, and the Borsh size of one (`idx` i16, `used` bool,
/// `long_qty` u64, `short_qty` u64), with the quantities' offsets in it.
pub const SERIES_SLOTS_OFFSET: usize = 114;
pub const STRIKE_SLOT_LEN: usize = 19;
const SLOT_LONG_QTY_OFFSET: usize = 3;
const SLOT_SHORT_QTY_OFFSET: usize = 11;

/// The cache fields of a `Series`, read in place. `refresh_nav` walks every
/// live series in one transaction; deserializing (and boxing) each whole
/// account would run the 32 KB heap out at ~35 series. `hedge` reads the
/// delta the same way.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SeriesCacheView {
    pub market: Pubkey,
    pub net_delta_fp: i128,
    pub liability_usdc: u64,
    pub stress_up_usdc: u64,
    pub stress_down_usdc: u64,
    pub cache_slot: u64,
    /// `Series::is_empty`, read from the account's own strike slots.
    pub empty: bool,
}

impl SeriesCacheView {
    /// From an account of this program holding a `Series`.
    pub fn load(info: &AccountInfo) -> Result<Self> {
        require_keys_eq!(
            *info.owner,
            crate::ID,
            ErrorCode::AccountOwnedByWrongProgram
        );
        Self::parse(&info.try_borrow_data()?)
    }

    /// From raw account bytes (discriminator + Borsh).
    pub fn parse(d: &[u8]) -> Result<Self> {
        require!(
            d.len() >= 8 + Series::INIT_SPACE,
            ErrorCode::AccountDidNotDeserialize
        );
        require!(
            d.starts_with(Series::DISCRIMINATOR),
            ErrorCode::AccountDiscriminatorMismatch
        );
        let u64_at = |o: usize| u64::from_le_bytes(d[o..o + 8].try_into().unwrap());
        let empty = (0..MAX_STRIKE_SLOTS).all(|i| {
            let o = SERIES_SLOTS_OFFSET + i * STRIKE_SLOT_LEN;
            u64_at(o + SLOT_LONG_QTY_OFFSET) == 0 && u64_at(o + SLOT_SHORT_QTY_OFFSET) == 0
        });
        Ok(Self {
            market: Pubkey::new_from_array(
                d[SERIES_MARKET_OFFSET..SERIES_MARKET_OFFSET + 32]
                    .try_into()
                    .unwrap(),
            ),
            net_delta_fp: i128::from_le_bytes(
                d[SERIES_NET_DELTA_OFFSET..SERIES_NET_DELTA_OFFSET + 16]
                    .try_into()
                    .unwrap(),
            ),
            liability_usdc: u64_at(SERIES_LIABILITY_OFFSET),
            stress_up_usdc: u64_at(SERIES_STRESS_UP_OFFSET),
            stress_down_usdc: u64_at(SERIES_STRESS_DOWN_OFFSET),
            cache_slot: u64_at(SERIES_CACHE_SLOT_OFFSET),
            empty,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn series_size_pinned_and_round_trips_full() {
        assert_eq!(Series::INIT_SPACE, 518);
        let mut slots = [StrikeSlot::default(); MAX_STRIKE_SLOTS];
        for (i, s) in slots.iter_mut().enumerate() {
            *s = StrikeSlot {
                idx: i as i16 - 200,
                used: true,
                long_qty: u64::MAX - i as u64,
                short_qty: u64::MAX / 2 + i as u64,
            };
        }
        let s = Series {
            market: Pubkey::new_unique(),
            expiry_ts: i64::MAX,
            kind: 2,
            label: [0xAB; 24],
            event_ts: i64::MIN,
            event_var_ppm: u64::MAX,
            ref_price: u128::MAX,
            sale_cutoff_secs: 1800,
            status: 2,
            slots,
            net_delta_fp: i128::MIN,
            liability_usdc: u64::MAX,
            stress_up_usdc: u64::MAX,
            stress_down_usdc: u64::MAX,
            cache_slot: u64::MAX,
            samples_sum: u128::MAX,
            sample_count: 255,
            last_sample_ts: i64::MAX,
            settle_price: u128::MAX,
            spacing_bps: u16::MAX,
            bump: 255,
            last_sample_bucket: u64::MAX,
            last_sample_mark_slot: u64::MAX - 1,
        };
        let mut buf = Vec::new();
        s.try_serialize(&mut buf).unwrap();
        assert_eq!(buf.len(), 8 + Series::INIT_SPACE);
        let back = Series::try_deserialize(&mut buf.as_slice()).unwrap();
        let mut buf2 = Vec::new();
        back.try_serialize(&mut buf2).unwrap();
        assert_eq!(buf, buf2);
        assert_eq!(back.slots[15].idx, -185);
        assert_eq!(back.net_delta_fp, i128::MIN);
        assert_eq!(back.ref_price, u128::MAX);
    }

    #[test]
    fn cache_view_offsets_match_borsh() {
        let market = Pubkey::new_unique();
        let s = Series {
            market,
            expiry_ts: 1,
            kind: 1,
            label: [9; 24],
            event_ts: 2,
            event_var_ppm: 3,
            ref_price: 4,
            sale_cutoff_secs: 5,
            status: 1,
            slots: [StrikeSlot {
                idx: -1,
                used: true,
                long_qty: 6,
                short_qty: 7,
            }; MAX_STRIKE_SLOTS],
            net_delta_fp: -0x0123_4567_89AB_CDEF_0011_2233_4455_6677,
            liability_usdc: 0x1111_2222_3333_4444,
            stress_up_usdc: 0x5555_6666_7777_8888,
            stress_down_usdc: 0x9999_AAAA_BBBB_CCCC,
            cache_slot: 0xDDDD_EEEE_FFFF_0001,
            samples_sum: 10,
            sample_count: 11,
            last_sample_ts: 12,
            settle_price: 13,
            spacing_bps: 15,
            bump: 14,
            last_sample_bucket: 16,
            last_sample_mark_slot: 17,
        };
        let mut buf = Vec::new();
        s.try_serialize(&mut buf).unwrap();
        let v = SeriesCacheView::parse(&buf).unwrap();
        assert_eq!(
            v,
            SeriesCacheView {
                market,
                net_delta_fp: s.net_delta_fp,
                liability_usdc: s.liability_usdc,
                stress_up_usdc: s.stress_up_usdc,
                stress_down_usdc: s.stress_down_usdc,
                cache_slot: s.cache_slot,
                empty: false,
            }
        );
        assert_eq!(
            SERIES_SLOTS_OFFSET + MAX_STRIKE_SLOTS * STRIKE_SLOT_LEN,
            SERIES_NET_DELTA_OFFSET
        );
        // another account type, or a short buffer, is refused
        let mut other = buf.clone();
        other[0] ^= 1;
        assert!(SeriesCacheView::parse(&other).is_err());
        assert!(SeriesCacheView::parse(&buf[..buf.len() - 1]).is_err());
    }

    #[test]
    fn emptiness_reads_every_slot_quantity() {
        let base = Series {
            market: Pubkey::new_unique(),
            expiry_ts: 1,
            kind: 0,
            label: [0; 24],
            event_ts: 0,
            event_var_ppm: 0,
            ref_price: 4,
            sale_cutoff_secs: 5,
            status: 0,
            // used slots and indices alone don't make a series non-empty
            slots: [StrikeSlot {
                idx: -7,
                used: true,
                long_qty: 0,
                short_qty: 0,
            }; MAX_STRIKE_SLOTS],
            net_delta_fp: -9,
            liability_usdc: 8,
            stress_up_usdc: 7,
            stress_down_usdc: 6,
            cache_slot: 5,
            samples_sum: 0,
            sample_count: 0,
            last_sample_ts: 0,
            settle_price: 0,
            spacing_bps: 50,
            bump: 1,
            last_sample_bucket: 0,
            last_sample_mark_slot: 0,
        };
        let view = |s: &Series| {
            let mut buf = Vec::new();
            s.try_serialize(&mut buf).unwrap();
            SeriesCacheView::parse(&buf).unwrap().empty
        };
        assert!(base.is_empty() && view(&base));
        // one unit on either side of any slot, the first or the last
        for i in [0, 7, MAX_STRIKE_SLOTS - 1] {
            for long in [true, false] {
                let mut s = base.clone();
                if long {
                    s.slots[i].long_qty = 1;
                } else {
                    s.slots[i].short_qty = 1;
                }
                assert!(!s.is_empty() && !view(&s), "slot {i} long {long}");
                // the highest byte of the quantity counts too
                let mut s = base.clone();
                if long {
                    s.slots[i].long_qty = 1 << 63;
                } else {
                    s.slots[i].short_qty = 1 << 63;
                }
                assert!(!s.is_empty() && !view(&s), "slot {i} long {long} high");
            }
        }
    }
}
