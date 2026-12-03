use crate::constants::MAX_STRIKE_SLOTS;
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

/// Plain Borsh account (500 bytes + 8 discriminator). Borsh avoids the 16-byte alignment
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
    pub bump: u8,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn series_size_pinned_and_round_trips_full() {
        assert_eq!(Series::INIT_SPACE, 500);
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
            bump: 255,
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
}
