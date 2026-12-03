//! Phoenix and Ember CPI signed by the hedger PDA (`[b"hedger", bump]`).
//!
//! The typed wrappers in `phoenix-rise-ix::cpi` take Pinocchio account
//! types, not Anchor's, so the instructions come from the crate's builders
//! (feature `solana`) and go out through `invoke_signed`. Account order
//! follows Ellipsis Labs' `rise-public/programs/example-program`; the only
//! difference is that our trader authority is a PDA that signs by seeds.
//!
//! Every Phoenix action takes the exchange's variable account tail: the
//! global trader index accounts, then the active trader buffer accounts
//! (`TraderTail::split`).

use crate::constants::HEDGER_SEED;
use crate::phoenix::read::{map_entry, require_hedger_trader};
use anchor_lang::error::ErrorCode;
use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::{get_return_data, invoke_signed};
use phoenix_rise::accounts::PhoenixAccount;
use phoenix_rise_ix::constants::{EMBER_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID};
use phoenix_rise_ix::deposit_funds::{create_deposit_funds_ix, DepositFundsParams};
use phoenix_rise_ix::ember_deposit::{create_ember_deposit_ix, EmberDepositParams};
use phoenix_rise_ix::ember_withdraw::{create_ember_withdraw_ix, EmberWithdrawParams};
use phoenix_rise_ix::market_order::{create_place_market_order_ix, MarketOrderParams};
use phoenix_rise_ix::register_trader::{create_register_trader_ix, RegisterTraderParams};
use phoenix_rise_ix::return_data::decode_matching_engine_cpi_response;
use phoenix_rise_ix::sync_parent_to_child::{
    create_sync_parent_to_child_ix, SyncParentToChildParams,
};
use phoenix_rise_ix::transfer_collateral::{
    create_transfer_collateral_ix, TransferCollateralParams,
};
use phoenix_rise_ix::types::{OrderFlags, SelfTradeBehavior, Side};
use phoenix_rise_ix::withdraw_funds::{create_withdraw_funds_ix, WithdrawFundsParams};

/// Phoenix program id as exposed by the instruction crate.
pub fn phoenix_program_id() -> Pubkey {
    Pubkey::new_from_array(phoenix_rise_ix::constants::phoenix_program_id().to_bytes())
}

/// Builder errors (zero amounts, empty account tails) surface as this.
fn built(
    r: core::result::Result<phoenix_rise_ix::types::Instruction, phoenix_rise_ix::PhoenixIxError>,
) -> Result<anchor_lang::solana_program::instruction::Instruction> {
    r.map(Into::into)
        .map_err(|_| error!(ErrorCode::InstructionDidNotSerialize))
}

/// Phoenix's global trader index and active trader buffer accounts.
#[derive(Clone, Copy)]
pub struct TraderTail<'a, 'info> {
    pub global_trader_index: &'a [AccountInfo<'info>],
    pub active_trader_buffer: &'a [AccountInfo<'info>],
}

impl<'a, 'info> TraderTail<'a, 'info> {
    /// Split `accounts` (GTI accounts, then ATB accounts) by discriminant.
    /// Both parts must be non-empty and nothing else may follow.
    pub fn split(accounts: &'a [AccountInfo<'info>]) -> Result<Self> {
        let disc = |a: &AccountInfo| -> Option<[u8; 8]> {
            a.try_borrow_data().ok()?.get(..8)?.try_into().ok()
        };
        let is = |a: &AccountInfo, kinds: [PhoenixAccount; 2]| {
            *a.owner == phoenix_program_id()
                && disc(a).is_some_and(|d| kinds.iter().any(|k| k.discriminant() == d))
        };
        let gti = [
            PhoenixAccount::GlobalTraderIndexHeader,
            PhoenixAccount::GlobalTraderIndexArenaHeader,
        ];
        let atb = [
            PhoenixAccount::ActiveTraderBufferHeader,
            PhoenixAccount::ActiveTraderBufferArenaHeader,
        ];
        let n = accounts.iter().take_while(|a| is(a, gti)).count();
        require!(
            n > 0 && n < accounts.len() && accounts[n..].iter().all(|a| is(a, atb)),
            ErrorCode::AccountDidNotDeserialize
        );
        Ok(Self {
            global_trader_index: &accounts[..n],
            active_trader_buffer: &accounts[n..],
        })
    }

    fn gti_keys(&self) -> Vec<Pubkey> {
        self.global_trader_index.iter().map(|a| a.key()).collect()
    }

    fn atb_keys(&self) -> Vec<Pubkey> {
        self.active_trader_buffer.iter().map(|a| a.key()).collect()
    }

    fn extend_infos(&self, v: &mut Vec<AccountInfo<'info>>) {
        v.extend(self.global_trader_index.iter().cloned());
        v.extend(self.active_trader_buffer.iter().cloned());
    }
}

