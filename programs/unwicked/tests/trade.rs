#![cfg(feature = "localnet-debug")]
// LiteSVM's failed-transaction metadata is a large error type.
#![allow(clippy::result_large_err)]
//! `buy` and `close` inside the Phoenix fixture.
//!
//!   anchor build --tools-version v1.52 --arch v0 -- --features localnet-debug
//!   cargo test -p unwicked --features localnet-debug --test trade -- --nocapture
//!
//! `mark_stale_refuses_buy_and_close` covers the buy and close halves of the
//! stale-mark rule; redeem (which must not need a fresh mark) is asserted
//! with redeem itself in the settlement tests.
mod common;

use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::solana_program::pubkey::Pubkey;
use anchor_lang::{AnchorDeserialize, Discriminator, InstructionData, ToAccountMetas};
use common::phoenix_fixture::*;
use litesvm::types::TransactionMetadata;
use unwicked::constants::*;
use unwicked::errors::UnwickedError;
use unwicked::events::{Bought, Closed};
use unwicked::math::bs::{strike_eval, Side, VolParams};
use unwicked::math::quote::{
    ask_usdc, bid_usdc, funding_addon_usdc, model_and_intrinsic, notional_usdc, strike_at, Rounding,
};
use unwicked::phoenix::read::{parse_map_entry, qlpbl_to_fp};
use unwicked::state::{Market, Series, StrikeSlot, Vault};

const USDC: u64 = 1_000_000;
const LP_USDC: u64 = 10_000 * USDC;
const BUYER_USDC: u64 = 10_000 * USDC;

// ---- helpers ------------------------------------------------------------

struct Buyer {
    key: Pubkey,
    usdc: Pubkey,
}

struct World {
    env: Env,
    t0: i64,
    /// Daily SOL series expiry.
    e: i64,
    buyer: Buyer,
}

fn vault(env: &Env) -> Vault {
    load_acct(env, &pda(&[VAULT_SEED]))
}

fn market(env: &Env, symbol: &str) -> Market {
    load_acct(env, &market_pda(symbol))
}

fn series(env: &Env, symbol: &str, expiry: i64) -> Series {
    load_acct(env, &series_pda(symbol, expiry))
}

/// The fixture's current mark of `symbol` (same conversion as the program).
fn mark_fp(env: &Env, symbol: &str) -> u128 {
    let map = env
        .ctx
        .account_data(&addr(&env.ctx.fixture.addresses.perp_asset_map));
    let e = parse_map_entry(&map, asset_index(&env.ctx, symbol)).unwrap();
    qlpbl_to_fp(
        e.mark_ticks as u128 * e.tick_size as u128,
        e.base_lot_decimals,
    )
    .unwrap()
}

fn token_amount(env: &Env, account: &Pubkey) -> u64 {
    let d = env.ctx.account_data(account);
    u64::from_le_bytes(d[64..72].try_into().unwrap())
}

fn pos_pda(series: &Pubkey, idx: i16, side: Side) -> Pubkey {
    pda(&[POS_SEED, series.as_ref(), &idx.to_le_bytes(), &[side as u8]])
}

fn position_account(owner: &Pubkey, symbol: &str, expiry: i64, idx: i16, side: Side) -> Pubkey {
    let mint = pos_pda(&series_pda(symbol, expiry), idx, side);
    ata_of(owner, &mint, &anchor_spl::token_2022::ID)
}

fn create_series_kind_ix(
    env: &Env,
    symbol: &str,
    expiry: i64,
    kind: u8,
    event_ts: i64,
    cutoff: i64,
) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::CreateSeries {
            signer: env.admin,
            config: pda(&[CONFIG_SEED]),
            market: market_pda(symbol),
            series: series_pda(symbol, expiry),
            perp_asset_map: addr(&a.perp_asset_map),
            global_config: addr(&a.global_config),
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::CreateSeries {
            expiry_ts: expiry,
            kind,
            label: [0u8; 24],
            event_ts,
            event_var_ppm: if kind == KIND_EVENT { 2_000 } else { 0 },
            sale_cutoff_secs: cutoff,
        }
        .data(),
    }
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

#[allow(clippy::too_many_arguments)]
fn buy_ix(
    env: &Env,
    buyer: &Buyer,
    symbol: &str,
    expiry: i64,
    idx: i16,
    side: Side,
    qty: u64,
    max_cost: u64,
) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    let series = series_pda(symbol, expiry);
    let mint = pos_pda(&series, idx, side);
    Instruction {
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
            side,
            qty,
            max_cost_usdc: max_cost,
        }
        .data(),
    }
}

#[allow(clippy::too_many_arguments)]
fn close_ix(
    env: &Env,
    holder: &Buyer,
    symbol: &str,
    expiry: i64,
    idx: i16,
    side: Side,
    qty: u64,
    min_proceeds: u64,
) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    let series = series_pda(symbol, expiry);
    let mint = pos_pda(&series, idx, side);
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::Close {
            holder: holder.key,
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            vault_usdc: pda(&[VAULT_USDC_SEED]),
            market: market_pda(symbol),
            series,
            position_mint: mint,
            holder_position: ata_of(&holder.key, &mint, &anchor_spl::token_2022::ID),
            holder_usdc: holder.usdc,
            perp_asset_map: addr(&a.perp_asset_map),
            global_config: addr(&a.global_config),
            token_program: anchor_spl::token::ID,
            token_2022_program: anchor_spl::token_2022::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::Close {
            strike_idx: idx,
            side,
            qty,
            min_proceeds_usdc: min_proceeds,
        }
        .data(),
    }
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

