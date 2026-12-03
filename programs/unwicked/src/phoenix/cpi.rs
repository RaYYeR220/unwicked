//! Phoenix and Ember CPI signed by the hedger PDA (`[b"hedger", bump]`).
//!
//! The typed wrappers in `phoenix-rise-ix::cpi` take Pinocchio account
//! types, not Anchor's, so the instructions come from the crate's builders
//! (feature `solana`) and go out through `invoke_signed`. Account order
//! follows Ellipsis Labs' `rise-public/programs/example-program`; the only
//! difference is that our trader authority is a PDA that signs by seeds.
//!
//! The account bundles (`HedgerCtx`, `EmberAccounts`) can only be built
//! through their validating constructors, and every helper pins the rest of
//! what it touches: Phoenix accounts against the global config, trader
//! accounts against the hedger, token accounts against hedger + mint.

use crate::constants::HEDGER_SEED;
pub use crate::phoenix::read::phoenix_program_id;
use crate::phoenix::read::{
    hedger_address, market_entry, require_hedger_trader, PhoenixKeys, TraderTail,
};
use anchor_lang::error::ErrorCode;
use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::{get_return_data, invoke_signed};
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

/// SPL Token account: mint at 0, owner at 32, amount at 64, state at 108.
const TOKEN_ACCOUNT_LEN: usize = 165;

/// Builder errors (zero amounts, empty account tails) surface as this.
fn built(
    r: core::result::Result<phoenix_rise_ix::types::Instruction, phoenix_rise_ix::PhoenixIxError>,
) -> Result<anchor_lang::solana_program::instruction::Instruction> {
    r.map(Into::into)
        .map_err(|_| error!(ErrorCode::InstructionDidNotSerialize))
}

fn builder_err<E>(_: E) -> Error {
    error!(ErrorCode::InstructionDidNotSerialize)
}

/// An initialized SPL Token account of `mint` owned by `owner`; returns its
/// balance.
pub fn require_token_account(account: &AccountInfo, owner: &Pubkey, mint: &Pubkey) -> Result<u64> {
    require_keys_eq!(
        *account.owner,
        SPL_TOKEN_PROGRAM_ID,
        ErrorCode::AccountOwnedByWrongProgram
    );
    let d = account.try_borrow_data()?;
    require!(
        d.len() == TOKEN_ACCOUNT_LEN && d[108] == 1,
        ErrorCode::AccountDidNotDeserialize
    );
    require!(d[..32] == mint.to_bytes(), ErrorCode::ConstraintTokenMint);
    require!(
        d[32..64] == owner.to_bytes(),
        ErrorCode::ConstraintTokenOwner
    );
    Ok(u64::from_le_bytes(d[64..72].try_into().unwrap()))
}

/// Accounts every hedger action on Phoenix needs, validated by `new`.
pub struct HedgerCtx<'a, 'info> {
    phoenix_program: &'a AccountInfo<'info>,
    log_authority: &'a AccountInfo<'info>,
    global_config: &'a AccountInfo<'info>,
    /// The hedger PDA: Phoenix trader authority, signs by seeds.
    hedger: &'a AccountInfo<'info>,
    hedger_bump: u8,
    tail: TraderTail<'a, 'info>,
    keys: PhoenixKeys,
}

