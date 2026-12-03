//! Read-only views of Phoenix state.
//!
//! - Every Phoenix account a caller passes is pinned. The global config sits
//!   at Phoenix's fixed address; the PerpAssetMap, trader-index tail, global
//!   vault, collateral mint and withdraw queue must match the keys stored in
//!   it (`PhoenixKeys`). Trader accounts must belong to the hedger PDA.
//! - The mark comes straight out of the PerpAssetMap at fixed offsets. The
//!   crate's iterator copies every 1,584-byte entry, which costs too much
//!   on-chain. The offsets follow the `repr(C)` layout in
//!   `phoenix-rise-accounts` 0.12; `tests/phoenix_cpi.rs` checks them against
//!   the crate's decoders on the live fixture accounts.
//! - The hedger's position and equity come from Hawkeye's view instructions,
//!   called by CPI and decoded from return data.

use crate::constants::HEDGER_SEED;
use crate::errors::UnwickedError;
use crate::math::fixed::FP;
use anchor_lang::error::ErrorCode;
use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::{get_return_data, invoke};
use phoenix_rise::accounts::PhoenixAccount;
use phoenix_rise_ix::hawkeye::{
    create_hawkeye_view_margin_for_asset_ix, create_hawkeye_view_margin_ix,
    decode_hawkeye_return_data, HawkeyeReturnData, HawkeyeTraderViewAccounts, HAWKEYE_PROGRAM_ID,
    HAWKEYE_RETURN_VERSION,
};

/// Phoenix program id as exposed by the instruction crate.
pub fn phoenix_program_id() -> Pubkey {
    Pubkey::new_from_array(phoenix_rise_ix::constants::phoenix_program_id().to_bytes())
}

/// Phoenix global configuration address (a fixed PDA, same on localnet).
pub fn phoenix_global_config_id() -> Pubkey {
    Pubkey::new_from_array(phoenix_rise_ix::constants::phoenix_global_configuration().to_bytes())
}

/// The hedger PDA for `bump`, refused if `bump` doesn't derive it.
pub fn hedger_address(bump: u8) -> Result<Pubkey> {
    Pubkey::create_program_address(&[HEDGER_SEED, &[bump]], &crate::ID)
        .map_err(|_| error!(ErrorCode::ConstraintSeeds))
}

/// GlobalConfig prefix (1,120 bytes): the exchange-wide account keys.
pub const GC_LEN: usize = 1120;
pub const GC_COLLATERAL_MINT: usize = 296;
pub const GC_GLOBAL_VAULT: usize = 328;
pub const GC_PERP_ASSET_MAP: usize = 360;
pub const GC_GTI_HEADER: usize = 392;
pub const GC_ATB_HEADER: usize = 424;
pub const GC_WITHDRAW_QUEUE: usize = 472;
/// Multi-arena header (48 bytes) + superblock: `num_arenas` u16 counts the
/// accounts of the group, header included.
pub const ARENA_PREFIX_LEN: usize = 80;
pub const ARENA_NUM_ARENAS: usize = 52;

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

/// WithdrawQueueHeader (120 bytes): `total_queued_amount` (quote lots)
/// after the discriminant, sequence number and withdraw throttle.
pub const WQ_HEADER_LEN: usize = 120;
pub const WQ_TOTAL_QUEUED: usize = 56;

/// Trader account header (224 bytes).
pub const TRADER_HEADER_LEN: usize = 224;
pub const TRADER_AUTHORITY: usize = 56;
pub const TRADER_PDA_INDEX: usize = 154;
pub const TRADER_SUBACCOUNT_INDEX: usize = 155;

fn key_at(d: &[u8], o: usize) -> Pubkey {
    Pubkey::new_from_array(d[o..o + 32].try_into().unwrap())
}

fn u64_at(d: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}

fn u16_at(d: &[u8], o: usize) -> u16 {
    u16::from_le_bytes(d[o..o + 2].try_into().unwrap())
}