/// Underwriter deposit of `usdc` at a NAV refreshed in the same transaction.
fn fund_vault(env: &mut Env, usdc: u64) {
    let admin = env.admin;
    let lp = new_lp(env, admin, usdc);
    let ixs = vec![refresh_nav_ix(env), deposit_ix(&lp, usdc, 0)];
    send_ok(env, ixs, "refresh + deposit");
}

/// Fixture + a daily SOL series (expiry now + 1 day) + a $10k vault + a
/// buyer holding $10k. The hedger's own USDC is zeroed so NAV = deposits.
fn world() -> World {
    let mut env = setup();
    let hedger_usdc = env.hedger_usdc;
    set_token_amount(&mut env, &hedger_usdc, 0);
    let t0 = now_ts(&env);
    let e = t0 + DAY;
    let ix = create_series_ix(&env, "SOL", e);
    send_ok(&mut env, vec![ix], "create_series");
    fund_vault(&mut env, LP_USDC);
    let buyer = new_buyer(&mut env, "buyer", BUYER_USDC);
    World { env, t0, e, buyer }
}

fn buy(
    w: &mut World,
    idx: i16,
    side: Side,
    qty: u64,
    max_cost: u64,
) -> Result<TransactionMetadata, litesvm::types::FailedTransactionMetadata> {
    let ix = buy_ix(&w.env, &w.buyer, "SOL", w.e, idx, side, qty, max_cost);
    send(&mut w.env, vec![ix])
}

fn close(
    w: &mut World,
    idx: i16,
    side: Side,
    qty: u64,
    min_proceeds: u64,
) -> Result<TransactionMetadata, litesvm::types::FailedTransactionMetadata> {
    let ix = close_ix(&w.env, &w.buyer, "SOL", w.e, idx, side, qty, min_proceeds);
    send(&mut w.env, vec![ix])
}

fn buy_ok(w: &mut World, idx: i16, side: Side, qty: u64) -> TransactionMetadata {
    buy(w, idx, side, qty, u64::MAX)
        .unwrap_or_else(|e| panic!("buy failed: {:?}\n{}", e.err, e.meta.logs.join("\n")))
}

fn close_ok(w: &mut World, idx: i16, side: Side, qty: u64) -> TransactionMetadata {
    close(w, idx, side, qty, 0)
        .unwrap_or_else(|e| panic!("close failed: {:?}\n{}", e.err, e.meta.logs.join("\n")))
}

/// Prices from the math primitives (not the program's quote functions), at
/// the chain's current mark, clock and params.
#[derive(Debug, Clone, Copy)]
struct Expect {
    model: u64,
    intrinsic: u64,
    /// Floored: the minimum checks.
    notional: u64,
    /// Rounded up: the min fee and funding terms.
    fee_notional: u64,
    funding: u64,
    ask: u64,
    bid: u64,
}

fn expect(env: &Env, expiry: i64, idx: i16, side: Side, qty: u64, close_spread: u16) -> Expect {
    let s = mark_fp(env, "SOL");
    let ser = series(env, "SOL", expiry);
    let m = market(env, "SOL");
    let now = now_ts(env);
    let k = strike_at(ser.ref_price, idx, ser.spacing_bps).unwrap();
    let secs = ser.expiry_ts - now;
    let (w, mid) =
        strike_eval(&m.vol, s, k, secs, ser.event_var_ppm, ser.event_ahead(now)).unwrap();
    let (model, intrinsic) = model_and_intrinsic(side, s, k, w, qty).unwrap();
    let notional = notional_usdc(qty, s, Rounding::Floor).unwrap();
    let fee_notional = notional_usdc(qty, s, Rounding::Ceil).unwrap();
    let delta = match side {
        Side::Long => mid.call_delta,
        Side::Short => mid.put_delta.unsigned_abs(),
    };
    let funding = funding_addon_usdc(fee_notional, delta, m.funding_ppm_per_hour, secs);
    Expect {
        model,
        intrinsic,
        notional,
        fee_notional,
        funding,
        ask: ask_usdc(
            model,
            intrinsic,
            fee_notional,
            m.spread_bps,
            m.min_fee_bps,
            funding,
        ),
        bid: bid_usdc(model, intrinsic, fee_notional, close_spread, m.min_fee_bps),
    }
}

fn set_risk_ix(env: &Env, vol: VolParams, spread: u16, min_fee: u16, funding: u64) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::SetRiskParams {
            signer: env.admin,
            config: pda(&[CONFIG_SEED]),
            market: market_pda("SOL"),
        }
        .to_account_metas(None),
        data: unwicked::instruction::SetRiskParams {
            vol,
            spread_bps: spread,
            min_fee_bps: min_fee,
            funding_ppm_per_hour: funding,
        }
        .data(),
    }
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

