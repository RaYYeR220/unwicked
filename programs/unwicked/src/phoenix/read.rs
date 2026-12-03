//! Read-only views of Phoenix state.
//!
//! - The mark comes straight out of the PerpAssetMap at fixed offsets. The
//!   crate's iterator copies every 1,584-byte entry, which costs too much
//!   on-chain. The offsets follow the `repr(C)` layout in
//!   `phoenix-rise-accounts` 0.12; `tests/phoenix_cpi.rs` checks them against
//!   the crate's decoder on a live fixture map.
//! - The hedger's position and equity come from Hawkeye's view instructions,
//!   called by CPI and decoded from return data.

use crate::errors::UnwickedError;
use crate::math::fixed::FP;
use crate::phoenix::cpi::phoenix_program_id;
use anchor_lang::error::ErrorCode;
use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::{get_return_data, invoke};
use phoenix_rise::accounts::PhoenixAccount;
use phoenix_rise_ix::hawkeye::{
    create_hawkeye_view_margin_for_asset_ix, create_hawkeye_view_margin_ix,
    decode_hawkeye_return_data, HawkeyeReturnData, HawkeyeTraderViewAccounts, HAWKEYE_PROGRAM_ID,
};

/// PerpAssetMap header (48 bytes): discriminant, sequence number, asset
/// count, then the short-map header whose first field is `slots_used: u32`.
pub const MAP_HEADER_LEN: usize = 48;
pub const MAP_SLOTS_USED_OFFSET: usize = 32;
pub const MAP_ENTRY_LEN: usize = 1584;
/// Offsets inside one entry, relative to the entry start.
pub const ENTRY_SYMBOL: usize = 0;
/// `oracle_price.mark_price.price` is `TicksAtSlot { slot, ticks }`.
pub const ENTRY_MARK_SLOT: usize = 32;
pub const ENTRY_MARK_TICKS: usize = 40;
/// `static_market_params`: market account, tick size, asset id, lot decimals.
pub const ENTRY_MARKET_ACCOUNT: usize = 920;
pub const ENTRY_TICK_SIZE: usize = 952;
pub const ENTRY_ASSET_ID_LO: usize = 960;
pub const ENTRY_BASE_LOT_DECIMALS: usize = 962;
pub const ENTRY_ASSET_ID_HI: usize = 964;
/// `short_map_metadata.is_tombstoned`.
pub const ENTRY_TOMBSTONED: usize = 1466;
/// Last byte of every slot: 0 = perp, 1 = spot collateral collection.
pub const ENTRY_VARIANT: usize = MAP_ENTRY_LEN - 1;

/// Trader account header (224 bytes).
pub const TRADER_HEADER_LEN: usize = 224;
pub const TRADER_AUTHORITY: usize = 56;
pub const TRADER_PDA_INDEX: usize = 154;
pub const TRADER_SUBACCOUNT_INDEX: usize = 155;

/// Phoenix mark of one market. `price_fp` is USD per unit of the underlying
/// (FP = 1e12); `ticks` is the raw Phoenix price, for order price limits.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct MarkView {
    pub price_fp: u128,
    pub slot: u64,
    pub ticks: u64,
}

/// The hedger's position in one market, from Hawkeye: `base_lots` signed
/// (long > 0), `entry_fp` USD per unit (FP), `upnl_usdc` in micro-USDC.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct PositionView {
    pub base_lots: i64,
    pub entry_fp: u128,
    pub upnl_usdc: i64,
}

/// Raw fields of one live perp entry of the PerpAssetMap.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MapEntry {
    pub symbol: [u8; 16],
    pub mark_slot: u64,
    pub mark_ticks: u64,
    pub market_account: [u8; 32],
    pub tick_size: u64,
    pub asset_id: u32,
    pub base_lot_decimals: i8,
}

fn u64_at(d: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}

fn u16_at(d: &[u8], o: usize) -> u16 {
    u16::from_le_bytes(d[o..o + 2].try_into().unwrap())
}

