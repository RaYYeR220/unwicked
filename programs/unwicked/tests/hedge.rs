#![cfg(feature = "localnet-debug")]
// LiteSVM's failed-transaction metadata is a large error type.
#![allow(clippy::result_large_err)]
//! `hedge`, `sync_hedge`, `move_collateral` and `sweep_collateral` inside
//! the Phoenix fixture.
//!
//!   anchor build --tools-version v1.52 --arch v0 -- --features localnet-debug
//!   cargo test -p unwicked --features localnet-debug --test hedge -- --nocapture
mod common;

use anchor_lang::error::ErrorCode;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::pubkey::Pubkey;
use anchor_lang::{AnchorDeserialize, Discriminator, InstructionData, ToAccountMetas};
use common::phoenix_fixture::*;
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use phoenix_rise::accounts::withdraw_queue::WithdrawQueueHeader;
use unwicked::constants::*;
use unwicked::errors::UnwickedError;
use unwicked::events::{CollateralMoved, CollateralSwept, HedgeSynced, Hedged};
use unwicked::ix::debug::DebugReadOut;
use unwicked::math::bs::Side;
use unwicked::math::fixed::FP;
use unwicked::state::{Config, Market, Series, StrikeSlot, Vault};

const USDC: u64 = 1_000_000;
const LP_USDC: u64 = 10_000 * USDC;
const BUYER_USDC: u64 = 10_000 * USDC;
const BID: u8 = 0;

type Sent = Result<TransactionMetadata, FailedTransactionMetadata>;

// ---- helpers ------------------------------------------------------------

fn vault(env: &Env) -> Vault {
    load_acct(env, &pda(&[VAULT_SEED]))
}

fn market(env: &Env, symbol: &str) -> Market {
    load_acct(env, &market_pda(symbol))
}

fn series(env: &Env, key: &Pubkey) -> Series {
    load_acct(env, key)
}

fn live_series(env: &Env, symbol: &str) -> Vec<Pubkey> {
    market(env, symbol)
        .live_series
        .iter()
        .filter(|k| **k != Pubkey::default())
        .copied()
        .collect()
}

fn token_amount(env: &Env, account: &Pubkey) -> u64 {
    env.ctx.token_amount(account)
}

fn vault_usdc(env: &Env) -> u64 {
    token_amount(env, &pda(&[VAULT_USDC_SEED]))
}

fn b64_decode(s: &str) -> Vec<u8> {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = vec![];
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in s.bytes().filter(|c| *c != b'=') {
        acc = acc << 6 | T.iter().position(|t| *t == c).unwrap() as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    out
}

/// The one event of type `E` the transaction emitted.
fn event<E: AnchorDeserialize + Discriminator>(meta: &TransactionMetadata) -> E {
    let found: Vec<E> = meta
        .logs
        .iter()
        .filter_map(|l| l.strip_prefix("Program data: "))
        .map(b64_decode)
        .filter(|d| d.starts_with(E::DISCRIMINATOR))
        .map(|d| E::try_from_slice(&d[E::DISCRIMINATOR.len()..]).unwrap())
        .collect();
    assert_eq!(found.len(), 1, "one event expected");
    found.into_iter().next().unwrap()
}

/// CU of our program's top-level invocation.
fn our_cu(meta: &TransactionMetadata) -> u64 {
    *program_cu(&meta.logs, &unwicked::ID).last().unwrap()
}

/// The transaction must fail with Anchor's built-in `code`.
fn expect_anchor(r: Sent, code: ErrorCode) {
    let want = anchor_err(code);
    match r {
        Ok(_) => panic!("expected {want}, got Ok"),
        Err(e) => assert!(
            format!("{:?}", e.err).contains(&want),
            "want {want}, got {:?}\n{}",
            e.err,
            e.meta.logs.join("\n")
        ),
    }
}

/// Mark, position and equity of the hedger's subaccount `sub` in our
/// market `symbol` (on the fixture's `phoenix_symbol` perp).
fn read_sub(env: &mut Env, symbol: &str, phoenix_symbol: &str, sub: u8) -> DebugReadOut {
    let a = &env.ctx.fixture.addresses;
    let mut accounts = unwicked::accounts::DebugRead {
        admin: env.admin,
        config: pda(&[CONFIG_SEED]),
        vault: pda(&[VAULT_SEED]),
        market: market_pda(symbol),
        trader_account: trader_pda(&env.hedger, 0, sub),
        perp_asset_map: addr(&a.perp_asset_map),
        global_config: addr(&a.global_config),
        phoenix_program: PHOENIX,
        hawkeye_program: HAWKEYE,
    }
    .to_account_metas(None);
    accounts.extend(
        tail_metas(&env.ctx)
            .into_iter()
            .map(|m| AccountMeta::new_readonly(m.pubkey, false)),
    );
    let ix = Instruction {
        program_id: unwicked::ID,
        accounts,
        data: unwicked::instruction::DebugRead {
            asset: asset_index(&env.ctx, phoenix_symbol),
            sub,
        }
        .data(),
    };
    let meta = send_ok(env, vec![ix], "debug_read");
    DebugReadOut::try_from_slice(&meta.return_data.data).unwrap()
}

fn position(env: &mut Env, symbol: &str) -> i64 {
    read_sub(env, symbol, symbol, 0).position.base_lots
}

/// `hedge` of our market `symbol` on the fixture's `phoenix_symbol` perp,
/// with an explicit series list.
fn hedge_ix_with(env: &Env, symbol: &str, phoenix_symbol: &str, series: &[Pubkey]) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    let book = env.ctx.market(phoenix_symbol);
    let sub = market(env, symbol).isolated_sub;
    let mut accounts = unwicked::accounts::Hedge {
        config: pda(&[CONFIG_SEED]),
        vault: pda(&[VAULT_SEED]),
        market: market_pda(symbol),
        hedger: env.hedger,
        trader_account: trader_pda(&env.hedger, 0, sub),
        perp_asset_map: addr(&a.perp_asset_map),
        orderbook: addr(&book.orderbook),
        spline_collection: addr(&book.spline),
        global_config: addr(&a.global_config),
        log_authority: addr(&a.log_authority),
        phoenix_program: PHOENIX,
        hawkeye_program: HAWKEYE,
    }
    .to_account_metas(None);
    accounts.extend(tail_metas(&env.ctx));
    accounts.extend(series.iter().map(|k| AccountMeta::new_readonly(*k, false)));
    Instruction {
        program_id: unwicked::ID,
        accounts,
        data: unwicked::instruction::Hedge {}.data(),
    }
}