// ---- tests --------------------------------------------------------------

#[test]
fn buy_pays_the_ask_and_mints_tokens() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    let qty = 2 * UNIT;
    let x = expect(&w.env, w.e, -20, Side::Long, qty, 0);
    assert!(x.funding > 0 && x.ask > x.model && x.model > x.intrinsic);
    let usdc0 = token_amount(&w.env, &w.buyer.usdc);
    let vault0 = token_amount(&w.env, &pda(&[VAULT_USDC_SEED]));
    let s0 = series(&w.env, "SOL", w.e);
    let nav0 = vault(&w.env).nav_usdc;
    let meta = buy_ok(&mut w, -20, Side::Long, qty);
    eprintln!("buy (new position account): {} CU", our_cu(&meta));

    assert_eq!(token_amount(&w.env, &w.buyer.usdc), usdc0 - x.ask);
    assert_eq!(
        token_amount(&w.env, &pda(&[VAULT_USDC_SEED])),
        vault0 + x.ask
    );
    let pos = position_account(&w.buyer.key, "SOL", w.e, -20, Side::Long);
    assert_eq!(token_amount(&w.env, &pos), qty);
    let s = series(&w.env, "SOL", w.e);
    assert_eq!(
        s.slots[0],
        StrikeSlot {
            idx: -20,
            used: true,
            long_qty: qty,
            short_qty: 0
        }
    );
    assert_eq!(s.cache_slot, s0.cache_slot, "buy never stamps the cache");
    assert_eq!(s.liability_usdc, x.model);
    assert!(s.net_delta_fp > 0 && s.stress_up_usdc > s.liability_usdc);
    let ref_notional = notional_usdc(qty, s.ref_price, Rounding::Ceil).unwrap();
    assert_eq!(market(&w.env, "SOL").open_notional_usdc, ref_notional);
    assert_eq!(
        vault(&w.env).stress_loss_usdc,
        s.stress_up_usdc - s.liability_usdc
    );
    // the stored NAV follows its formula: + cost in, + model owed
    assert_eq!(vault(&w.env).nav_usdc, nav0 + x.ask - x.model);
    let ev: Bought = event(&meta);
    assert_eq!(
        (ev.series, ev.idx, ev.side, ev.qty, ev.cost, ev.model),
        (
            series_pda("SOL", w.e),
            -20,
            Side::Long as u8,
            qty,
            x.ask,
            x.model
        )
    );
    assert_eq!(ev.mark, mark_fp(&w.env, "SOL"));

    // a second buy into the existing account
    let meta = buy_ok(&mut w, -20, Side::Long, qty);
    eprintln!("buy (existing position account): {} CU", our_cu(&meta));
    assert_eq!(token_amount(&w.env, &pos), 2 * qty);
    assert_eq!(series(&w.env, "SOL", w.e).slots[0].long_qty, 2 * qty);
}

#[test]
fn buy_then_close_round_trip() {
    let mut w = world();
    let m = market(&w.env, "SOL");
    let ix = set_risk_ix(&w.env, m.vol, m.spread_bps, m.min_fee_bps, 0);
    send_ok(&mut w.env, vec![ix], "funding 0");
    for (idx, side) in [(-20i16, Side::Long), (24, Side::Short)] {
        init_mint(&mut w.env, "SOL", w.e, idx, side);
        let qty = 3 * UNIT + 12_345;
        let spread = market(&w.env, "SOL").spread_bps;
        let x = expect(&w.env, w.e, idx, side, qty, spread);
        assert_eq!(x.funding, 0);
        let usdc0 = token_amount(&w.env, &w.buyer.usdc);
        let nav0 = vault(&w.env).nav_usdc;
        let bought = buy_ok(&mut w, idx, side, qty);
        let usdc1 = token_amount(&w.env, &w.buyer.usdc);
        let closed = close_ok(&mut w, idx, side, qty);
        let usdc2 = token_amount(&w.env, &w.buyer.usdc);
        eprintln!("close ({side:?}): {} CU", our_cu(&closed));
        let (cost, proceeds) = (usdc0 - usdc1, usdc2 - usdc1);
        // the vault keeps the spread and fees
        assert_eq!(vault(&w.env).nav_usdc, nav0 + cost - proceeds);
        assert_eq!(cost, x.ask);
        assert_eq!(proceeds, x.bid);
        assert_eq!(
            cost - proceeds,
            ask_usdc(
                x.model,
                x.intrinsic,
                x.fee_notional,
                spread,
                m.min_fee_bps,
                0
            ) - bid_usdc(x.model, x.intrinsic, x.fee_notional, spread, m.min_fee_bps)
        );
        let ev: Closed = event(&closed);
        assert_eq!(
            (ev.idx, ev.side, ev.qty, ev.proceeds, ev.model),
            (idx, side as u8, qty, x.bid, x.model)
        );
        let _: Bought = event(&bought);
        // burned, slot freed, caches back to where they started
        let pos = position_account(&w.buyer.key, "SOL", w.e, idx, side);
        assert_eq!(token_amount(&w.env, &pos), 0);
        let s = series(&w.env, "SOL", w.e);
        assert!(s.slots.iter().all(|sl| *sl == StrikeSlot::default()));
        assert_eq!(
            (
                s.net_delta_fp,
                s.liability_usdc,
                s.stress_up_usdc,
                s.stress_down_usdc
            ),
            (0, 0, 0, 0)
        );
        assert!(market(&w.env, "SOL").open_notional_usdc <= 2);
    }
}