/// Exchange-wide Phoenix addresses, read from the global config. The only
/// constructor validates the config account, so holding a `PhoenixKeys`
/// means the keys are Phoenix's own.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PhoenixKeys {
    perp_asset_map: Pubkey,
    gti_header: Pubkey,
    atb_header: Pubkey,
    global_vault: Pubkey,
    collateral_mint: Pubkey,
    withdraw_queue: Pubkey,
}

impl PhoenixKeys {
    /// From Phoenix's global config account (fixed address, Phoenix-owned).
    pub fn load(global_config: &AccountInfo) -> Result<Self> {
        require_keys_eq!(
            global_config.key(),
            phoenix_global_config_id(),
            ErrorCode::ConstraintAddress
        );
        require_keys_eq!(
            *global_config.owner,
            phoenix_program_id(),
            ErrorCode::ConstraintOwner
        );
        Self::parse(&global_config.try_borrow_data()?)
    }

    /// From raw global config bytes (no address/owner check).
    pub fn parse(d: &[u8]) -> Result<Self> {
        require!(
            d.len() >= GC_LEN && d[..8] == PhoenixAccount::GlobalConfiguration.discriminant(),
            ErrorCode::AccountDidNotDeserialize
        );
        Ok(Self {
            perp_asset_map: key_at(d, GC_PERP_ASSET_MAP),
            gti_header: key_at(d, GC_GTI_HEADER),
            atb_header: key_at(d, GC_ATB_HEADER),
            global_vault: key_at(d, GC_GLOBAL_VAULT),
            collateral_mint: key_at(d, GC_COLLATERAL_MINT),
            withdraw_queue: key_at(d, GC_WITHDRAW_QUEUE),
        })
    }

    pub fn perp_asset_map(&self) -> Pubkey {
        self.perp_asset_map
    }
    pub fn gti_header(&self) -> Pubkey {
        self.gti_header
    }
    pub fn atb_header(&self) -> Pubkey {
        self.atb_header
    }
    pub fn global_vault(&self) -> Pubkey {
        self.global_vault
    }
    pub fn collateral_mint(&self) -> Pubkey {
        self.collateral_mint
    }
    pub fn withdraw_queue(&self) -> Pubkey {
        self.withdraw_queue
    }

    /// The PerpAssetMap account must be the exchange's.
    pub fn require_map(&self, perp_asset_map: &AccountInfo) -> Result<()> {
        require_keys_eq!(
            perp_asset_map.key(),
            self.perp_asset_map,
            ErrorCode::ConstraintAddress
        );
        Ok(())
    }
}

/// One multi-arena group (header + overflow arenas): the header must be
/// `header_key`, the group exactly `num_arenas` accounts long, arena `i >= 1`
/// at Phoenix's PDA `[seed, i as u16 LE]`. Returns (group, rest).
fn arena_group<'a, 'info>(
    accounts: &'a [AccountInfo<'info>],
    header_key: &Pubkey,
    header_kind: PhoenixAccount,
    seed: &[u8],
) -> Result<(&'a [AccountInfo<'info>], &'a [AccountInfo<'info>])> {
    let header = accounts.first().ok_or(ErrorCode::AccountNotEnoughKeys)?;
    require_keys_eq!(header.key(), *header_key, ErrorCode::ConstraintAddress);
    require_keys_eq!(
        *header.owner,
        phoenix_program_id(),
        ErrorCode::ConstraintOwner
    );
    let n = {
        let d = header.try_borrow_data()?;
        require!(
            d.len() >= ARENA_PREFIX_LEN && d[..8] == header_kind.discriminant(),
            ErrorCode::AccountDidNotDeserialize
        );
        u16_at(&d, ARENA_NUM_ARENAS) as usize
    };
    require!(
        n >= 1 && accounts.len() >= n,
        ErrorCode::AccountNotEnoughKeys
    );
    let program = phoenix_program_id();
    for (i, arena) in accounts[1..n].iter().enumerate() {
        let index = (i + 1) as u16;
        let (pda, _) = Pubkey::find_program_address(&[seed, &index.to_le_bytes()], &program);
        require_keys_eq!(arena.key(), pda, ErrorCode::ConstraintSeeds);
        require_keys_eq!(*arena.owner, program, ErrorCode::ConstraintOwner);
    }
    Ok(accounts.split_at(n))
}