impl<'a, 'info> HedgerCtx<'a, 'info> {
    /// Phoenix program and log authority ids, the hedger PDA for
    /// `hedger_bump`, the global config and the GTI/ATB groups at the front
    /// of `remaining` are all checked. Returns what follows the groups.
    pub fn new(
        phoenix_program: &'a AccountInfo<'info>,
        log_authority: &'a AccountInfo<'info>,
        global_config: &'a AccountInfo<'info>,
        hedger: &'a AccountInfo<'info>,
        hedger_bump: u8,
        remaining: &'a [AccountInfo<'info>],
    ) -> Result<(Self, &'a [AccountInfo<'info>])> {
        require_keys_eq!(
            phoenix_program.key(),
            phoenix_program_id(),
            ErrorCode::InvalidProgramId
        );
        require_keys_eq!(
            log_authority.key(),
            Pubkey::new_from_array(phoenix_rise_ix::constants::phoenix_log_authority().to_bytes()),
            ErrorCode::ConstraintAddress
        );
        require_keys_eq!(
            hedger.key(),
            hedger_address(hedger_bump)?,
            ErrorCode::ConstraintSeeds
        );
        let keys = PhoenixKeys::load(global_config)?;
        let (tail, rest) = TraderTail::load(&keys, remaining)?;
        Ok((
            Self {
                phoenix_program,
                log_authority,
                global_config,
                hedger,
                hedger_bump,
                tail,
                keys,
            },
            rest,
        ))
    }

    pub fn keys(&self) -> &PhoenixKeys {
        &self.keys
    }

    pub fn tail(&self) -> &TraderTail<'a, 'info> {
        &self.tail
    }

    /// Program, log authority, global config, hedger.
    fn base_infos(&self, extra: usize) -> Vec<AccountInfo<'info>> {
        let mut v = Vec::with_capacity(4 + extra + self.tail.len());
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

/// Ember's USDC <-> Phoenix-collateral wrap, validated by `new`.
/// `hedger_usdc` and `hedger_collateral` are the hedger's token accounts;
/// the helpers check their owner and mint before moving anything.
pub struct EmberAccounts<'a, 'info> {
    ember_program: &'a AccountInfo<'info>,
    ember_state: &'a AccountInfo<'info>,
    usdc_mint: &'a AccountInfo<'info>,
    collateral_mint: &'a AccountInfo<'info>,
    hedger_usdc: &'a AccountInfo<'info>,
    hedger_collateral: &'a AccountInfo<'info>,
    ember_vault: &'a AccountInfo<'info>,
    token_program: &'a AccountInfo<'info>,
}

impl<'a, 'info> EmberAccounts<'a, 'info> {
    /// Ember and SPL Token program ids; `usdc_mint` must be our
    /// `config.usdc_mint`. Ember checks its own state and vault (the
    /// builders derive both, so other accounts can't be substituted).
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        ember_program: &'a AccountInfo<'info>,
        ember_state: &'a AccountInfo<'info>,
        usdc_mint: &'a AccountInfo<'info>,
        collateral_mint: &'a AccountInfo<'info>,
        hedger_usdc: &'a AccountInfo<'info>,
        hedger_collateral: &'a AccountInfo<'info>,
        ember_vault: &'a AccountInfo<'info>,
        token_program: &'a AccountInfo<'info>,
        config_usdc_mint: &Pubkey,
    ) -> Result<Self> {
        require_keys_eq!(
            ember_program.key(),
            EMBER_PROGRAM_ID,
            ErrorCode::InvalidProgramId
        );
        require_keys_eq!(
            token_program.key(),
            SPL_TOKEN_PROGRAM_ID,
            ErrorCode::InvalidProgramId
        );
        require_keys_eq!(
            usdc_mint.key(),
            *config_usdc_mint,
            ErrorCode::ConstraintAddress
        );
        Ok(Self {
            ember_program,
            ember_state,
            usdc_mint,
            collateral_mint,
            hedger_usdc,
            hedger_collateral,
            ember_vault,
            token_program,
        })
    }

    /// Collateral mint = Phoenix's; both token accounts belong to the hedger
    /// with the right mints. Returns the hedger's collateral balance.
    fn check_for(&self, h: &HedgerCtx) -> Result<u64> {
        self.check(h.hedger.key, &h.keys)
    }

    fn check(&self, hedger: &Pubkey, keys: &PhoenixKeys) -> Result<u64> {
        require_keys_eq!(
            self.collateral_mint.key(),
            keys.collateral_mint(),
            ErrorCode::ConstraintAddress
        );
        require_token_account(self.hedger_usdc, hedger, self.usdc_mint.key)?;
        require_token_account(self.hedger_collateral, hedger, self.collateral_mint.key)
    }

    /// The hedger's USDC balance (owner and mint checked).
    pub fn hedger_usdc_balance(&self, hedger: &Pubkey) -> Result<u64> {
        require_token_account(self.hedger_usdc, hedger, self.usdc_mint.key)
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
    ember.check_for(h)?;
    require_hedger_trader(trader_account, h.hedger.key, 0)?;
    require_keys_eq!(
        global_vault.key(),
        h.keys.global_vault(),
        ErrorCode::ConstraintAddress
    );

    let wrap = built(create_ember_deposit_ix(
        EmberDepositParams::builder()
            .trader(h.hedger.key())
            .usdc_mint(ember.usdc_mint.key())
            .canonical_mint(ember.collateral_mint.key())
            .trader_usdc_account(ember.hedger_usdc.key())
            .trader_phoenix_account(ember.hedger_collateral.key())
            .amount(amount)
            .build()
            .map_err(builder_err)?,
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
            .map_err(builder_err)?,
    ))?;
    let mut infos = h.base_infos(4);
    infos.push(ember.hedger_collateral.clone());
    infos.push(trader_account.clone());
    infos.push(global_vault.clone());
    infos.push(ember.token_program.clone());
    h.tail.extend_infos(&mut infos);
    h.invoke(&deposit, &infos)
}