/// Accounts every hedger action on Phoenix needs.
pub struct HedgerCtx<'a, 'info> {
    pub phoenix_program: &'a AccountInfo<'info>,
    pub log_authority: &'a AccountInfo<'info>,
    pub global_config: &'a AccountInfo<'info>,
    /// The hedger PDA: Phoenix trader authority, signs by seeds.
    pub hedger: &'a AccountInfo<'info>,
    pub hedger_bump: u8,
    pub tail: TraderTail<'a, 'info>,
}

impl<'a, 'info> HedgerCtx<'a, 'info> {
    fn check_phoenix(&self) -> Result<()> {
        require_keys_eq!(
            self.phoenix_program.key(),
            phoenix_program_id(),
            ErrorCode::InvalidProgramId
        );
        Ok(())
    }

    /// Program, log authority, global config, hedger.
    fn base_infos(&self, extra: usize) -> Vec<AccountInfo<'info>> {
        let mut v = Vec::with_capacity(
            4 + extra + self.tail.global_trader_index.len() + self.tail.active_trader_buffer.len(),
        );
        v.push(self.phoenix_program.clone());
        v.push(self.log_authority.clone());
        v.push(self.global_config.clone());
        v.push(self.hedger.clone());
        v
    }

    fn invoke(
        &self,
        ix: &anchor_lang::solana_program::instruction::Instruction,
        infos: &[AccountInfo<'info>],
    ) -> Result<()> {
        invoke_signed(ix, infos, &[&[HEDGER_SEED, &[self.hedger_bump]]])?;
        Ok(())
    }
}

/// Ember's USDC <-> Phoenix-collateral wrap. `hedger_usdc` and
/// `hedger_collateral` are token accounts owned by the hedger PDA.
pub struct EmberAccounts<'a, 'info> {
    pub ember_program: &'a AccountInfo<'info>,
    pub ember_state: &'a AccountInfo<'info>,
    pub usdc_mint: &'a AccountInfo<'info>,
    pub collateral_mint: &'a AccountInfo<'info>,
    pub hedger_usdc: &'a AccountInfo<'info>,
    pub hedger_collateral: &'a AccountInfo<'info>,
    pub ember_vault: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
}

impl<'a, 'info> EmberAccounts<'a, 'info> {
    fn check(&self) -> Result<()> {
        require_keys_eq!(
            self.ember_program.key(),
            EMBER_PROGRAM_ID,
            ErrorCode::InvalidProgramId
        );
        require_keys_eq!(
            self.token_program.key(),
            SPL_TOKEN_PROGRAM_ID,
            ErrorCode::InvalidProgramId
        );
        Ok(())
    }