#[test]
fn close_allowed_when_paused() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    buy_ok(&mut w, -20, Side::Long, UNIT);
    let ix = set_paused_ix(&w.env, true);
    send_ok(&mut w.env, vec![ix], "pause");
    expect_code(
        buy(&mut w, -20, Side::Long, UNIT, u64::MAX),
        UnwickedError::Paused,
    );
    close_ok(&mut w, -20, Side::Long, UNIT / 2);
    close_ok(&mut w, -20, Side::Long, UNIT / 2);
    assert_eq!(series(&w.env, "SOL", w.e).slots[0], StrikeSlot::default());
}

#[test]
fn buy_refused_when_series_not_open() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    buy_ok(&mut w, -20, Side::Long, UNIT);
    let key = series_pda("SOL", w.e);
    for status in [STATUS_SETTLING, STATUS_SETTLED] {
        let mut s = series(&w.env, "SOL", w.e);
        s.status = status;
        store_acct(&mut w.env, &key, &s);
        expect_code(
            buy(&mut w, -20, Side::Long, UNIT, u64::MAX),
            UnwickedError::SeriesNotOpen,
        );
        expect_code(
            close(&mut w, -20, Side::Long, UNIT, 0),
            UnwickedError::SeriesNotOpen,
        );
    }
}

#[test]
fn buy_refused_inside_sale_cutoff() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    let key = series_pda("SOL", w.e);
    let mut s = series(&w.env, "SOL", w.e);
    // sales stop at expiry - cutoff
    s.sale_cutoff_secs = w.e - w.t0;
    store_acct(&mut w.env, &key, &s);
    expect_code(
        buy(&mut w, -20, Side::Long, UNIT, u64::MAX),
        UnwickedError::InsideSaleCutoff,
    );
    s.sale_cutoff_secs = w.e - w.t0 - 1;
    store_acct(&mut w.env, &key, &s);
    buy_ok(&mut w, -20, Side::Long, UNIT);
    // closing stays open inside the cutoff
    s = series(&w.env, "SOL", w.e);
    s.sale_cutoff_secs = w.e - w.t0;
    store_acct(&mut w.env, &key, &s);
    close_ok(&mut w, -20, Side::Long, UNIT);
}

#[test]
fn mark_stale_refuses_buy_and_close() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    buy_ok(&mut w, -20, Side::Long, UNIT);
    warp_slots(&mut w.env, MARK_FRESH_SLOTS + 1);
    expect_code(
        buy(&mut w, -20, Side::Long, UNIT, u64::MAX),
        UnwickedError::MarkStale,
    );
    expect_code(
        close(&mut w, -20, Side::Long, UNIT, 0),
        UnwickedError::MarkStale,
    );
    prime_market(&mut w.env.ctx);
    close_ok(&mut w, -20, Side::Long, UNIT);
}

#[test]
fn params_stale_close_still_works_with_wider_spread() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    buy_ok(&mut w, -20, Side::Long, 2 * UNIT);
    let key = market_pda("SOL");
    let mut m = market(&w.env, "SOL");
    m.params_ts = w.t0 - PARAMS_STALE_SECS - 1;
    store_acct(&mut w.env, &key, &m);
    expect_code(
        buy(&mut w, -20, Side::Long, UNIT, u64::MAX),
        UnwickedError::ParamsStale,
    );
    let normal = expect(&w.env, w.e, -20, Side::Long, UNIT, m.spread_bps);
    let wide = expect(&w.env, w.e, -20, Side::Long, UNIT, 2 * m.spread_bps);
    assert!(wide.bid < normal.bid);
    // the slippage bound sees the wider bid
    expect_code(
        close(&mut w, -20, Side::Long, UNIT, wide.bid + 1),
        UnwickedError::SlippageExceeded,
    );
    let usdc0 = token_amount(&w.env, &w.buyer.usdc);
    let meta = close(&mut w, -20, Side::Long, UNIT, wide.bid).unwrap();
    assert_eq!(token_amount(&w.env, &w.buyer.usdc) - usdc0, wide.bid);
    assert_eq!(event::<Closed>(&meta).proceeds, wide.bid);
    // exactly at the staleness bound the params are fresh again
    m.params_ts = w.t0 - PARAMS_STALE_SECS;
    store_acct(&mut w.env, &key, &m);
    let usdc0 = token_amount(&w.env, &w.buyer.usdc);
    close_ok(&mut w, -20, Side::Long, UNIT);
    assert_eq!(token_amount(&w.env, &w.buyer.usdc) - usdc0, normal.bid);
    buy_ok(&mut w, -20, Side::Long, UNIT);
}