/// Phoenix's global trader index and active trader buffer account groups,
/// each validated against the global config (see `arena_group`).
#[derive(Clone, Copy)]
pub struct TraderTail<'a, 'info> {
    global_trader_index: &'a [AccountInfo<'info>],
    active_trader_buffer: &'a [AccountInfo<'info>],
}

impl<'a, 'info> TraderTail<'a, 'info> {
    /// Take the GTI group then the ATB group from the front of `accounts`;
    /// returns the tail and whatever follows it.
    pub fn load(
        keys: &PhoenixKeys,
        accounts: &'a [AccountInfo<'info>],
    ) -> Result<(Self, &'a [AccountInfo<'info>])> {
        let (gti, rest) = arena_group(
            accounts,
            &keys.gti_header,
            PhoenixAccount::GlobalTraderIndexHeader,
            b"global_trader_index",
        )?;
        let (atb, rest) = arena_group(
            rest,
            &keys.atb_header,
            PhoenixAccount::ActiveTraderBufferHeader,
            b"active_trader_buffer",
        )?;
        Ok((
            Self {
                global_trader_index: gti,
                active_trader_buffer: atb,
            },
            rest,
        ))
    }

    pub fn global_trader_index(&self) -> &'a [AccountInfo<'info>] {
        self.global_trader_index
    }

    pub fn active_trader_buffer(&self) -> &'a [AccountInfo<'info>] {
        self.active_trader_buffer
    }

    pub(crate) fn gti_keys(&self) -> Vec<Pubkey> {
        self.global_trader_index.iter().map(|a| a.key()).collect()
    }

    pub(crate) fn atb_keys(&self) -> Vec<Pubkey> {
        self.active_trader_buffer.iter().map(|a| a.key()).collect()
    }

    pub(crate) fn extend_infos(&self, v: &mut Vec<AccountInfo<'info>>) {
        v.extend(self.global_trader_index.iter().cloned());
        v.extend(self.active_trader_buffer.iter().cloned());
    }

    pub(crate) fn len(&self) -> usize {
        self.global_trader_index.len() + self.active_trader_buffer.len()
    }
}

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

/// Entry `asset_index` of the exchange's PerpAssetMap, which must be the
/// entry of `expected_market` (our `Market.phoenix_market`).
pub fn market_entry(
    keys: &PhoenixKeys,
    perp_asset_map: &AccountInfo,
    expected_market: &Pubkey,
    asset_index: u32,
) -> Result<MapEntry> {
    keys.require_map(perp_asset_map)?;
    require_keys_eq!(
        *perp_asset_map.owner,
        phoenix_program_id(),
        ErrorCode::ConstraintOwner
    );
    let e = parse_map_entry(&perp_asset_map.try_borrow_data()?, asset_index)?;
    require!(
        e.market_account == expected_market.to_bytes(),
        ErrorCode::ConstraintAddress
    );
    Ok(e)
}

/// Phoenix mark of `expected_market` (PerpAssetMap entry `asset_index`);
/// `MarkStale` if it is older than `fresh_slots`.
/// price = ticks * tick_size * 10^base_lot_decimals / 1e6 USD.
pub fn read_mark(
    keys: &PhoenixKeys,
    perp_asset_map: &AccountInfo,
    expected_market: &Pubkey,
    asset_index: u32,
    current_slot: u64,
    fresh_slots: u64,
) -> Result<MarkView> {
    read_mark_entry(
        keys,
        perp_asset_map,
        expected_market,
        asset_index,
        current_slot,
        fresh_slots,
    )
    .map(|(mark, _)| mark)
}

/// `read_mark` plus the entry it came from, for callers that also need the
/// value of one base lot (`MapEntry::quote_lots_per_base_lot`).
pub fn read_mark_entry(
    keys: &PhoenixKeys,
    perp_asset_map: &AccountInfo,
    expected_market: &Pubkey,
    asset_index: u32,
    current_slot: u64,
    fresh_slots: u64,
) -> Result<(MarkView, MapEntry)> {
    let e = market_entry(keys, perp_asset_map, expected_market, asset_index)?;
    require!(
        e.mark_ticks > 0 && current_slot.saturating_sub(e.mark_slot) <= fresh_slots,
        UnwickedError::MarkStale
    );
    let mark = MarkView {
        price_fp: qlpbl_to_fp(e.quote_lots_per_base_lot()?, e.base_lot_decimals)?,
        slot: e.mark_slot,
        ticks: e.mark_ticks,
    };
    Ok((mark, e))
}