fn hedge_ix(env: &Env, symbol: &str) -> Instruction {
    hedge_mapped_ix(env, symbol, symbol)
}

fn hedge_mapped_ix(env: &Env, symbol: &str, phoenix_symbol: &str) -> Instruction {
    let live = live_series(env, symbol);
    hedge_ix_with(env, symbol, phoenix_symbol, &live)
}

fn hedge(env: &mut Env, symbol: &str) -> Sent {
    let ix = hedge_ix(env, symbol);
    send(env, vec![ix])
}

fn hedge_ok(env: &mut Env, symbol: &str) -> (Hedged, TransactionMetadata) {
    let meta = hedge(env, symbol)
        .unwrap_or_else(|e| panic!("hedge failed: {:?}\n{}", e.err, e.meta.logs.join("\n")));
    (event::<Hedged>(&meta), meta)
}

fn sync_hedge_ix(env: &Env, symbol: &str) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    let sub = market(env, symbol).isolated_sub;
    let mut accounts = unwicked::accounts::SyncHedge {
        vault: pda(&[VAULT_SEED]),
        market: market_pda(symbol),
        trader_account: trader_pda(&env.hedger, 0, sub),
        perp_asset_map: addr(&a.perp_asset_map),
        global_config: addr(&a.global_config),
        phoenix_program: PHOENIX,
        hawkeye_program: HAWKEYE,
    }
    .to_account_metas(None);
    accounts.extend(
        tail_metas(&env.ctx)
            .into_iter()
            .map(|m| AccountMeta::new_readonly(m.pubkey, false)),
    );
    Instruction {
        program_id: unwicked::ID,
        accounts,
        data: unwicked::instruction::SyncHedge {}.data(),
    }
}

/// `move_collateral` signed by `signer`; `sub_market` names the market
/// whose isolated subaccount `sub` is (for `sub != 0`).
fn move_ix(
    env: &Env,
    signer: Pubkey,
    amount: u64,
    to_phoenix: bool,
    sub: u8,
    sub_market: Option<&str>,
) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    let mut accounts = unwicked::accounts::MoveCollateral {
        signer,
        config: pda(&[CONFIG_SEED]),
        vault: pda(&[VAULT_SEED]),
        vault_usdc: pda(&[VAULT_USDC_SEED]),
        hedger: env.hedger,
        trader_account: env.trader,
        hedger_usdc: env.hedger_usdc,
        hedger_collateral: env.hedger_collateral,
        usdc_mint: env.ctx.fake_usdc_mint(),
        collateral_mint: env.ctx.phoenix_collateral_mint(),
        ember_state: addr(&a.ember_state),
        ember_vault: addr(&a.ember_vault),
        global_vault: addr(&a.global_vault),
        global_config: addr(&a.global_config),
        log_authority: addr(&a.log_authority),
        perp_asset_map: addr(&a.perp_asset_map),
        withdraw_queue: addr(&a.withdraw_queue),
        phoenix_program: PHOENIX,
        ember_program: EMBER,
        token_program: anchor_spl::token::ID,
        system_program: anchor_lang::system_program::ID,
    }
    .to_account_metas(None);
    accounts.extend(tail_metas(&env.ctx));
    if let Some(m) = sub_market {
        accounts.push(AccountMeta::new(trader_pda(&env.hedger, 0, sub), false));
        accounts.push(AccountMeta::new_readonly(market_pda(m), false));
    }
    Instruction {
        program_id: unwicked::ID,
        accounts,
        data: unwicked::instruction::MoveCollateral {
            amount,
            to_phoenix,
            sub,
        }
        .data(),
    }
}

fn move_ok(env: &mut Env, amount: u64, to_phoenix: bool) -> (CollateralMoved, TransactionMetadata) {
    let ix = move_ix(env, env.admin, amount, to_phoenix, 0, None);
    let meta = send_ok(env, vec![ix], "move_collateral");
    (event::<CollateralMoved>(&meta), meta)
}

fn sweep_ix(env: &Env) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::SweepCollateral {
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            vault_usdc: pda(&[VAULT_USDC_SEED]),
            hedger: env.hedger,
            hedger_usdc: env.hedger_usdc,
            hedger_collateral: env.hedger_collateral,
            usdc_mint: env.ctx.fake_usdc_mint(),
            collateral_mint: env.ctx.phoenix_collateral_mint(),
            ember_state: addr(&a.ember_state),
            ember_vault: addr(&a.ember_vault),
            global_config: addr(&a.global_config),
            withdraw_queue: addr(&a.withdraw_queue),
            ember_program: EMBER,
            token_program: anchor_spl::token::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::SweepCollateral {}.data(),
    }
}

fn debug_withdraw_raw_ix(env: &Env, amount: u64) -> Instruction {
    let mut ix = debug_withdraw_ix(env, amount);
    ix.data = unwicked::instruction::DebugWithdrawRaw { amount }.data();
    ix
}

struct Buyer {
    key: Pubkey,
    usdc: Pubkey,
}

fn new_buyer(env: &mut Env, name: &str, usdc: u64) -> Buyer {
    let key = env.ctx.add_signer(name, 10_000_000_000);
    let usdc_mint = env.ctx.fake_usdc_mint();
    let admin = env.admin;
    let ix = create_ata_ix(&admin, &key, &usdc_mint, &anchor_spl::token::ID);
    send_ok(env, vec![ix], "buyer usdc account");
    let account = ata_of(&key, &usdc_mint, &anchor_spl::token::ID);
    env.ctx.mint_fake_usdc_to_token_account(account, usdc);
    Buyer { key, usdc: account }
}

fn pos_pda(series: &Pubkey, idx: i16, side: Side) -> Pubkey {
    pda(&[POS_SEED, series.as_ref(), &idx.to_le_bytes(), &[side as u8]])
}

fn init_mint(env: &mut Env, symbol: &str, expiry: i64, idx: i16, side: Side) {
    let series = series_pda(symbol, expiry);
    let ix = Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::InitPositionMint {
            payer: env.admin,
            series,
            market: market_pda(symbol),
            position_mint: pos_pda(&series, idx, side),
            token_2022_program: anchor_spl::token_2022::ID,
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::InitPositionMint {
            strike_idx: idx,
            side,
        }
        .data(),
    };
    send_ok(env, vec![ix], "init_position_mint");
}