#[test]
fn daily_series_allows_20x() {
    let mut w = world();
    // K = 0.95 S (20x) long and K = 1.05 S short are on sale for a day
    for (idx, side) in [
        (-10i16, Side::Long),
        (10, Side::Short),
        (-9, Side::Long),
        (9, Side::Short),
    ] {
        init_mint(&mut w.env, "SOL", w.e, idx, side);
    }
    buy_ok(&mut w, -10, Side::Long, UNIT);
    buy_ok(&mut w, 10, Side::Short, UNIT);
    // past 20x is refused
    expect_code(
        buy(&mut w, -9, Side::Long, UNIT, u64::MAX),
        UnwickedError::LeverageOutOfBounds,
    );
    expect_code(
        buy(&mut w, 9, Side::Short, UNIT, u64::MAX),
        UnwickedError::LeverageOutOfBounds,
    );
}

#[test]
fn weekly_series_caps_leverage_at_10x() {
    let mut w = world();
    let weekly = w.t0 + 7 * DAY;
    let event = w.t0 + 3 * DAY;
    let ixs = vec![
        create_series_kind_ix(&w.env, "SOL", weekly, KIND_WEEKLY, 0, SALE_CUTOFF_LONG_SECS),
        create_series_kind_ix(
            &w.env,
            "SOL",
            event,
            KIND_EVENT,
            w.t0 + DAY,
            SALE_CUTOFF_LONG_SECS,
        ),
    ];
    send_ok(&mut w.env, ixs, "weekly + event series");
    let ix = refresh_nav_ix(&w.env);
    send_ok(&mut w.env, vec![ix], "refresh");
    for expiry in [weekly, event] {
        for (idx, side) in [
            (-10i16, Side::Long),
            (10, Side::Short),
            (-20, Side::Long),
            (20, Side::Short),
        ] {
            init_mint(&mut w.env, "SOL", expiry, idx, side);
        }
        for (idx, side) in [(-10i16, Side::Long), (10, Side::Short)] {
            let ix = buy_ix(&w.env, &w.buyer, "SOL", expiry, idx, side, UNIT, u64::MAX);
            expect_code(
                send(&mut w.env, vec![ix]),
                UnwickedError::LeverageOutOfBounds,
            );
        }
        for (idx, side) in [(-20i16, Side::Long), (20, Side::Short)] {
            let ix = buy_ix(&w.env, &w.buyer, "SOL", expiry, idx, side, UNIT, u64::MAX);
            send_ok(&mut w.env, vec![ix], "10x on a long horizon");
        }
    }
}

#[test]
fn dust_orders_refused_and_rounding_favours_vault() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    // the strike's slot is open, so the $1 minimum applies
    buy_ok(&mut w, -20, Side::Long, UNIT);
    let opened = market(&w.env, "SOL").open_notional_usdc;
    let s = mark_fp(&w.env, "SOL");
    // the smallest qty worth $1 at the mark
    let min_qty = (USDC as u128 * 100_000_000_000_000).div_ceil(s) as u64;
    for qty in [0, 1, 100, min_qty - 1] {
        expect_code(
            buy(&mut w, -20, Side::Long, qty, u64::MAX),
            UnwickedError::BelowMinNotional,
        );
    }
    let spread = market(&w.env, "SOL").spread_bps;
    let x = expect(&w.env, w.e, -20, Side::Long, min_qty, spread);
    assert_eq!(x.notional, USDC);
    let usdc0 = token_amount(&w.env, &w.buyer.usdc);
    buy_ok(&mut w, -20, Side::Long, min_qty);
    let cost = usdc0 - token_amount(&w.env, &w.buyer.usdc);
    // ask rounds up past the model; the bid rounds down below it
    assert_eq!(cost, x.ask);
    assert!(cost > x.model);
    let usdc1 = token_amount(&w.env, &w.buyer.usdc);
    close_ok(&mut w, -20, Side::Long, min_qty);
    let proceeds = token_amount(&w.env, &w.buyer.usdc) - usdc1;
    assert_eq!(proceeds, x.bid);
    assert!(proceeds < x.model && proceeds < cost);
    // the open notional rounds up on the way in and down on the way out
    assert!(market(&w.env, "SOL").open_notional_usdc - opened <= 1);
}

/// The qty worth `usdc` at the mark, rounded up.
fn qty_for(env: &Env, usdc: u64) -> u64 {
    (usdc as u128 * 100_000_000_000_000).div_ceil(mark_fp(env, "SOL")) as u64
}

#[test]
fn new_slot_requires_25_usd() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    let (q1, q25) = (qty_for(&w.env, USDC), qty_for(&w.env, 25 * USDC));
    assert_eq!(MIN_NEW_SLOT_NOTIONAL_USDC, 25 * USDC);
    for qty in [q1, q25 - 1] {
        expect_code(
            buy(&mut w, -20, Side::Long, qty, u64::MAX),
            UnwickedError::BelowMinNotional,
        );
    }
    assert!(series(&w.env, "SOL", w.e).slots.iter().all(|sl| !sl.used));
    buy_ok(&mut w, -20, Side::Long, q25);
    assert_eq!(
        series(&w.env, "SOL", w.e).slots[0],
        StrikeSlot {
            idx: -20,
            used: true,
            long_qty: q25,
            short_qty: 0
        }
    );
    // closed out, the slot is free again and reopening it needs $25 again
    close_ok(&mut w, -20, Side::Long, q25);
    assert_eq!(series(&w.env, "SOL", w.e).slots[0], StrikeSlot::default());
    expect_code(
        buy(&mut w, -20, Side::Long, q25 - 1, u64::MAX),
        UnwickedError::BelowMinNotional,
    );
}