/// Decode entry `index` of raw PerpAssetMap bytes. A malformed map fails
/// with `AccountDidNotDeserialize`; a slot without a live perp (out of
/// range, tombstoned, spot collection) fails with `MarkStale`, since it has
/// no usable mark.
pub fn parse_map_entry(data: &[u8], index: u32) -> Result<MapEntry> {
    require!(
        data.len() >= MAP_HEADER_LEN && data[..8] == PhoenixAccount::PerpAssetMap.discriminant(),
        ErrorCode::AccountDidNotDeserialize
    );
    let slots_used = u32::from_le_bytes(
        data[MAP_SLOTS_USED_OFFSET..MAP_SLOTS_USED_OFFSET + 4]
            .try_into()
            .unwrap(),
    );
    require!(index < slots_used, UnwickedError::MarkStale);
    let start = MAP_HEADER_LEN + index as usize * MAP_ENTRY_LEN;
    let e = data
        .get(start..start + MAP_ENTRY_LEN)
        .ok_or(ErrorCode::AccountDidNotDeserialize)?;
    require!(
        e[ENTRY_TOMBSTONED] == 0 && e[ENTRY_VARIANT] == 0,
        UnwickedError::MarkStale
    );
    Ok(MapEntry {
        symbol: e[ENTRY_SYMBOL..ENTRY_SYMBOL + 16].try_into().unwrap(),
        mark_slot: u64_at(e, ENTRY_MARK_SLOT),
        mark_ticks: u64_at(e, ENTRY_MARK_TICKS),
        market_account: e[ENTRY_MARKET_ACCOUNT..ENTRY_MARKET_ACCOUNT + 32]
            .try_into()
            .unwrap(),
        tick_size: u64_at(e, ENTRY_TICK_SIZE),
        asset_id: u16_at(e, ENTRY_ASSET_ID_LO) as u32 | (u16_at(e, ENTRY_ASSET_ID_HI) as u32) << 16,
        base_lot_decimals: e[ENTRY_BASE_LOT_DECIMALS] as i8,
    })
}

/// Quote lots per base lot (1 quote lot = 1e-6 USDC, 1 base lot =
/// 10^-decimals units) to USD per unit in FP. A mark in ticks converts with
/// `ticks * tick_size`.
pub fn qlpbl_to_fp(quote_lots_per_base_lot: u128, base_lot_decimals: i8) -> Result<u128> {
    let p = quote_lots_per_base_lot
        .checked_mul(FP / 1_000_000)
        .ok_or(UnwickedError::MathOverflow)?;
    let scale = 10u128
        .checked_pow(base_lot_decimals.unsigned_abs() as u32)
        .ok_or(UnwickedError::MathOverflow)?;
    if base_lot_decimals >= 0 {
        Ok(p.checked_mul(scale).ok_or(UnwickedError::MathOverflow)?)
    } else {
        Ok(p / scale)
    }
}

/// Entry `asset_index` of the Phoenix-owned PerpAssetMap.
pub fn map_entry(perp_asset_map: &AccountInfo, asset_index: u32) -> Result<MapEntry> {
    require_keys_eq!(
        *perp_asset_map.owner,
        phoenix_program_id(),
        ErrorCode::ConstraintOwner
    );
    let data = perp_asset_map.try_borrow_data()?;
    parse_map_entry(&data, asset_index)
}

/// Phoenix mark of entry `asset_index`; `MarkStale` if it is older than
/// `fresh_slots`. price = ticks * tick_size * 10^base_lot_decimals / 1e6 USD.
pub fn read_mark(
    perp_asset_map: &AccountInfo,
    asset_index: u32,
    current_slot: u64,
    fresh_slots: u64,
) -> Result<MarkView> {
    let e = map_entry(perp_asset_map, asset_index)?;
    require!(
        e.mark_ticks > 0 && current_slot.saturating_sub(e.mark_slot) <= fresh_slots,
        UnwickedError::MarkStale
    );
    let qlpbl = (e.mark_ticks as u128)
        .checked_mul(e.tick_size as u128)
        .ok_or(UnwickedError::MathOverflow)?;
    Ok(MarkView {
        price_fp: qlpbl_to_fp(qlpbl, e.base_lot_decimals)?,
        slot: e.mark_slot,
        ticks: e.mark_ticks,
    })
}

/// The account must be a Phoenix trader account of `hedger`, portfolio 0,
/// subaccount `sub`. Phoenix itself refuses foreign accounts for signed
/// actions, and this also pins the subaccount; reads have no signer, so this
/// is what stops a caller from passing someone else's trader account.
pub fn require_hedger_trader(trader_account: &AccountInfo, hedger: &Pubkey, sub: u8) -> Result<()> {
    require_keys_eq!(
        *trader_account.owner,
        phoenix_program_id(),
        ErrorCode::ConstraintOwner
    );
    let d = trader_account.try_borrow_data()?;
    require!(
        d.len() >= TRADER_HEADER_LEN && d[..8] == PhoenixAccount::Trader.discriminant(),
        ErrorCode::AccountDidNotDeserialize
    );
    require!(
        d[TRADER_AUTHORITY..TRADER_AUTHORITY + 32] == hedger.to_bytes()
            && d[TRADER_PDA_INDEX] == 0
            && d[TRADER_SUBACCOUNT_INDEX] == sub,
        UnwickedError::Unauthorized
    );
    Ok(())
}