    fn infos(&self, hedger: &AccountInfo<'info>) -> Vec<AccountInfo<'info>> {
        vec![
            self.ember_program.clone(),
            hedger.clone(),
            self.ember_state.clone(),
            self.usdc_mint.clone(),
            self.collateral_mint.clone(),
            self.hedger_usdc.clone(),
            self.hedger_collateral.clone(),
            self.ember_vault.clone(),
            self.token_program.clone(),
        ]
    }
}

/// USDC from `hedger_usdc` -> Ember -> Phoenix collateral of the hedger's
/// cross account (subaccount 0).
pub fn cpi_deposit_collateral<'a, 'info>(
    h: &HedgerCtx<'a, 'info>,
    ember: &EmberAccounts<'a, 'info>,
    trader_account: &'a AccountInfo<'info>,
    global_vault: &'a AccountInfo<'info>,
    amount: u64,
) -> Result<()> {
    h.check_phoenix()?;
    ember.check()?;
    require_hedger_trader(trader_account, h.hedger.key, 0)?;

    let wrap = built(create_ember_deposit_ix(
        EmberDepositParams::builder()
            .trader(h.hedger.key())
            .usdc_mint(ember.usdc_mint.key())
            .canonical_mint(ember.collateral_mint.key())
            .trader_usdc_account(ember.hedger_usdc.key())
            .trader_phoenix_account(ember.hedger_collateral.key())
            .amount(amount)
            .build()
            .map_err(|_| error!(ErrorCode::InstructionDidNotSerialize))?,
    ))?;
    h.invoke(&wrap, &ember.infos(h.hedger))?;

    let deposit = built(create_deposit_funds_ix(
        DepositFundsParams::builder()
            .trader(h.hedger.key())
            .trader_account(trader_account.key())
            .canonical_mint(ember.collateral_mint.key())
            .global_vault(global_vault.key())
            .trader_token_account(ember.hedger_collateral.key())
            .global_trader_index(h.tail.gti_keys())
            .active_trader_buffer(h.tail.atb_keys())
            .amount(amount)
            .build()
            .map_err(|_| error!(ErrorCode::InstructionDidNotSerialize))?,
    ))?;
    let mut infos = h.base_infos(4);
    infos.push(ember.hedger_collateral.clone());
    infos.push(trader_account.clone());
    infos.push(global_vault.clone());
    infos.push(ember.token_program.clone());
    h.tail.extend_infos(&mut infos);
    h.invoke(&deposit, &infos)
}

/// Phoenix collateral of the cross account -> `hedger_collateral` -> Ember
/// -> USDC in `hedger_usdc`. Phoenix charges its withdrawal fee and may
/// queue the request when the exchange-wide budget is spent; the Ember leg
/// unwraps whatever Phoenix collateral the hedger holds at that point.
#[allow(clippy::too_many_arguments)]
pub fn cpi_withdraw_collateral<'a, 'info>(
    h: &HedgerCtx<'a, 'info>,
    ember: &EmberAccounts<'a, 'info>,
    trader_account: &'a AccountInfo<'info>,
    perp_asset_map: &'a AccountInfo<'info>,
    global_vault: &'a AccountInfo<'info>,
    withdraw_queue: &'a AccountInfo<'info>,
    amount: u64,
) -> Result<()> {
    h.check_phoenix()?;
    ember.check()?;
    require_hedger_trader(trader_account, h.hedger.key, 0)?;

    let withdraw = built(create_withdraw_funds_ix(
        WithdrawFundsParams::builder()
            .trader(h.hedger.key())
            .trader_account(trader_account.key())
            .perp_asset_map(perp_asset_map.key())
            .global_vault(global_vault.key())
            .trader_token_account(ember.hedger_collateral.key())
            .global_trader_index(h.tail.gti_keys())
            .active_trader_buffer(h.tail.atb_keys())
            .withdraw_queue(withdraw_queue.key())
            .amount(amount)
            .build()
            .map_err(|_| error!(ErrorCode::InstructionDidNotSerialize))?,
    ))?;
    let mut infos = h.base_infos(6);
    infos.push(trader_account.clone());
    infos.push(perp_asset_map.clone());
    infos.push(global_vault.clone());
    infos.push(ember.hedger_collateral.clone());
    infos.push(ember.token_program.clone());
    infos.push(withdraw_queue.clone());
    h.tail.extend_infos(&mut infos);
    h.invoke(&withdraw, &infos)?;

    let unwrap = built(create_ember_withdraw_ix(
        EmberWithdrawParams::builder()
            .trader(h.hedger.key())
            .usdc_mint(ember.usdc_mint.key())
            .canonical_mint(ember.collateral_mint.key())
            .trader_usdc_account(ember.hedger_usdc.key())
            .trader_phoenix_account(ember.hedger_collateral.key())
            .amount(None) // the whole Phoenix-collateral balance
            .build()
            .map_err(|_| error!(ErrorCode::InstructionDidNotSerialize))?,
    ))?;
    h.invoke(&unwrap, &ember.infos(h.hedger))
}

/// What one IOC order did, from Phoenix's matching-engine return data, seen
/// from the trader's side: a buy pays `quote_lots_in` (fee included) and
/// receives `base_lots_out`; a sell pays `base_lots_in` and receives
/// `quote_lots_out`. 1 quote lot = 1e-6 USDC.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct MarketFill {
    pub base_lots_in: u64,
    pub base_lots_out: u64,
    pub quote_lots_in: u64,
    pub quote_lots_out: u64,
}