/// Buy `qty` longs at `idx` (NAV refreshed in the same transaction).
fn buy_long(env: &mut Env, buyer: &Buyer, symbol: &str, expiry: i64, idx: i16, qty: u64) {
    init_mint(env, symbol, expiry, idx, Side::Long);
    let a = &env.ctx.fixture.addresses;
    let series = series_pda(symbol, expiry);
    let mint = pos_pda(&series, idx, Side::Long);
    let buy = Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::Buy {
            buyer: buyer.key,
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            vault_usdc: pda(&[VAULT_USDC_SEED]),
            market: market_pda(symbol),
            series,
            position_mint: mint,
            buyer_position: ata_of(&buyer.key, &mint, &anchor_spl::token_2022::ID),
            buyer_usdc: buyer.usdc,
            perp_asset_map: addr(&a.perp_asset_map),
            global_config: addr(&a.global_config),
            token_program: anchor_spl::token::ID,
            token_2022_program: anchor_spl::token_2022::ID,
            associated_token_program: ATA_PROGRAM,
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::Buy {
            strike_idx: idx,
            side: Side::Long,
            qty,
            max_cost_usdc: u64::MAX,
        }
        .data(),
    };
    let ixs = vec![refresh_nav_ix(env), buy];
    send_ok(env, ixs, "refresh + buy");
}

/// Underwriter deposit of `usdc` at a NAV refreshed in the same transaction.
fn fund_vault(env: &mut Env, usdc: u64) {
    let admin = env.admin;
    let lp = new_lp(env, admin, usdc);
    let ixs = vec![refresh_nav_ix(env), deposit_ix(&lp, usdc, 0)];
    send_ok(env, ixs, "refresh + deposit");
}

/// Fixture + a $10k vault, the hedger's own USDC zeroed (NAV = deposits).
fn funded() -> Env {
    let mut env = setup();
    let hedger_usdc = env.hedger_usdc;
    set_token_amount(&mut env, &hedger_usdc, 0);
    fund_vault(&mut env, LP_USDC);
    env
}

/// `funded` + a daily SOL series (expiry now + 1 day) + a buyer with $10k.
fn world() -> (Env, i64, Buyer) {
    let mut env = setup();
    let hedger_usdc = env.hedger_usdc;
    set_token_amount(&mut env, &hedger_usdc, 0);
    let e = now_ts(&env) + DAY;
    let ix = create_series_ix(&env, "SOL", e);
    send_ok(&mut env, vec![ix], "create_series");
    fund_vault(&mut env, LP_USDC);
    let buyer = new_buyer(&mut env, "buyer", BUYER_USDC);
    (env, e, buyer)
}

fn update(env: &mut Env, symbol: &str, expiry: i64) {
    let ix = update_series_ix(env, symbol, expiry);
    send_ok(env, vec![ix], "update_series");
}

fn update_all(env: &mut Env, symbol: &str) {
    let ixs: Vec<Instruction> = live_series(env, symbol)
        .iter()
        .map(|k| update_series_ix(env, symbol, series(env, k).expiry_ts))
        .collect();
    send_ok(env, ixs, "update series");
}

fn set_market(env: &mut Env, symbol: &str, band_usdc: u64, step_lots: u64) {
    let ix = update_market_ix(env, symbol, |a| {
        a.hedge_band_usdc = band_usdc;
        a.max_hedge_step_lots = step_lots;
    });
    send_ok(env, vec![ix], "update_market");
}

/// The hedge target computed here: sum of the live series' net delta (FP
/// underlying units) to base lots of 0.01 SOL, toward zero.
fn sol_target(env: &Env, symbol: &str) -> i64 {
    let sum: i128 = live_series(env, symbol)
        .iter()
        .map(|k| series(env, k).net_delta_fp)
        .sum();
    (sum * 100 / FP as i128) as i64
}

fn refresh_nav(env: &mut Env) -> u64 {
    let ix = refresh_nav_ix(env);
    send_ok(env, vec![ix], "refresh_nav");
    vault(env).nav_usdc
}

/// Past Phoenix's withdraw cooldown, with a fresh mark.
fn after_cooldown(env: &mut Env) {
    warp_slots(env, 1_000);
    prime_market(&mut env.ctx);
}

/// Spend the withdraw queue's budget so the next withdrawal is queued
/// (`restore` puts the fixture's budget back).
fn set_withdraw_budget(env: &mut Env, remaining: u64, per_slot: u64) {
    let q = addr(&env.ctx.fixture.addresses.withdraw_queue);
    let mut acc = env.ctx.svm.get_account(&q).unwrap();
    // WithdrawQueueHeader: disc, sequence (16), then the throttle
    // {max_budget, remaining_budget, replenish_per_slot, last_update_slot}
    acc.data[32..40].copy_from_slice(&remaining.to_le_bytes());
    acc.data[40..48].copy_from_slice(&per_slot.to_le_bytes());
    env.ctx.svm.set_account(q, acc).unwrap();
}

/// Phoenix's total queued withdrawals, through the crate's decoder.
fn queued_total(env: &Env) -> u64 {
    let d = env
        .ctx
        .account_data(&addr(&env.ctx.fixture.addresses.withdraw_queue));
    WithdrawQueueHeader::try_from_account_bytes(&d)
        .unwrap()
        .total_queued_amount()
        .as_inner()
}

// ---- hedge --------------------------------------------------------------