/// Accounts for a Hawkeye view of one of the hedger's trader accounts.
pub struct HawkeyeView<'a, 'info> {
    pub hawkeye_program: &'a AccountInfo<'info>,
    pub phoenix_program: &'a AccountInfo<'info>,
    pub global_config: &'a AccountInfo<'info>,
    pub perp_asset_map: &'a AccountInfo<'info>,
    pub trader_account: &'a AccountInfo<'info>,
    pub global_trader_index: &'a [AccountInfo<'info>],
    pub active_trader_buffer: &'a [AccountInfo<'info>],
}

impl<'a, 'info> HawkeyeView<'a, 'info> {
    fn ix_accounts(&self) -> HawkeyeTraderViewAccounts {
        HawkeyeTraderViewAccounts {
            phoenix_program_id: self.phoenix_program.key(),
            global_config: self.global_config.key(),
            global_trader_index: self.global_trader_index.iter().map(|a| a.key()).collect(),
            active_trader_buffer: self.active_trader_buffer.iter().map(|a| a.key()).collect(),
            perp_asset_map: self.perp_asset_map.key(),
            trader: self.trader_account.key(),
        }
    }

    fn infos(&self) -> Vec<AccountInfo<'info>> {
        let mut v = Vec::with_capacity(
            5 + self.global_trader_index.len() + self.active_trader_buffer.len(),
        );
        v.push(self.hawkeye_program.clone());
        v.push(self.phoenix_program.clone());
        v.push(self.global_config.clone());
        v.extend(self.global_trader_index.iter().cloned());
        v.extend(self.active_trader_buffer.iter().cloned());
        v.push(self.perp_asset_map.clone());
        v.push(self.trader_account.clone());
        v
    }

    /// Invoke one Hawkeye view and decode its return data.
    fn call(&self, ix: phoenix_rise_ix::types::Instruction) -> Result<HawkeyeReturnData> {
        require_keys_eq!(
            self.hawkeye_program.key(),
            HAWKEYE_PROGRAM_ID,
            ErrorCode::InvalidProgramId
        );
        require_keys_eq!(
            self.phoenix_program.key(),
            phoenix_program_id(),
            ErrorCode::InvalidProgramId
        );
        invoke(&ix.into(), &self.infos())?;
        let (program, data) = get_return_data().ok_or(ErrorCode::AccountDidNotDeserialize)?;
        require_keys_eq!(program, HAWKEYE_PROGRAM_ID, ErrorCode::InvalidProgramId);
        decode_hawkeye_return_data(&data).map_err(|_| error!(ErrorCode::AccountDidNotDeserialize))
    }
}

/// The hedger's position in PerpAssetMap entry `asset_index`
/// (`view_margin_for_asset`, on the entry's asset id). The trader account
/// must be the hedger's subaccount `sub`.
pub fn read_position(
    view: &HawkeyeView,
    hedger: &Pubkey,
    sub: u8,
    asset_index: u32,
) -> Result<PositionView> {
    require_hedger_trader(view.trader_account, hedger, sub)?;
    let e = map_entry(view.perp_asset_map, asset_index)?;
    let ix = create_hawkeye_view_margin_for_asset_ix(view.ix_accounts(), e.asset_id);
    let HawkeyeReturnData::Asset(r) = view.call(ix)? else {
        return err!(ErrorCode::AccountDidNotDeserialize);
    };
    require_eq!(r.asset_id, e.asset_id, ErrorCode::AccountDidNotDeserialize);
    Ok(PositionView {
        base_lots: r.base_lots,
        entry_fp: qlpbl_to_fp(
            r.entry_price_quote_lots_per_base_lot as u128,
            e.base_lot_decimals,
        )?,
        upnl_usdc: r.unrealized_pnl_quote_lots,
    })
}