/// IOC market order on PerpAssetMap entry `asset` from the hedger's
/// subaccount `sub`. `price_limit_ticks` caps a buy and floors a sell; a
/// partial fill is accepted. The orderbook must be the entry's market.
#[allow(clippy::too_many_arguments)]
pub fn cpi_market_order<'a, 'info>(
    h: &HedgerCtx<'a, 'info>,
    trader_account: &'a AccountInfo<'info>,
    perp_asset_map: &'a AccountInfo<'info>,
    orderbook: &'a AccountInfo<'info>,
    spline_collection: &'a AccountInfo<'info>,
    asset: u32,
    side: Side,
    base_lots: u64,
    price_limit_ticks: u64,
    reduce_only: bool,
    sub: u8,
) -> Result<MarketFill> {
    h.check_phoenix()?;
    require_hedger_trader(trader_account, h.hedger.key, sub)?;
    let e = map_entry(perp_asset_map, asset)?;
    require!(
        orderbook.key().to_bytes() == e.market_account,
        ErrorCode::ConstraintAddress
    );

    let ix = built(create_place_market_order_ix(
        MarketOrderParams::builder()
            .trader(h.hedger.key())
            .trader_account(trader_account.key())
            .perp_asset_map(perp_asset_map.key())
            .orderbook(orderbook.key())
            .spline_collection(spline_collection.key())
            .global_trader_index(h.tail.gti_keys())
            .active_trader_buffer(h.tail.atb_keys())
            .side(side)
            .price_in_ticks(price_limit_ticks)
            .num_base_lots(base_lots)
            .self_trade_behavior(SelfTradeBehavior::CancelProvide)
            .order_flags(if reduce_only {
                OrderFlags::ReduceOnly
            } else {
                OrderFlags::None
            })
            .subaccount_index(sub)
            .build()
            .map_err(|_| error!(ErrorCode::InstructionDidNotSerialize))?,
    ))?;
    let mut infos = h.base_infos(4);
    infos.push(trader_account.clone());
    infos.push(perp_asset_map.clone());
    h.tail.extend_infos(&mut infos);
    infos.push(orderbook.clone());
    infos.push(spline_collection.clone());
    h.invoke(&ix, &infos)?;

    let (program, data) = get_return_data().ok_or(ErrorCode::AccountDidNotDeserialize)?;
    require_keys_eq!(program, phoenix_program_id(), ErrorCode::InvalidProgramId);
    let r = decode_matching_engine_cpi_response(&data)
        .map_err(|_| error!(ErrorCode::AccountDidNotDeserialize))?;
    Ok(MarketFill {
        base_lots_in: r.num_base_lots_in,
        base_lots_out: r.num_base_lots_out,
        quote_lots_in: r.num_quote_lots_in,
        quote_lots_out: r.num_quote_lots_out,
    })
}