#[test]
fn existing_slot_accepts_1_usd() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    init_mint(&mut w.env, "SOL", w.e, -21, Side::Long);
    let (q1, q25) = (qty_for(&w.env, USDC), qty_for(&w.env, 25 * USDC));
    buy_ok(&mut w, -20, Side::Long, q25);
    expect_code(
        buy(&mut w, -20, Side::Long, q1 - 1, u64::MAX),
        UnwickedError::BelowMinNotional,
    );
    buy_ok(&mut w, -20, Side::Long, q1);
    assert_eq!(series(&w.env, "SOL", w.e).slots[0].long_qty, q25 + q1);
    // a $1 order on another strike would open a slot: refused
    expect_code(
        buy(&mut w, -21, Side::Long, q1, u64::MAX),
        UnwickedError::BelowMinNotional,
    );
}

/// 16 positions on 16 strikes, bought for real.
fn fill_sixteen(w: &mut World) {
    for i in 0..8i16 {
        init_mint(&mut w.env, "SOL", w.e, -10 - i, Side::Long);
        init_mint(&mut w.env, "SOL", w.e, 10 + i, Side::Short);
    }
    for i in 0..8i16 {
        buy_ok(w, -10 - i, Side::Long, UNIT + i as u64);
        buy_ok(w, 10 + i, Side::Short, UNIT / 2 + i as u64);
    }
    let s = series(&w.env, "SOL", w.e);
    assert!(s.slots.iter().all(|sl| sl.used));
}

#[test]
fn seventeenth_strike_refused() {
    let mut w = world();
    fill_sixteen(&mut w);
    init_mint(&mut w.env, "SOL", w.e, -30, Side::Long);
    expect_code(
        buy(&mut w, -30, Side::Long, UNIT, u64::MAX),
        UnwickedError::StrikeSlotsFull,
    );
    // strikes already in the book still sell
    buy_ok(&mut w, -10, Side::Long, UNIT);
    // closing one strike out frees its slot for the new one
    close_ok(&mut w, 17, Side::Short, UNIT / 2 + 7);
    buy_ok(&mut w, -30, Side::Long, UNIT);
    let s = series(&w.env, "SOL", w.e);
    assert!(s
        .slots
        .iter()
        .any(|sl| sl.idx == -30 && sl.long_qty == UNIT));
    assert!(!s.slots.iter().any(|sl| sl.used && sl.idx == 17));
}

#[test]
fn update_series_cu_under_limit() {
    let mut w = world();
    fill_sixteen(&mut w);
    let before = series(&w.env, "SOL", w.e);
    let ix = update_series_ix(&w.env, "SOL", w.e);
    let cu = send_ok(&mut w.env, vec![ix], "update_series").compute_units_consumed;
    eprintln!("update_series, 16 bought slots: {cu} CU");
    assert!(cu < 1_400_000, "update_series CU {cu}");
    // the incremental caches of the 16 buys agree with the full recompute
    // (each buy floors its own values: at most 1 micro-USDC apart per buy)
    let after = series(&w.env, "SOL", w.e);
    assert!(after.liability_usdc.abs_diff(before.liability_usdc) <= 16);
    assert!(after.stress_up_usdc.abs_diff(before.stress_up_usdc) <= 16);
    assert!(after.stress_down_usdc.abs_diff(before.stress_down_usdc) <= 16);
    assert!(after.net_delta_fp.abs_diff(before.net_delta_fp) <= 16);
}

#[test]
fn buy_refused_over_open_notional_cap() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    let s = series(&w.env, "SOL", w.e);
    let one = notional_usdc(UNIT, s.ref_price, Rounding::Ceil).unwrap();
    let ix = update_market_ix(&w.env, "SOL", |a| a.max_open_notional_usdc = 2 * one - 1);
    send_ok(&mut w.env, vec![ix], "cap");
    buy_ok(&mut w, -20, Side::Long, UNIT);
    expect_code(
        buy(&mut w, -20, Side::Long, UNIT, u64::MAX),
        UnwickedError::NotionalCapExceeded,
    );
    let ix = update_market_ix(&w.env, "SOL", |a| a.max_open_notional_usdc = 2 * one);
    send_ok(&mut w.env, vec![ix], "cap + 1");
    buy_ok(&mut w, -20, Side::Long, UNIT);
    // closing frees capacity pro rata
    close_ok(&mut w, -20, Side::Long, UNIT);
    buy_ok(&mut w, -20, Side::Long, UNIT);
}