/// Mark-to-market equity of the hedger's subaccount `sub` in micro-USDC:
/// collateral + unrealized PnL + unsettled funding (`view_margin`), floored
/// at 0. No haircuts: this feeds NAV, not margin.
pub fn read_equity(view: &HawkeyeView, hedger: &Pubkey, sub: u8) -> Result<u64> {
    require_hedger_trader(view.trader_account, hedger, sub)?;
    let ix = create_hawkeye_view_margin_ix(view.ix_accounts());
    let HawkeyeReturnData::Margin(r) = view.call(ix)? else {
        return err!(ErrorCode::AccountDidNotDeserialize);
    };
    let eq = (r.collateral_quote_lots as i128)
        + (r.unrealized_pnl_quote_lots as i128)
        + (r.unsettled_funding_quote_lots as i128);
    Ok(eq.clamp(0, u64::MAX as i128) as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use phoenix_rise::accounts::trader::TraderHeader;

    #[test]
    fn price_conversion() {
        // fixture SOL: tick 10 quote lots, 2 lot decimals: 150_000 ticks = $150
        assert_eq!(qlpbl_to_fp(150_000 * 10, 2).unwrap(), 150 * FP);
        // mainnet SOL: tick 100, 2 decimals: 7_335 ticks = $73.35
        assert_eq!(qlpbl_to_fp(7_335 * 100, 2).unwrap(), 7_335 * FP / 100);
        // negative decimals: 1 lot = 10 units
        assert_eq!(qlpbl_to_fp(1_000_000, -1).unwrap(), FP / 10);
        assert!(qlpbl_to_fp(u128::MAX / 2, 2).is_err());
    }

    #[test]
    fn trader_header_offsets() {
        assert_eq!(core::mem::size_of::<TraderHeader>(), TRADER_HEADER_LEN);
        assert_eq!(
            core::mem::offset_of!(TraderHeader, authority),
            TRADER_AUTHORITY
        );
        assert_eq!(
            core::mem::offset_of!(TraderHeader, trader_pda_index),
            TRADER_PDA_INDEX
        );
        assert_eq!(
            core::mem::offset_of!(TraderHeader, trader_subaccount_index),
            TRADER_SUBACCOUNT_INDEX
        );
    }

    fn map_with_entry(slots_used: u32) -> Vec<u8> {
        let mut d = vec![0u8; MAP_HEADER_LEN + 2 * MAP_ENTRY_LEN];
        d[..8].copy_from_slice(&PhoenixAccount::PerpAssetMap.discriminant());
        d[MAP_SLOTS_USED_OFFSET..MAP_SLOTS_USED_OFFSET + 4]
            .copy_from_slice(&slots_used.to_le_bytes());
        let e = MAP_HEADER_LEN + MAP_ENTRY_LEN;
        d[e..e + 3].copy_from_slice(b"SOL");
        d[e + ENTRY_MARK_SLOT..e + ENTRY_MARK_SLOT + 8].copy_from_slice(&77u64.to_le_bytes());
        d[e + ENTRY_MARK_TICKS..e + ENTRY_MARK_TICKS + 8]
            .copy_from_slice(&150_000u64.to_le_bytes());
        d[e + ENTRY_TICK_SIZE..e + ENTRY_TICK_SIZE + 8].copy_from_slice(&10u64.to_le_bytes());
        d[e + ENTRY_ASSET_ID_LO..e + ENTRY_ASSET_ID_LO + 2].copy_from_slice(&2u16.to_le_bytes());
        d[e + ENTRY_ASSET_ID_HI..e + ENTRY_ASSET_ID_HI + 2].copy_from_slice(&1u16.to_le_bytes());
        d[e + ENTRY_BASE_LOT_DECIMALS] = 2;
        d
    }

    #[test]
    fn parse_entry_fields() {
        let d = map_with_entry(2);
        let e = parse_map_entry(&d, 1).unwrap();
        assert_eq!(&e.symbol[..3], b"SOL");
        assert_eq!((e.mark_slot, e.mark_ticks, e.tick_size), (77, 150_000, 10));
        assert_eq!(e.asset_id, 2 | 1 << 16);
        assert_eq!(e.base_lot_decimals, 2);
    }

    #[test]
    fn parse_entry_rejects_dead_slots() {
        assert!(parse_map_entry(&map_with_entry(1), 1).is_err()); // past slots_used
        let mut d = map_with_entry(2);
        d[MAP_HEADER_LEN + MAP_ENTRY_LEN + ENTRY_TOMBSTONED] = 1;
        assert!(parse_map_entry(&d, 1).is_err());
        let mut d = map_with_entry(2);
        d[MAP_HEADER_LEN + 2 * MAP_ENTRY_LEN - 1] = 1; // spot collection
        assert!(parse_map_entry(&d, 1).is_err());
        let mut d = map_with_entry(2);
        d[0] ^= 1; // not a PerpAssetMap
        assert!(parse_map_entry(&d, 1).is_err());
    }
}