impl MapEntry {
    /// The mark in quote lots per base lot, i.e. the micro-USDC value of one
    /// base lot: `mark_ticks * tick_size`.
    pub fn quote_lots_per_base_lot(&self) -> Result<u128> {
        Ok((self.mark_ticks as u128)
            .checked_mul(self.tick_size as u128)
            .ok_or(UnwickedError::MathOverflow)?)
    }
}

/// Withdrawals waiting in Phoenix's withdraw queue, all traders together
/// (micro-USDC). The queue must be the one in the global config.
pub fn read_queued_total(keys: &PhoenixKeys, withdraw_queue: &AccountInfo) -> Result<u64> {
    require_keys_eq!(
        withdraw_queue.key(),
        keys.withdraw_queue,
        ErrorCode::ConstraintAddress
    );
    require_keys_eq!(
        *withdraw_queue.owner,
        phoenix_program_id(),
        ErrorCode::ConstraintOwner
    );
    let d = withdraw_queue.try_borrow_data()?;
    require!(
        d.len() >= WQ_HEADER_LEN && d[..8] == PhoenixAccount::WithdrawQueueHeader.discriminant(),
        ErrorCode::AccountDidNotDeserialize
    );
    Ok(u64_at(&d, WQ_TOTAL_QUEUED))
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

/// A validated Hawkeye view of the hedger's subaccount `sub`. Built only by
/// `new`, which pins every account passed to Hawkeye.
pub struct HawkeyeView<'a, 'info> {
    hawkeye_program: &'a AccountInfo<'info>,
    phoenix_program: &'a AccountInfo<'info>,
    global_config: &'a AccountInfo<'info>,
    perp_asset_map: &'a AccountInfo<'info>,
    trader_account: &'a AccountInfo<'info>,
    tail: TraderTail<'a, 'info>,
    keys: PhoenixKeys,
}

impl<'a, 'info> HawkeyeView<'a, 'info> {
    /// Program ids, global config, PerpAssetMap and GTI/ATB groups pinned;
    /// `trader_account` must be the hedger's (`hedger_bump`) subaccount
    /// `sub`. `remaining` starts with the GTI/ATB groups; returns what follows.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        hawkeye_program: &'a AccountInfo<'info>,
        phoenix_program: &'a AccountInfo<'info>,
        global_config: &'a AccountInfo<'info>,
        perp_asset_map: &'a AccountInfo<'info>,
        trader_account: &'a AccountInfo<'info>,
        hedger_bump: u8,
        sub: u8,
        remaining: &'a [AccountInfo<'info>],
    ) -> Result<(Self, &'a [AccountInfo<'info>])> {
        require_keys_eq!(
            hawkeye_program.key(),
            HAWKEYE_PROGRAM_ID,
            ErrorCode::InvalidProgramId
        );
        require_keys_eq!(
            phoenix_program.key(),
            phoenix_program_id(),
            ErrorCode::InvalidProgramId
        );
        let keys = PhoenixKeys::load(global_config)?;
        keys.require_map(perp_asset_map)?;
        require_hedger_trader(trader_account, &hedger_address(hedger_bump)?, sub)?;
        let (tail, rest) = TraderTail::load(&keys, remaining)?;
        Ok((
            Self {
                hawkeye_program,
                phoenix_program,
                global_config,
                perp_asset_map,
                trader_account,
                tail,
                keys,
            },
            rest,
        ))
    }

    pub fn keys(&self) -> &PhoenixKeys {
        &self.keys
    }

    fn ix_accounts(&self) -> HawkeyeTraderViewAccounts {
        HawkeyeTraderViewAccounts {
            phoenix_program_id: self.phoenix_program.key(),
            global_config: self.global_config.key(),
            global_trader_index: self.tail.gti_keys(),
            active_trader_buffer: self.tail.atb_keys(),
            perp_asset_map: self.perp_asset_map.key(),
            trader: self.trader_account.key(),
        }
    }

    fn infos(&self) -> Vec<AccountInfo<'info>> {
        let mut v = Vec::with_capacity(5 + self.tail.len());
        v.push(self.hawkeye_program.clone());
        v.push(self.phoenix_program.clone());
        v.push(self.global_config.clone());
        self.tail.extend_infos(&mut v);
        v.push(self.perp_asset_map.clone());
        v.push(self.trader_account.clone());
        v
    }

    /// Invoke one Hawkeye view and decode its return data.
    fn call(&self, ix: phoenix_rise_ix::types::Instruction) -> Result<HawkeyeReturnData> {
        invoke(&ix.into(), &self.infos())?;
        let (program, data) = get_return_data().ok_or(ErrorCode::AccountDidNotDeserialize)?;
        require_keys_eq!(program, HAWKEYE_PROGRAM_ID, ErrorCode::InvalidProgramId);
        decode_hawkeye_return_data(&data).map_err(|_| error!(ErrorCode::AccountDidNotDeserialize))
    }
}