#[test]
fn buy_update_hedge_matches_target() {
    let (mut env, e, buyer) = world();
    let (moved, to_meta) = move_ok(&mut env, 3_000 * USDC, true);
    assert_eq!((moved.amount, moved.to_phoenix), (3_000 * USDC, true));
    eprintln!("move_collateral to Phoenix: {} CU", our_cu(&to_meta));
    // three longs on SOL at different strikes
    for (idx, qty) in [(-10i16, 10 * UNIT), (-20, 5 * UNIT), (-40, 3 * UNIT)] {
        buy_long(&mut env, &buyer, "SOL", e, idx, qty);
    }
    // a $20 band, steps large enough for one order
    set_market(&mut env, "SOL", 20 * USDC, 10_000);
    update(&mut env, "SOL", e);
    let target = sol_target(&env, "SOL");
    assert!(target > 1_500 && target <= 1_800, "target {target}");

    let (h, meta) = hedge_ok(&mut env, "SOL");
    eprintln!("hedge (1 live series): {} CU", our_cu(&meta));
    assert_eq!((h.before, h.target), (0, target));
    assert!(!h.reduce_only && h.lots == target as u64);
    let pos = position(&mut env, "SOL");
    assert_eq!(h.after, pos);
    assert!(
        pos.abs_diff(target) <= 1,
        "position {pos} vs target {target}"
    );
    let m = market(&env, "SOL");
    assert_eq!((m.hedge_base_lots, m.hedge_slot), (pos, current_slot(&env)));
    assert_eq!(h.market, market_pda("SOL"));
    assert_eq!(m.last_order_slot, current_slot(&env));
    // within the band now (next slot: one order per slot)
    warp_slots(&mut env, 1);
    expect_code(hedge(&mut env, "SOL"), UnwickedError::HedgeBandNotExceeded);

    // SOL drops: the calls' delta falls, the hedge shrinks, reduce-only
    env.ctx.move_market_price_usd("SOL", 145.0);
    update(&mut env, "SOL", e);
    let down = sol_target(&env, "SOL");
    assert!(down < target - 100, "target {target} -> {down}");
    let (h, _) = hedge_ok(&mut env, "SOL");
    assert_eq!((h.before, h.target), (pos, down));
    assert!(h.reduce_only, "shrinking must be reduce-only");
    let pos = position(&mut env, "SOL");
    assert!(pos.abs_diff(down) <= 1, "position {pos} vs target {down}");
    assert_eq!(market(&env, "SOL").hedge_base_lots, pos);

    // SOL rallies past where it started: the hedge grows
    warp_slots(&mut env, 1);
    env.ctx.move_market_price_usd("SOL", 156.0);
    update(&mut env, "SOL", e);
    let up = sol_target(&env, "SOL");
    assert!(up > target, "target {up} after the rally");
    let (h, _) = hedge_ok(&mut env, "SOL");
    assert_eq!((h.before, h.target), (pos, up));
    assert!(!h.reduce_only);
    let pos = position(&mut env, "SOL");
    assert!(pos.abs_diff(up) <= 1, "position {pos} vs target {up}");
    assert_eq!(market(&env, "SOL").hedge_base_lots, pos);
    eprintln!("hedge targets: {target} at $150, {down} at $145, {up} at $156");
}

/// Stacked `hedge` instructions can't walk the whole gap in one slot: the
/// second order of a slot is refused, which reverts the whole transaction.
#[test]
fn second_hedge_in_same_slot_refused() {
    let (mut env, e, buyer) = world();
    move_ok(&mut env, 2_000 * USDC, true);
    buy_long(&mut env, &buyer, "SOL", e, -10, 10 * UNIT);
    // no band, 100-lot steps: the gap takes several orders
    set_market(&mut env, "SOL", 0, 100);
    update(&mut env, "SOL", e);
    let target = sol_target(&env, "SOL");
    assert!(target > 300, "target {target}");

    let ixs = vec![hedge_ix(&env, "SOL"), hedge_ix(&env, "SOL")];
    let err = send(&mut env, ixs).expect_err("stacked hedges must be refused");
    let want = format!(
        "InstructionError(2, {})",
        custom(6000 + UnwickedError::HedgeBandNotExceeded as u32)
    );
    assert!(format!("{:?}", err.err).contains(&want), "{:?}", err.err);
    assert_eq!(position(&mut env, "SOL"), 0);
    assert_eq!(market(&env, "SOL").last_order_slot, 0);

    // one order in this slot, then refused until the next
    let (h, _) = hedge_ok(&mut env, "SOL");
    assert_eq!((h.lots, h.after), (100, 100));
    let slot = current_slot(&env);
    assert_eq!(market(&env, "SOL").last_order_slot, slot);
    expect_code(hedge(&mut env, "SOL"), UnwickedError::HedgeBandNotExceeded);
    // sync_hedge records the position but doesn't reopen the slot
    let ix = sync_hedge_ix(&env, "SOL");
    send_ok(&mut env, vec![ix], "sync_hedge");
    expect_code(hedge(&mut env, "SOL"), UnwickedError::HedgeBandNotExceeded);
    assert_eq!(position(&mut env, "SOL"), 100);
    warp_slots(&mut env, 1);
    let (h, _) = hedge_ok(&mut env, "SOL");
    assert_eq!((h.before, h.after), (100, 200));
    assert_eq!(market(&env, "SOL").last_order_slot, slot + 1);
}

#[test]
fn hedge_band_respected() {
    let (mut env, e, buyer) = world();
    move_ok(&mut env, 2_000 * USDC, true);
    buy_long(&mut env, &buyer, "SOL", e, -10, 10 * UNIT);
    update(&mut env, "SOL", e);
    let target = sol_target(&env, "SOL");
    // ~$1,400 of delta against a $2,000 band: no order
    set_market(&mut env, "SOL", 2_000 * USDC, 10_000);
    expect_code(hedge(&mut env, "SOL"), UnwickedError::HedgeBandNotExceeded);
    assert_eq!(position(&mut env, "SOL"), 0);
    assert_eq!(market(&env, "SOL").hedge_slot, 0);
    // a $1,000 band: hedged
    set_market(&mut env, "SOL", 1_000 * USDC, 10_000);
    let (h, _) = hedge_ok(&mut env, "SOL");
    assert_eq!(h.after, target);
    // a small move stays inside the band (a later slot, so the band is what
    // refuses, not the one-order-per-slot rule)
    warp_slots(&mut env, 1);
    env.ctx.move_market_price_usd("SOL", 149.0);
    update(&mut env, "SOL", e);
    let t2 = sol_target(&env, "SOL");
    assert_ne!(t2, target);
    expect_code(hedge(&mut env, "SOL"), UnwickedError::HedgeBandNotExceeded);
    assert_eq!(market(&env, "SOL").hedge_base_lots, target);
    // the step caps one order
    set_market(&mut env, "SOL", 0, 7);
    let (h, _) = hedge_ok(&mut env, "SOL");
    assert_eq!(h.lots, 7.min(target.abs_diff(t2)));
    assert_eq!(h.after.abs_diff(target), h.lots);
}