#[test]
fn buy_refused_on_stale_nav() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    warp_slots(&mut w.env, NAV_FRESH_SLOTS + 1);
    prime_market(&mut w.env.ctx);
    expect_code(
        buy(&mut w, -20, Side::Long, UNIT, u64::MAX),
        UnwickedError::NavStale,
    );
    let ixs = vec![update_series_ix(&w.env, "SOL", w.e), refresh_nav_ix(&w.env)];
    send_ok(&mut w.env, ixs, "update + refresh");
    buy_ok(&mut w, -20, Side::Long, UNIT);
    // closing never needs the NAV
    warp_slots(&mut w.env, NAV_FRESH_SLOTS + 1);
    prime_market(&mut w.env.ctx);
    close_ok(&mut w, -20, Side::Long, UNIT);
}

/// A buy into an empty series whose cache aged past the window: the buy
/// reads the NAV and the vault's stress, never the series cache, so the
/// stale (here: garbage) cache neither helps nor blocks it. The series'
/// book is then this one position, so the buy writes its values as the
/// whole cache and stamps `cache_slot`: `refresh_nav` and a deposit go
/// through at once, with no `update_series`, and the cache is bit for bit
/// what `update_series` computes in the same slot. A later buy into the
/// (now non-empty) series adds to the cache and leaves `cache_slot` alone.
#[test]
fn first_buy_into_empty_series_stamps_its_cache() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    let key = series_pda("SOL", w.e);
    // a leftover cache whose stress alone would break the 30% cap
    let mut s = series(&w.env, "SOL", w.e);
    s.liability_usdc = 500 * USDC;
    s.stress_up_usdc = 5_000 * USDC;
    s.stress_down_usdc = 500 * USDC;
    s.net_delta_fp = 40 * unwicked::math::fixed::FP as i128;
    store_acct(&mut w.env, &key, &s);
    warp_slots(&mut w.env, CACHE_FRESH_SLOTS + 10);
    prime_market(&mut w.env.ctx);
    let ix = refresh_nav_ix(&w.env);
    send_ok(
        &mut w.env,
        vec![ix],
        "refresh_nav over a stale empty series",
    );
    let s0 = series(&w.env, "SOL", w.e);
    assert!(s0.is_empty());
    assert!(current_slot(&w.env) - s0.cache_slot > CACHE_FRESH_SLOTS);
    let v0 = vault(&w.env);
    assert_eq!((v0.stress_loss_usdc, v0.nav_usdc), (0, LP_USDC));

    let meta = buy_ok(&mut w, -20, Side::Long, UNIT);
    let s = series(&w.env, "SOL", w.e);
    assert!(!s.is_empty());
    assert_eq!(s.cache_slot, current_slot(&w.env), "the first buy stamps");
    // the cache is the trade's own values: the leftover is gone
    let ev: Bought = event(&meta);
    assert_eq!(s.liability_usdc, ev.model);
    assert!(s.stress_up_usdc > s.liability_usdc && s.stress_up_usdc < 1_000 * USDC);
    assert!(s.net_delta_fp > 0 && s.net_delta_fp < unwicked::math::fixed::FP as i128);
    // the trade's own stress went on the vault's (0 from the refresh)
    assert_eq!(
        vault(&w.env).stress_loss_usdc,
        s.stress_up_usdc - s.liability_usdc
    );

    // refresh_nav and a deposit work at once, no update_series
    let ix = refresh_nav_ix(&w.env);
    send_ok(
        &mut w.env,
        vec![ix],
        "refresh_nav right after the first buy",
    );
    let v = vault(&w.env);
    assert_eq!(v.nav_min_cache_slot, s.cache_slot);
    assert_eq!(v.stress_loss_usdc, s.stress_up_usdc - s.liability_usdc);
    let admin = w.env.admin;
    let lp = new_lp(&mut w.env, admin, 100 * USDC);
    let ixs = vec![refresh_nav_ix(&w.env), deposit_ix(&lp, 100 * USDC, 0)];
    send_ok(
        &mut w.env,
        ixs,
        "refresh + deposit right after the first buy",
    );

    // bit for bit what update_series computes at this mark, in this slot
    let ix = update_series_ix(&w.env, "SOL", w.e);
    send_ok(&mut w.env, vec![ix], "update_series in the same slot");
    let u = series(&w.env, "SOL", w.e);
    assert_eq!(
        (
            u.net_delta_fp,
            u.liability_usdc,
            u.stress_up_usdc,
            u.stress_down_usdc,
            u.cache_slot
        ),
        (
            s.net_delta_fp,
            s.liability_usdc,
            s.stress_up_usdc,
            s.stress_down_usdc,
            s.cache_slot
        )
    );

    // a later buy into the series with a position: added, not stamped
    warp_slots(&mut w.env, CACHE_FRESH_SLOTS + 10);
    prime_market(&mut w.env.ctx);
    let ix = refresh_nav_ix(&w.env);
    expect_code(send(&mut w.env, vec![ix]), UnwickedError::CacheStale);
    let ixs = vec![update_series_ix(&w.env, "SOL", w.e), refresh_nav_ix(&w.env)];
    send_ok(&mut w.env, ixs, "update + refresh");
    let before = series(&w.env, "SOL", w.e);
    warp_slots(&mut w.env, 2);
    let meta = buy_ok(&mut w, -20, Side::Long, UNIT);
    let after = series(&w.env, "SOL", w.e);
    assert_eq!(
        after.cache_slot, before.cache_slot,
        "a later buy never stamps"
    );
    assert_eq!(
        after.liability_usdc,
        before.liability_usdc + event::<Bought>(&meta).model
    );
}