/// Phoenix collateral of the cross account -> `hedger_collateral` (no
/// Ember leg). Phoenix charges its withdrawal fee and queues the request
/// when the exchange-wide budget is spent: a queued request stays in the
/// trader account until Phoenix pays it out to `hedger_collateral` later.
/// Returns the collateral that arrived now (0 when queued).
#[allow(clippy::too_many_arguments)]
pub fn cpi_phoenix_withdraw<'a, 'info>(
    h: &HedgerCtx<'a, 'info>,
    ember: &EmberAccounts<'a, 'info>,
    trader_account: &'a AccountInfo<'info>,
    perp_asset_map: &'a AccountInfo<'info>,
    global_vault: &'a AccountInfo<'info>,
    withdraw_queue: &'a AccountInfo<'info>,
    amount: u64,
) -> Result<u64> {
    let before = ember.check_for(h)?;
    require_hedger_trader(trader_account, h.hedger.key, 0)?;
    h.keys.require_map(perp_asset_map)?;
    require_keys_eq!(
        global_vault.key(),
        h.keys.global_vault(),
        ErrorCode::ConstraintAddress
    );
    require_keys_eq!(
        withdraw_queue.key(),
        h.keys.withdraw_queue(),
        ErrorCode::ConstraintAddress
    );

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
            .map_err(builder_err)?,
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

    let after = require_token_account(
        ember.hedger_collateral,
        h.hedger.key,
        ember.collateral_mint.key,
    )?;
    Ok(after.saturating_sub(before))
}

/// The hedger's whole Phoenix-collateral balance -> Ember -> USDC in
/// `hedger_usdc`, signed by the hedger PDA (`hedger_bump`). Skipped at 0.
/// Returns the amount unwrapped.
pub fn cpi_unwrap_collateral<'a, 'info>(
    ember: &EmberAccounts<'a, 'info>,
    hedger: &'a AccountInfo<'info>,
    hedger_bump: u8,
    keys: &PhoenixKeys,
) -> Result<u64> {
    require_keys_eq!(
        hedger.key(),
        hedger_address(hedger_bump)?,
        ErrorCode::ConstraintSeeds
    );
    let collateral = ember.check(hedger.key, keys)?;
    if collateral == 0 {
        return Ok(0);
    }
    let unwrap = built(create_ember_withdraw_ix(
        EmberWithdrawParams::builder()
            .trader(hedger.key())
            .usdc_mint(ember.usdc_mint.key())
            .canonical_mint(ember.collateral_mint.key())
            .trader_usdc_account(ember.hedger_usdc.key())
            .trader_phoenix_account(ember.hedger_collateral.key())
            .amount(None) // the whole Phoenix-collateral balance
            .build()
            .map_err(builder_err)?,
    ))?;
    invoke_signed(
        &unwrap,
        &ember.infos(hedger),
        &[&[HEDGER_SEED, &[hedger_bump]]],
    )?;
    Ok(collateral)
}