#[test]
fn hedge_requires_complete_series_set() {
    let mut env = funded();
    let t0 = now_ts(&env);
    for d in [1, 2] {
        let ix = create_series_ix(&env, "SOL", t0 + d * DAY);
        send_ok(&mut env, vec![ix], "create_series");
    }
    let ix = create_series_ix(&env, "BTC", t0 + DAY);
    send_ok(&mut env, vec![ix], "btc series");
    update_all(&mut env, "SOL");
    update_all(&mut env, "BTC");
    let live = live_series(&env, "SOL");
    assert_eq!(live.len(), 2);
    let btc = live_series(&env, "BTC")[0];
    for bad in [
        vec![],
        vec![live[0]],
        vec![live[1], live[0]],
        vec![live[0], live[1], btc],
        vec![live[0], live[0]],
        vec![live[0], btc],
    ] {
        let ix = hedge_ix_with(&env, "SOL", "SOL", &bad);
        expect_code(send(&mut env, vec![ix]), UnwickedError::InvalidSeriesSet);
    }
    // the complete set passes the series checks (nothing to hedge)
    let ix = hedge_ix_with(&env, "SOL", "SOL", &live);
    expect_code(
        send(&mut env, vec![ix]),
        UnwickedError::HedgeBandNotExceeded,
    );
    // BTC's own set: nothing bought, a zero target
    let ix = hedge_ix_with(&env, "BTC", "BTC", &[btc]);
    expect_code(
        send(&mut env, vec![ix]),
        UnwickedError::HedgeBandNotExceeded,
    );
}

#[test]
fn hedge_refuses_stale_cache() {
    let (mut env, e, buyer) = world();
    move_ok(&mut env, 2_000 * USDC, true);
    buy_long(&mut env, &buyer, "SOL", e, -10, 10 * UNIT);
    set_market(&mut env, "SOL", 20 * USDC, 10_000);
    update(&mut env, "SOL", e);
    // mark older than 50 slots, cache still fresh
    warp_slots(&mut env, MARK_FRESH_SLOTS + 10);
    expect_code(hedge(&mut env, "SOL"), UnwickedError::MarkStale);
    // fresh mark, cache older than 150 slots
    warp_slots(&mut env, CACHE_FRESH_SLOTS);
    prime_market(&mut env.ctx);
    expect_code(hedge(&mut env, "SOL"), UnwickedError::CacheStale);
    assert_eq!(position(&mut env, "SOL"), 0);
    update(&mut env, "SOL", e);
    let (h, _) = hedge_ok(&mut env, "SOL");
    assert_eq!(h.after, sol_target(&env, "SOL"));
}

/// An empty live series adds nothing to the target, however stale its
/// cache or whatever is left in it, but must still be passed. The first buy
/// into it makes its cache count again: `CacheStale` (hedge and
/// refresh_nav) until an `update_series`.
#[test]
fn hedge_ignores_stale_empty_series() {
    let (mut env, e, buyer) = world();
    move_ok(&mut env, 2_000 * USDC, true);
    let e2 = e + DAY;
    let ix = create_series_ix(&env, "SOL", e2);
    send_ok(&mut env, vec![ix], "second series");
    let (k1, k2) = (series_pda("SOL", e), series_pda("SOL", e2));
    // a leftover cache in the empty one: 40 SOL of delta
    let mut s2 = series(&env, &k2);
    s2.net_delta_fp = 40 * FP as i128;
    s2.liability_usdc = 100 * USDC;
    store_acct(&mut env, &k2, &s2);
    buy_long(&mut env, &buyer, "SOL", e, -10, 10 * UNIT);
    set_market(&mut env, "SOL", 20 * USDC, 10_000);
    // past the cache window; only the series with a position is updated
    warp_slots(&mut env, CACHE_FRESH_SLOTS + 10);
    prime_market(&mut env.ctx);
    update(&mut env, "SOL", e);
    assert!(current_slot(&env) - series(&env, &k2).cache_slot > CACHE_FRESH_SLOTS);
    let own = (series(&env, &k1).net_delta_fp * 100 / FP as i128) as i64;
    assert!(own > 500, "target {own}");
    let (h, meta) = hedge_ok(&mut env, "SOL");
    eprintln!(
        "hedge (1 held + 1 empty stale series): {} CU",
        our_cu(&meta)
    );
    assert_eq!(h.target, own, "the empty series' leftover delta is ignored");
    assert!(position(&mut env, "SOL").abs_diff(own) <= 1);
    // the set is still checked in full
    warp_slots(&mut env, 1);
    let ix = hedge_ix_with(&env, "SOL", "SOL", &[k1]);
    expect_code(send(&mut env, vec![ix]), UnwickedError::InvalidSeriesSet);

    // the first buy into it goes through (refresh_nav in the same
    // transaction still skips it) and leaves cache_slot alone
    let stale = series(&env, &k2).cache_slot;
    buy_long(&mut env, &buyer, "SOL", e2, -10, 2 * UNIT);
    assert_eq!(series(&env, &k2).cache_slot, stale);
    warp_slots(&mut env, 1);
    expect_code(hedge(&mut env, "SOL"), UnwickedError::CacheStale);
    let ix = refresh_nav_ix(&env);
    expect_code(send(&mut env, vec![ix]), UnwickedError::CacheStale);
    update(&mut env, "SOL", e2);
    let target = sol_target(&env, "SOL");
    assert!(target > own + 100, "target {own} -> {target}");
    let (h, _) = hedge_ok(&mut env, "SOL");
    assert_eq!(h.target, target);
    refresh_nav(&mut env);
}