/// Create the hedger's isolated subaccount `sub` (1..=100, one position
/// each). Registration needs no authority signature; `payer` funds the rent.
pub fn cpi_register_subaccount<'a, 'info>(
    h: &HedgerCtx<'a, 'info>,
    payer: &'a AccountInfo<'info>,
    child_trader_account: &'a AccountInfo<'info>,
    system_program: &'a AccountInfo<'info>,
    sub: u8,
) -> Result<()> {
    h.check_phoenix()?;
    require_keys_eq!(
        system_program.key(),
        SYSTEM_PROGRAM_ID,
        ErrorCode::InvalidProgramId
    );
    require!(sub >= 1, ErrorCode::InstructionDidNotSerialize);
    let ix = built(create_register_trader_ix(
        RegisterTraderParams::builder()
            .payer(payer.key())
            .trader(h.hedger.key())
            .trader_account(child_trader_account.key())
            .max_positions(1)
            .trader_pda_index(0)
            .subaccount_index(sub)
            .build()
            .map_err(|_| error!(ErrorCode::InstructionDidNotSerialize))?,
    ))?;
    let mut infos = h.base_infos(3);
    infos.push(payer.clone());
    infos.push(child_trader_account.clone());
    infos.push(system_program.clone());
    h.invoke(&ix, &infos)
}

/// Copy the cross account's capabilities to subaccount `sub`.
pub fn cpi_sync_parent_to_child<'a, 'info>(
    h: &HedgerCtx<'a, 'info>,
    parent_trader_account: &'a AccountInfo<'info>,
    child_trader_account: &'a AccountInfo<'info>,
    sub: u8,
) -> Result<()> {
    h.check_phoenix()?;
    require_hedger_trader(parent_trader_account, h.hedger.key, 0)?;
    require_hedger_trader(child_trader_account, h.hedger.key, sub)?;
    let ix = built(create_sync_parent_to_child_ix(
        SyncParentToChildParams::builder()
            .trader_wallet(h.hedger.key())
            .parent_trader_account(parent_trader_account.key())
            .child_trader_account(child_trader_account.key())
            .global_trader_index(h.tail.gti_keys())
            .build()
            .map_err(|_| error!(ErrorCode::InstructionDidNotSerialize))?,
    ))?;
    let mut infos = h.base_infos(2);
    infos.push(parent_trader_account.clone());
    infos.push(child_trader_account.clone());
    infos.extend(h.tail.global_trader_index.iter().cloned());
    h.invoke(&ix, &infos)
}

/// Move collateral between two of the hedger's trader accounts
/// (`src_sub` -> `dst_sub`).
pub fn cpi_transfer_collateral<'a, 'info>(
    h: &HedgerCtx<'a, 'info>,
    src_trader_account: &'a AccountInfo<'info>,
    dst_trader_account: &'a AccountInfo<'info>,
    perp_asset_map: &'a AccountInfo<'info>,
    src_sub: u8,
    dst_sub: u8,
    amount: u64,
) -> Result<()> {
    h.check_phoenix()?;
    require_hedger_trader(src_trader_account, h.hedger.key, src_sub)?;
    require_hedger_trader(dst_trader_account, h.hedger.key, dst_sub)?;
    let ix = built(create_transfer_collateral_ix(
        TransferCollateralParams::builder()
            .trader(h.hedger.key())
            .src_trader_account(src_trader_account.key())
            .dst_trader_account(dst_trader_account.key())
            .perp_asset_map(perp_asset_map.key())
            .global_trader_index(h.tail.gti_keys())
            .active_trader_buffer(h.tail.atb_keys())
            .amount(amount)
            .build()
            .map_err(|_| error!(ErrorCode::InstructionDidNotSerialize))?,
    ))?;
    let mut infos = h.base_infos(3);
    infos.push(src_trader_account.clone());
    infos.push(dst_trader_account.clone());
    infos.push(perp_asset_map.clone());
    h.tail.extend_infos(&mut infos);
    h.invoke(&ix, &infos)
}