/// What `cpi_withdraw_collateral` did: `arrived` came out of Phoenix now
/// (0 = queued); `unwrapped` is everything the Ember leg turned into USDC,
/// earlier arrivals included.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WithdrawOutcome {
    pub arrived: u64,
    pub unwrapped: u64,
}

/// Phoenix collateral of the cross account -> `hedger_collateral` -> Ember
/// -> USDC in `hedger_usdc`. Both destinations must be the hedger's token
/// accounts. The Ember leg unwraps whatever Phoenix collateral the hedger
/// holds then (nothing new if Phoenix queued the request), and is skipped
/// at zero.
#[allow(clippy::too_many_arguments)]
pub fn cpi_withdraw_collateral<'a, 'info>(
    h: &HedgerCtx<'a, 'info>,
    ember: &EmberAccounts<'a, 'info>,
    trader_account: &'a AccountInfo<'info>,
    perp_asset_map: &'a AccountInfo<'info>,
    global_vault: &'a AccountInfo<'info>,
    withdraw_queue: &'a AccountInfo<'info>,
    amount: u64,
) -> Result<WithdrawOutcome> {
    let arrived = cpi_phoenix_withdraw(
        h,
        ember,
        trader_account,
        perp_asset_map,
        global_vault,
        withdraw_queue,
        amount,
    )?;
    let unwrapped = cpi_unwrap_collateral(ember, h.hedger, h.hedger_bump, &h.keys)?;
    Ok(WithdrawOutcome { arrived, unwrapped })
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

/// IOC market order on `expected_market` (our `Market.phoenix_market`,
/// PerpAssetMap entry `asset`) from the hedger's subaccount `sub`.
/// `price_limit_ticks` caps a buy and floors a sell; a partial fill is
/// accepted. The orderbook must be that market.
#[allow(clippy::too_many_arguments)]
pub fn cpi_market_order<'a, 'info>(
    h: &HedgerCtx<'a, 'info>,
    trader_account: &'a AccountInfo<'info>,
    perp_asset_map: &'a AccountInfo<'info>,
    orderbook: &'a AccountInfo<'info>,
    spline_collection: &'a AccountInfo<'info>,
    expected_market: &Pubkey,
    asset: u32,
    side: Side,
    base_lots: u64,
    price_limit_ticks: u64,
    reduce_only: bool,
    sub: u8,
) -> Result<MarketFill> {
    require_hedger_trader(trader_account, h.hedger.key, sub)?;
    market_entry(&h.keys, perp_asset_map, expected_market, asset)?;
    require_keys_eq!(
        orderbook.key(),
        *expected_market,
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
            .map_err(builder_err)?,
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
            .map_err(builder_err)?,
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
    require_hedger_trader(parent_trader_account, h.hedger.key, 0)?;
    require_hedger_trader(child_trader_account, h.hedger.key, sub)?;
    let ix = built(create_sync_parent_to_child_ix(
        SyncParentToChildParams::builder()
            .trader_wallet(h.hedger.key())
            .parent_trader_account(parent_trader_account.key())
            .child_trader_account(child_trader_account.key())
            .global_trader_index(h.tail.gti_keys())
            .build()
            .map_err(builder_err)?,
    ))?;
    let mut infos = h.base_infos(2);
    infos.push(parent_trader_account.clone());
    infos.push(child_trader_account.clone());
    infos.extend(h.tail.global_trader_index().iter().cloned());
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
    require_hedger_trader(src_trader_account, h.hedger.key, src_sub)?;
    require_hedger_trader(dst_trader_account, h.hedger.key, dst_sub)?;
    h.keys.require_map(perp_asset_map)?;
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
            .map_err(builder_err)?,
    ))?;
    let mut infos = h.base_infos(3);
    infos.push(src_trader_account.clone());
    infos.push(dst_trader_account.clone());
    infos.push(perp_asset_map.clone());
    h.tail.extend_infos(&mut infos);
    h.invoke(&ix, &infos)
}