/// GOLD-like isolated market (our "GOLD" on the fixture's SOL perp,
/// subaccount 1): collateral into the sub, then the hedge trades there.
#[test]
fn isolated_sub_hedge() {
    let mut env = setup();
    let hedger_usdc = env.hedger_usdc;
    set_token_amount(&mut env, &hedger_usdc, 0);
    let ix = add_market_mapped_ix(&env, "GOLD", "SOL", 1);
    send_ok(&mut env, vec![ix], "add GOLD");
    let e = now_ts(&env) + DAY;
    let ix = create_series_ix(&env, "GOLD", e);
    send_ok(&mut env, vec![ix], "create_series");
    fund_vault(&mut env, LP_USDC);
    let buyer = new_buyer(&mut env, "buyer", BUYER_USDC);
    buy_long(&mut env, &buyer, "GOLD", e, -10, 10 * UNIT);
    set_market(&mut env, "GOLD", 20 * USDC, 10_000);

    // an isolated market's sub must hold collateral first: the hedge can't
    // run on the unopened subaccount
    update(&mut env, "GOLD", e);
    let ix = hedge_mapped_ix(&env, "GOLD", "SOL");
    expect_anchor(send(&mut env, vec![ix]), ErrorCode::ConstraintOwner);

    // vault -> cross -> sub 1 (registered on the way)
    let vault0 = vault_usdc(&env);
    let ix = move_ix(&env, env.admin, 2_000 * USDC, true, 1, Some("GOLD"));
    let meta = send_ok(&mut env, vec![ix], "move to sub 1");
    eprintln!(
        "move_collateral to Phoenix + register sub 1: {} CU",
        our_cu(&meta)
    );
    assert_eq!(vault_usdc(&env), vault0 - 2_000 * USDC);
    let sub = read_sub(&mut env, "GOLD", "SOL", 1);
    assert_eq!(sub.equity, 2_000 * USDC);
    assert_eq!(read_sub(&mut env, "GOLD", "SOL", 0).equity, 0);
    // a second move reuses the open sub
    let ix = move_ix(&env, env.admin, 500 * USDC, true, 1, Some("GOLD"));
    let meta = send_ok(&mut env, vec![ix], "move to sub 1 again");
    eprintln!("move_collateral to Phoenix sub 1: {} CU", our_cu(&meta));
    assert_eq!(read_sub(&mut env, "GOLD", "SOL", 1).equity, 2_500 * USDC);

    update(&mut env, "GOLD", e);
    let target = sol_target(&env, "GOLD");
    let ix = hedge_mapped_ix(&env, "GOLD", "SOL");
    let meta = send_ok(&mut env, vec![ix], "hedge GOLD");
    let h = event::<Hedged>(&meta);
    assert_eq!((h.before, h.target), (0, target));
    let sub = read_sub(&mut env, "GOLD", "SOL", 1).position.base_lots;
    assert!(sub.abs_diff(target) <= 1, "sub position {sub} vs {target}");
    assert_eq!(h.after, sub);
    assert_eq!(read_sub(&mut env, "GOLD", "SOL", 0).position.base_lots, 0);
    assert_eq!(market(&env, "GOLD").hedge_base_lots, sub);
    // the cross account can't stand in for the sub (next slot, so the
    // one-order-per-slot rule isn't what refuses it)
    warp_slots(&mut env, 1);
    let mut ix = hedge_mapped_ix(&env, "GOLD", "SOL");
    swap_key(&mut ix, trader_pda(&env.hedger, 0, 1), env.trader);
    expect_code(send(&mut env, vec![ix]), UnwickedError::Unauthorized);

    // sub 1 -> cross -> vault, after Phoenix's withdraw cooldown
    after_cooldown(&mut env);
    let vault1 = vault_usdc(&env);
    let ix = move_ix(&env, env.admin, 300 * USDC, false, 1, Some("GOLD"));
    let meta = send_ok(&mut env, vec![ix], "move from sub 1");
    eprintln!("move_collateral from Phoenix sub 1: {} CU", our_cu(&meta));
    let m = event::<CollateralMoved>(&meta);
    assert_eq!((m.arrived, m.returned), (300 * USDC, 300 * USDC));
    assert_eq!(vault_usdc(&env), vault1 + 300 * USDC);
}

#[test]
fn sync_hedge_records_position() {
    let mut env = funded();
    move_ok(&mut env, 2_000 * USDC, true);
    // a fill outside `hedge` (the probe trades the cross account directly)
    let ix = debug_hedge_ix(&env, "SOL", BID, 25);
    send_ok(&mut env, vec![ix], "debug_hedge");
    assert_eq!(market(&env, "SOL").hedge_base_lots, 0);
    warp_slots(&mut env, 3);
    let ix = sync_hedge_ix(&env, "SOL");
    let meta = send_ok(&mut env, vec![ix], "sync_hedge");
    eprintln!("sync_hedge: {} CU", our_cu(&meta));
    let s = event::<HedgeSynced>(&meta);
    assert_eq!((s.market, s.base_lots), (market_pda("SOL"), 25));
    let m = market(&env, "SOL");
    assert_eq!((m.hedge_base_lots, m.hedge_slot), (25, current_slot(&env)));

    // an isolated sub that was never opened (or got wiped) reads 0
    let ix = add_market_mapped_ix(&env, "GOLD", "SOL", 1);
    send_ok(&mut env, vec![ix], "add GOLD");
    let key = market_pda("GOLD");
    let mut g: Market = load_acct(&env, &key);
    g.hedge_base_lots = 40;
    store_acct(&mut env, &key, &g);
    let ix = sync_hedge_ix(&env, "GOLD");
    send_ok(&mut env, vec![ix], "sync GOLD");
    assert_eq!(market(&env, "GOLD").hedge_base_lots, 0);

    // someone else's trader account is refused
    let foreign = addr(&env.ctx.actor("taker0").trader_account);
    let mut ix = sync_hedge_ix(&env, "SOL");
    swap_key(&mut ix, env.trader, foreign);
    expect_code(send(&mut env, vec![ix]), UnwickedError::Unauthorized);
    // so is another sub's empty trader PDA
    let mut ix = sync_hedge_ix(&env, "GOLD");
    swap_key(
        &mut ix,
        trader_pda(&env.hedger, 0, 1),
        trader_pda(&env.hedger, 0, 9),
    );
    expect_anchor(send(&mut env, vec![ix]), ErrorCode::ConstraintSeeds);
}

/// Four live SOL series (16, 8, 4 and 2 strikes held): the CU of one hedge
/// order.
#[test]
fn hedge_cu_four_live_series() {
    let mut env = funded();
    move_ok(&mut env, 3_000 * USDC, true);
    let t0 = now_ts(&env);
    for (d, n) in [(1i64, 16usize), (2, 8), (3, 4), (4, 2)] {
        let e = t0 + d * DAY;
        let ix = create_series_ix(&env, "SOL", e);
        send_ok(&mut env, vec![ix], "create_series");
        let key = series_pda("SOL", e);
        let mut s: Series = load_acct(&env, &key);
        for (i, slot) in s.slots.iter_mut().enumerate().take(n) {
            *slot = StrikeSlot {
                idx: -10 - 5 * i as i16,
                used: true,
                long_qty: UNIT / 4,
                short_qty: 0,
            };
        }
        store_acct(&mut env, &key, &s);
        update(&mut env, "SOL", e);
    }
    assert_eq!(live_series(&env, "SOL").len(), MAX_LIVE_SERIES);
    set_market(&mut env, "SOL", 20 * USDC, 10_000);
    let target = sol_target(&env, "SOL");
    let (h, meta) = hedge_ok(&mut env, "SOL");
    let cu = our_cu(&meta);
    eprintln!(
        "hedge (4 live series, {} lots): {cu} CU, tx {} CU",
        h.lots, meta.compute_units_consumed
    );
    assert_eq!(h.after, target);
    assert!(cu < 300_000, "hedge CU {cu}");
}