#[test]
fn consecutive_buys_accumulate_stress() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    let qty = 10 * UNIT;
    buy_ok(&mut w, -20, Side::Long, qty);
    let one = vault(&w.env).stress_loss_usdc;
    assert!(one > 0);
    // a NAV whose 30% cap holds 1.5 such trades
    let key = pda(&[VAULT_SEED]);
    let mut v = vault(&w.env);
    v.nav_usdc = one * 3 / 2 * BPS / STRESS_CAP_BPS as u64;
    store_acct(&mut w.env, &key, &v);
    expect_code(
        buy(&mut w, -20, Side::Long, qty, u64::MAX),
        UnwickedError::StressCapExceeded,
    );
    // the same trade alone fits: the first one's stress is what blocks it
    v.stress_loss_usdc = 0;
    store_acct(&mut w.env, &key, &v);
    buy_ok(&mut w, -20, Side::Long, qty);
    assert_eq!(vault(&w.env).stress_loss_usdc, one);
}

#[test]
fn slippage_bound_is_exact() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    let x = expect(&w.env, w.e, -20, Side::Long, UNIT, 0);
    expect_code(
        buy(&mut w, -20, Side::Long, UNIT, x.ask - 1),
        UnwickedError::SlippageExceeded,
    );
    buy(&mut w, -20, Side::Long, UNIT, x.ask).expect("max cost = ask");
}

/// The handler's own steps around the mark read: Paused, SeriesNotOpen,
/// InsideSaleCutoff, then MarkStale, then ParamsStale (the rest of the
/// order is unit-tested on the pure quote).
#[test]
fn buy_refusal_order_around_the_mark_read() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    let (skey, mkey) = (series_pda("SOL", w.e), market_pda("SOL"));
    let ix = set_paused_ix(&w.env, true);
    send_ok(&mut w.env, vec![ix], "pause");
    let mut s = series(&w.env, "SOL", w.e);
    s.status = STATUS_SETTLING;
    s.sale_cutoff_secs = w.e - w.t0;
    store_acct(&mut w.env, &skey, &s);
    let mut m = market(&w.env, "SOL");
    m.params_ts = w.t0 - PARAMS_STALE_SECS - 1;
    store_acct(&mut w.env, &mkey, &m);
    warp_slots(&mut w.env, MARK_FRESH_SLOTS + 1);

    let try_buy = |w: &mut World| buy(w, -20, Side::Long, UNIT, u64::MAX);
    expect_code(try_buy(&mut w), UnwickedError::Paused);
    let ix = set_paused_ix(&w.env, false);
    send_ok(&mut w.env, vec![ix], "unpause");
    expect_code(try_buy(&mut w), UnwickedError::SeriesNotOpen);
    s.status = STATUS_OPEN;
    store_acct(&mut w.env, &skey, &s);
    expect_code(try_buy(&mut w), UnwickedError::InsideSaleCutoff);
    s.sale_cutoff_secs = SALE_CUTOFF_DAILY_SECS;
    store_acct(&mut w.env, &skey, &s);
    expect_code(try_buy(&mut w), UnwickedError::MarkStale);
    prime_market(&mut w.env.ctx);
    expect_code(try_buy(&mut w), UnwickedError::ParamsStale);
    m.params_ts = w.t0;
    store_acct(&mut w.env, &mkey, &m);
    let ixs = vec![update_series_ix(&w.env, "SOL", w.e), refresh_nav_ix(&w.env)];
    send_ok(&mut w.env, ixs, "update + refresh");
    try_buy(&mut w).expect("all clear");
}

#[test]
fn close_refused_without_idle_usdc_moves_nothing() {
    let mut w = world();
    init_mint(&mut w.env, "SOL", w.e, -20, Side::Long);
    buy_ok(&mut w, -20, Side::Long, UNIT);
    let spread = market(&w.env, "SOL").spread_bps;
    let x = expect(&w.env, w.e, -20, Side::Long, UNIT, spread);
    // idle USDC all owed to redeemers but proceeds - 1
    let vault_usdc = pda(&[VAULT_USDC_SEED]);
    let idle = token_amount(&w.env, &vault_usdc);
    let key = pda(&[VAULT_SEED]);
    let mut v = vault(&w.env);
    v.pending_payouts = idle - x.bid + 1;
    store_acct(&mut w.env, &key, &v);
    let pos = position_account(&w.buyer.key, "SOL", w.e, -20, Side::Long);
    expect_code(
        close(&mut w, -20, Side::Long, UNIT, 0),
        UnwickedError::InsufficientLiquidity,
    );
    assert_eq!(token_amount(&w.env, &pos), UNIT);
    assert_eq!(token_amount(&w.env, &vault_usdc), idle);
    v.pending_payouts = idle - x.bid;
    store_acct(&mut w.env, &key, &v);
    close_ok(&mut w, -20, Side::Long, UNIT);
    assert_eq!(token_amount(&w.env, &pos), 0);
    assert_eq!(token_amount(&w.env, &vault_usdc), idle - x.bid);
}