/// The hedger's position in `expected_market` (PerpAssetMap entry
/// `asset_index`), via `view_margin_for_asset` on the entry's asset id.
pub fn read_position(
    view: &HawkeyeView,
    expected_market: &Pubkey,
    asset_index: u32,
) -> Result<PositionView> {
    let e = market_entry(
        &view.keys,
        view.perp_asset_map,
        expected_market,
        asset_index,
    )?;
    let ix = create_hawkeye_view_margin_for_asset_ix(view.ix_accounts(), e.asset_id);
    let HawkeyeReturnData::Asset(r) = view.call(ix)? else {
        return err!(ErrorCode::AccountDidNotDeserialize);
    };
    require!(
        r.version == HAWKEYE_RETURN_VERSION && r.asset_id == e.asset_id,
        ErrorCode::AccountDidNotDeserialize
    );
    Ok(PositionView {
        base_lots: r.base_lots,
        entry_fp: qlpbl_to_fp(
            r.entry_price_quote_lots_per_base_lot as u128,
            e.base_lot_decimals,
        )?,
        upnl_usdc: r.unrealized_pnl_quote_lots,
    })
}

/// Mark-to-market equity of the view's subaccount in micro-USDC:
/// collateral + unrealized PnL + unsettled funding (`view_margin`), floored
/// at 0. No haircuts: this feeds NAV, not margin.
pub fn read_equity(view: &HawkeyeView) -> Result<u64> {
    let ix = create_hawkeye_view_margin_ix(view.ix_accounts());
    let HawkeyeReturnData::Margin(r) = view.call(ix)? else {
        return err!(ErrorCode::AccountDidNotDeserialize);
    };
    require!(
        r.version == HAWKEYE_RETURN_VERSION,
        ErrorCode::AccountDidNotDeserialize
    );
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

    #[test]
    fn global_config_keys_parse() {
        let mut d = vec![0u8; GC_LEN];
        d[..8].copy_from_slice(&PhoenixAccount::GlobalConfiguration.discriminant());
        for (i, o) in [
            GC_COLLATERAL_MINT,
            GC_GLOBAL_VAULT,
            GC_PERP_ASSET_MAP,
            GC_GTI_HEADER,
            GC_ATB_HEADER,
            GC_WITHDRAW_QUEUE,
        ]
        .into_iter()
        .enumerate()
        {
            d[o..o + 32].fill(i as u8 + 1);
        }
        let k = PhoenixKeys::parse(&d).unwrap();
        assert_eq!(k.collateral_mint(), Pubkey::new_from_array([1; 32]));
        assert_eq!(k.withdraw_queue(), Pubkey::new_from_array([6; 32]));
        d[0] ^= 1;
        assert!(PhoenixKeys::parse(&d).is_err());
        assert!(PhoenixKeys::parse(&d[..GC_LEN - 1]).is_err());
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