// ---- collateral ---------------------------------------------------------

#[test]
fn move_collateral_round_trip() {
    let mut env = funded();
    let nav0 = refresh_nav(&mut env);
    let vault0 = vault_usdc(&env);
    let (m, meta) = move_ok(&mut env, 2_000 * USDC, true);
    eprintln!("move_collateral to Phoenix: {} CU", our_cu(&meta));
    assert_eq!(m.pending_withdraw_usdc, 0);
    assert_eq!(vault_usdc(&env), vault0 - 2_000 * USDC);
    assert_eq!(token_amount(&env, &env.hedger_usdc), 0);
    assert_eq!(read_sub(&mut env, "SOL", "SOL", 0).equity, 2_000 * USDC);
    assert_eq!(refresh_nav(&mut env), nav0);
    // payouts owed to redeemers stay home
    let key = pda(&[VAULT_SEED]);
    let mut v = vault(&env);
    v.pending_payouts = vault_usdc(&env) - 100 * USDC;
    store_acct(&mut env, &key, &v);
    let ix = move_ix(&env, env.admin, 100 * USDC + 1, true, 0, None);
    expect_code(
        send(&mut env, vec![ix]),
        UnwickedError::InsufficientLiquidity,
    );
    v.pending_payouts = 0;
    store_acct(&mut env, &key, &v);
    let ix = move_ix(&env, env.admin, 0, true, 0, None);
    expect_code(send(&mut env, vec![ix]), UnwickedError::ParamOutOfBounds);

    after_cooldown(&mut env);
    let (m, meta) = move_ok(&mut env, 2_000 * USDC, false);
    eprintln!("move_collateral from Phoenix: {} CU", our_cu(&meta));
    assert_eq!(
        (m.arrived, m.returned, m.pending_withdraw_usdc),
        (2_000 * USDC, 2_000 * USDC, 0)
    );
    assert_eq!(vault_usdc(&env), vault0);
    assert_eq!(token_amount(&env, &env.hedger_usdc), 0);
    assert_eq!(token_amount(&env, &env.hedger_collateral), 0);
    assert_eq!(refresh_nav(&mut env), nav0);
}

#[test]
fn move_collateral_cannot_leave_vault() {
    let mut env = funded();
    move_ok(&mut env, 2_000 * USDC, true);
    after_cooldown(&mut env);
    let buyer = new_buyer(&mut env, "outsider", 0);
    let taker = env.ctx.actor("taker0");
    let (their_trader, their_collateral) = (
        addr(&taker.trader_account),
        addr(&taker.phoenix_token_account),
    );
    let vault_usdc_key = pda(&[VAULT_USDC_SEED]);
    for to_phoenix in [false, true] {
        let base = move_ix(&env, env.admin, 1_000 * USDC, to_phoenix, 0, None);
        // vault-usdc replaced by an outside USDC account
        let mut ix = base.clone();
        swap_key(&mut ix, vault_usdc_key, buyer.usdc);
        expect_anchor(send(&mut env, vec![ix]), ErrorCode::ConstraintAddress);
        // the hedger's USDC account replaced by an outside one
        let mut ix = base.clone();
        swap_key(&mut ix, env.hedger_usdc, buyer.usdc);
        expect_anchor(send(&mut env, vec![ix]), ErrorCode::ConstraintAddress);
        // the hedger's collateral account replaced by an outside one
        let mut ix = base.clone();
        swap_key(&mut ix, env.hedger_collateral, their_collateral);
        expect_anchor(send(&mut env, vec![ix]), ErrorCode::ConstraintAddress);
        // the vault's own USDC account in the hedger's USDC slot
        let mut ix = base.clone();
        swap_key(&mut ix, env.hedger_usdc, vault_usdc_key);
        expect_anchor(send(&mut env, vec![ix]), ErrorCode::ConstraintAddress);
        // someone else's Phoenix trader account
        let mut ix = base.clone();
        swap_key(&mut ix, env.trader, their_trader);
        expect_code(send(&mut env, vec![ix]), UnwickedError::Unauthorized);
        // copies of Phoenix's global vault / withdraw queue (a deposit
        // doesn't touch the queue)
        let mut reals = vec![addr(&env.ctx.fixture.addresses.global_vault)];
        if !to_phoenix {
            reals.push(addr(&env.ctx.fixture.addresses.withdraw_queue));
        }
        for real in reals {
            let fake = clone_account(&mut env, &real);
            let mut ix = base.clone();
            swap_key(&mut ix, real, fake);
            assert!(send(&mut env, vec![ix]).is_err(), "fake {real}");
        }
    }
    // a subaccount no market uses
    let ix = move_ix(&env, env.admin, 1_000 * USDC, true, 5, Some("SOL"));
    expect_code(send(&mut env, vec![ix]), UnwickedError::ParamOutOfBounds);
    // a sub's slot holding someone else's trader account
    let gold = add_market_mapped_ix(&env, "GOLD", "SOL", 1);
    send_ok(&mut env, vec![gold], "add GOLD");
    let mut ix = move_ix(&env, env.admin, 1_000 * USDC, true, 1, Some("GOLD"));
    swap_key(&mut ix, trader_pda(&env.hedger, 0, 1), their_trader);
    assert!(send(&mut env, vec![ix]).is_err(), "foreign sub trader");
    assert_eq!(token_amount(&env, &buyer.usdc), 0);
}

/// Lamports sent to the trader PDA of a subaccount that isn't open yet
/// (anyone can do that) must not block its registration.
#[test]
fn prefunded_sub_pda_still_registers() {
    let mut env = funded();
    let gold = add_market_mapped_ix(&env, "GOLD", "SOL", 1);
    send_ok(&mut env, vec![gold], "add GOLD");
    let child = trader_pda(&env.hedger, 0, 1);
    let mut data = vec![2u8, 0, 0, 0];
    data.extend_from_slice(&5_000_000u64.to_le_bytes());
    let gift = Instruction {
        program_id: anchor_lang::system_program::ID,
        accounts: vec![
            AccountMeta::new(env.admin, true),
            AccountMeta::new(child, false),
        ],
        data,
    };
    send_ok(&mut env, vec![gift], "lamports to the sub PDA");
    assert_eq!(env.ctx.svm.get_account(&child).unwrap().lamports, 5_000_000);
    let ix = move_ix(&env, env.admin, 500 * USDC, true, 1, Some("GOLD"));
    send_ok(&mut env, vec![ix], "move to the prefunded sub");
    assert_eq!(read_sub(&mut env, "GOLD", "SOL", 1).equity, 500 * USDC);
}

#[test]
fn only_keeper_moves_collateral() {
    let mut env = funded();
    let keeper = env.ctx.add_signer("keeper", 10_000_000_000);
    let stranger = env.ctx.add_signer("stranger", 10_000_000_000);
    let key = pda(&[CONFIG_SEED]);
    let mut cfg: Config = load_acct(&env, &key);
    cfg.keeper = keeper;
    store_acct(&mut env, &key, &cfg);
    for to_phoenix in [true, false] {
        let ix = move_ix(&env, stranger, 100 * USDC, to_phoenix, 0, None);
        let r = env
            .ctx
            .try_send_instructions_with_metadata(vec![cu_limit_ix(), ix], "stranger");
        expect_code(r, UnwickedError::Unauthorized);
    }
    let ix = move_ix(&env, keeper, 100 * USDC, true, 0, None);
    env.ctx
        .try_send_instructions_with_metadata(vec![cu_limit_ix(), ix], "keeper")
        .unwrap_or_else(|e| panic!("keeper move: {:?}\n{}", e.err, e.meta.logs.join("\n")));
    move_ok(&mut env, 100 * USDC, true);
    assert_eq!(read_sub(&mut env, "SOL", "SOL", 0).equity, 200 * USDC);
}

/// Phoenix queues a withdrawal when its exchange-wide budget is spent. The
/// queued amount stays in the trader account (Hawkeye equity) until Phoenix
/// pays it into the hedger's collateral account; `sweep_collateral` then
/// brings it home. NAV holds still through every step.
#[test]
fn queued_withdraw_tracked_then_swept() {
    let mut env = funded();
    move_ok(&mut env, 3_000 * USDC, true);
    after_cooldown(&mut env);
    let nav0 = refresh_nav(&mut env);
    let vault0 = vault_usdc(&env);

    set_withdraw_budget(&mut env, 0, 0);
    let (m, meta) = move_ok(&mut env, 1_000 * USDC, false);
    eprintln!("move_collateral from Phoenix, queued: {} CU", our_cu(&meta));
    assert_eq!(
        (m.arrived, m.returned, m.pending_withdraw_usdc),
        (0, 0, 1_000 * USDC)
    );
    assert_eq!(queued_total(&env), 1_000 * USDC);
    assert_eq!(vault(&env).pending_phoenix_withdraw_usdc, 1_000 * USDC);
    assert_eq!(vault_usdc(&env), vault0);
    // still in Phoenix: equity unchanged, so NAV must not add the pending
    // amount on top
    assert_eq!(read_sub(&mut env, "SOL", "SOL", 0).equity, 3_000 * USDC);
    assert_eq!(refresh_nav(&mut env), nav0);

    // Phoenix pays out into the hedger's collateral account (stand-in for
    // the queue crank: the Phoenix leg of a withdrawal, no unwrap)
    set_withdraw_budget(&mut env, 100_000_000_000_000, 1_000_000_000_000);
    after_cooldown(&mut env);
    let ix = debug_withdraw_raw_ix(&env, 1_000 * USDC);
    send_ok(&mut env, vec![ix], "payout");
    assert_eq!(token_amount(&env, &env.hedger_collateral), 1_000 * USDC);
    assert_eq!(read_sub(&mut env, "SOL", "SOL", 0).equity, 2_000 * USDC);
    assert_eq!(refresh_nav(&mut env), nav0);

    // anyone sweeps it home
    env.ctx.add_signer("stranger", 10_000_000_000);
    let ix = sweep_ix(&env);
    let meta = env
        .ctx
        .try_send_instructions_with_metadata(vec![cu_limit_ix(), ix], "stranger")
        .unwrap_or_else(|e| panic!("sweep: {:?}\n{}", e.err, e.meta.logs.join("\n")));
    eprintln!("sweep_collateral: {} CU", our_cu(&meta));
    let s = event::<CollateralSwept>(&meta);
    assert_eq!(
        (s.unwrapped, s.returned, s.pending_withdraw_usdc),
        (1_000 * USDC, 1_000 * USDC, 0)
    );
    assert_eq!(vault(&env).pending_phoenix_withdraw_usdc, 0);
    assert_eq!(vault_usdc(&env), vault0 + 1_000 * USDC);
    assert_eq!(token_amount(&env, &env.hedger_collateral), 0);
    assert_eq!(token_amount(&env, &env.hedger_usdc), 0);
    assert_eq!(refresh_nav(&mut env), nav0);
    // nothing left: a second sweep moves nothing
    let ix = sweep_ix(&env);
    let meta = send_ok(&mut env, vec![ix], "sweep again");
    let s = event::<CollateralSwept>(&meta);
    assert_eq!((s.unwrapped, s.returned), (0, 0));
    assert_eq!(vault_usdc(&env), vault0 + 1_000 * USDC);

    // Phoenix drops a queued request when the trader withdraws again: a
    // withdrawal that arrives resets the pending amount instead of leaving
    // it to wait forever
    set_withdraw_budget(&mut env, 0, 0);
    after_cooldown(&mut env);
    let (m, _) = move_ok(&mut env, 500 * USDC, false);
    assert_eq!((m.arrived, m.pending_withdraw_usdc), (0, 500 * USDC));
    set_withdraw_budget(&mut env, 100_000_000_000_000, 1_000_000_000_000);
    after_cooldown(&mut env);
    let nav1 = refresh_nav(&mut env);
    let (m, _) = move_ok(&mut env, 200 * USDC, false);
    assert_eq!(
        (m.arrived, m.returned, m.pending_withdraw_usdc),
        (200 * USDC, 200 * USDC, 0)
    );
    assert_eq!(queued_total(&env), 0);
    assert_eq!(read_sub(&mut env, "SOL", "SOL", 0).equity, 1_800 * USDC);
    assert_eq!(refresh_nav(&mut env), nav1);

    // sweep can't pay anywhere else either
    let outsider = new_buyer(&mut env, "outsider", 0);
    let mut ix = sweep_ix(&env);
    swap_key(&mut ix, pda(&[VAULT_USDC_SEED]), outsider.usdc);
    expect_anchor(send(&mut env, vec![ix]), ErrorCode::ConstraintAddress);
    let mut ix = sweep_ix(&env);
    swap_key(&mut ix, env.hedger_usdc, outsider.usdc);
    expect_anchor(send(&mut env, vec![ix]), ErrorCode::ConstraintAddress);
}
