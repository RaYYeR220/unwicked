#![cfg(feature = "localnet-debug")]
// LiteSVM's failed-transaction metadata is a large error type.
#![allow(clippy::result_large_err)]
//! Sampled settlement and `redeem` inside the Phoenix fixture.
//!
//!   anchor build --tools-version v1.52 --arch v0 -- --features localnet-debug
//!   cargo test -p unwicked --features localnet-debug --test settle -- --nocapture
//!
//! Series here expire one hour after creation (the shortest allowed), so
//! the clock moves little: buys happen at `t0`, samples from the expiry on,
//! at the start of their 20 s buckets. Slots only move when a test warps
//! them: `sample_at` warps one slot before its oracle push, so every sample
//! reads a newer print.
mod common;

use anchor_lang::solana_program::clock::Clock;
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::solana_program::pubkey::Pubkey;
use anchor_lang::{AnchorDeserialize, Discriminator, InstructionData, ToAccountMetas};
use common::phoenix_fixture::*;
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use unwicked::constants::*;
use unwicked::errors::UnwickedError;
use unwicked::events::{Redeemed, SampleRecorded, Settled};
use unwicked::math::bs::Side;
use unwicked::math::quote::strike_at;
use unwicked::phoenix::read::{parse_map_entry, qlpbl_to_fp};
use unwicked::state::{Config, Market, Series, StrikeSlot, Vault};

const USDC: u64 = 1_000_000;
const LP_USDC: u64 = 10_000 * USDC;
const BUYER_USDC: u64 = 10_000 * USDC;
/// qty (1e-8 underlying) * price (FP 1e12) -> micro-USDC.
const QTY_PRICE_TO_USDC: u128 = 100_000_000_000_000;

type Sent = Result<TransactionMetadata, FailedTransactionMetadata>;

// ---- helpers ------------------------------------------------------------

struct Buyer {
    key: Pubkey,
    usdc: Pubkey,
}

struct World {
    env: Env,
    t0: i64,
    /// Daily SOL series expiry (t0 + 1 h).
    e: i64,
    buyer: Buyer,
}

fn set_now(env: &mut Env, ts: i64) {
    let mut c = env.ctx.svm.get_sysvar::<Clock>();
    c.unix_timestamp = ts;
    env.ctx.svm.set_sysvar(&c);
}

fn vault(env: &Env) -> Vault {
    load_acct(env, &pda(&[VAULT_SEED]))
}

fn config(env: &Env) -> Config {
    load_acct(env, &pda(&[CONFIG_SEED]))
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

fn mint_supply(env: &Env, mint: &Pubkey) -> u64 {
    let d = env.ctx.account_data(mint);
    u64::from_le_bytes(d[36..44].try_into().unwrap())
}

fn pos_pda(series: &Pubkey, idx: i16, side: Side) -> Pubkey {
    pda(&[POS_SEED, series.as_ref(), &idx.to_le_bytes(), &[side as u8]])
}

fn position_account(owner: &Pubkey, expiry: i64, idx: i16, side: Side) -> Pubkey {
    let mint = pos_pda(&series_pda("SOL", expiry), idx, side);
    ata_of(owner, &mint, &anchor_spl::token_2022::ID)
}

fn create_series_ix_cutoff(env: &Env, expiry: i64) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::CreateSeries {
            signer: env.admin,
            config: pda(&[CONFIG_SEED]),
            market: market_pda("SOL"),
            series: series_pda("SOL", expiry),
            perp_asset_map: addr(&a.perp_asset_map),
            global_config: addr(&a.global_config),
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::CreateSeries {
            expiry_ts: expiry,
            kind: KIND_DAILY,
            label: [0u8; 24],
            event_ts: 0,
            event_var_ppm: 0,
            sale_cutoff_secs: SALE_CUTOFF_DAILY_SECS,
        }
        .data(),
    }
}

fn init_mint(env: &mut Env, expiry: i64, idx: i16, side: Side) {
    let series = series_pda("SOL", expiry);
    let ix = Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::InitPositionMint {
            payer: env.admin,
            series,
            market: market_pda("SOL"),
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

fn buy_ix(env: &Env, buyer: &Buyer, expiry: i64, idx: i16, side: Side, qty: u64) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    let series = series_pda("SOL", expiry);
    let mint = pos_pda(&series, idx, side);
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::Buy {
            buyer: buyer.key,
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            vault_usdc: pda(&[VAULT_USDC_SEED]),
            market: market_pda("SOL"),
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
            max_cost_usdc: u64::MAX,
        }
        .data(),
    }
}

fn close_ix(env: &Env, holder: &Buyer, expiry: i64, idx: i16, side: Side, qty: u64) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    let series = series_pda("SOL", expiry);
    let mint = pos_pda(&series, idx, side);
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::Close {
            holder: holder.key,
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            vault_usdc: pda(&[VAULT_USDC_SEED]),
            market: market_pda("SOL"),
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
            min_proceeds_usdc: 0,
        }
        .data(),
    }
}

fn record_sample_ix(env: &Env, sampler: Pubkey, expiry: i64) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::RecordSample {
            sampler,
            config: pda(&[CONFIG_SEED]),
            market: market_pda("SOL"),
            series: series_pda("SOL", expiry),
            perp_asset_map: addr(&a.perp_asset_map),
            global_config: addr(&a.global_config),
        }
        .to_account_metas(None),
        data: unwicked::instruction::RecordSample {}.data(),
    }
}

fn finalize_ix(expiry: i64) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::FinalizeSettlement {
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            market: market_pda("SOL"),
            series: series_pda("SOL", expiry),
        }
        .to_account_metas(None),
        data: unwicked::instruction::FinalizeSettlement {}.data(),
    }
}

fn redeem_ix(holder: &Buyer, expiry: i64, idx: i16, side: Side, qty: u64) -> Instruction {
    let series = series_pda("SOL", expiry);
    let mint = pos_pda(&series, idx, side);
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::Redeem {
            holder: holder.key,
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            vault_usdc: pda(&[VAULT_USDC_SEED]),
            series,
            position_mint: mint,
            holder_position: ata_of(&holder.key, &mint, &anchor_spl::token_2022::ID),
            holder_usdc: holder.usdc,
            token_program: anchor_spl::token::ID,
            token_2022_program: anchor_spl::token_2022::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::Redeem {
            strike_idx: idx,
            side,
            qty,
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

/// Fixture + a daily SOL series expiring in one hour + a $10k vault + a
/// buyer holding $10k. The hedger's own USDC is zeroed so NAV = deposits.
fn world() -> World {
    let mut env = setup();
    let hedger_usdc = env.hedger_usdc;
    set_token_amount(&mut env, &hedger_usdc, 0);
    let t0 = now_ts(&env);
    let e = t0 + MIN_EXPIRY_SECS;
    let ix = create_series_ix_cutoff(&env, e);
    send_ok(&mut env, vec![ix], "create_series");
    let admin = env.admin;
    let lp = new_lp(&mut env, admin, LP_USDC);
    let ixs = vec![refresh_nav_ix(&env), deposit_ix(&lp, LP_USDC, 0)];
    send_ok(&mut env, ixs, "refresh + deposit");
    let buyer = new_buyer(&mut env, "buyer", BUYER_USDC);
    World { env, t0, e, buyer }
}

fn buy_ok(w: &mut World, idx: i16, side: Side, qty: u64) -> TransactionMetadata {
    let ix = buy_ix(&w.env, &w.buyer, w.e, idx, side, qty);
    send_ok(&mut w.env, vec![ix], "buy")
}

/// `record_sample` signed by the admin (also the keeper here).
fn sample(w: &mut World) -> Sent {
    let ix = record_sample_ix(&w.env, w.env.admin, w.e);
    send(&mut w.env, vec![ix])
}

fn sample_by(w: &mut World, sampler: Pubkey) -> Sent {
    let ix = record_sample_ix(&w.env, sampler, w.e);
    send(&mut w.env, vec![ix])
}

/// Slot of the fixture's current SOL mark.
fn mark_slot(env: &Env) -> u64 {
    let map = env
        .ctx
        .account_data(&addr(&env.ctx.fixture.addresses.perp_asset_map));
    parse_map_entry(&map, asset_index(&env.ctx, "SOL"))
        .unwrap()
        .mark_slot
}

/// A new SOL print one slot later.
fn push(w: &mut World, price_usd: f64) {
    warp_slots(&mut w.env, 1);
    w.env.ctx.move_market_price_usd("SOL", price_usd);
}

fn finalize(w: &mut World) -> Sent {
    send(&mut w.env, vec![finalize_ix(w.e)])
}

fn redeem(w: &mut World, idx: i16, side: Side, qty: u64) -> Sent {
    let ix = redeem_ix(&w.buyer, w.e, idx, side, qty);
    send(&mut w.env, vec![ix])
}

fn ok(r: Sent, label: &str) -> TransactionMetadata {
    r.unwrap_or_else(|e| panic!("{label} failed: {:?}\n{}", e.err, e.meta.logs.join("\n")))
}

/// Move SOL to `price_usd` at `dt` seconds after the expiry, record a
/// sample there and return the mark the program read (FP) with the
/// transaction.
fn sample_at(w: &mut World, dt: i64, price_usd: f64) -> (u128, TransactionMetadata) {
    let ts = w.e + dt;
    set_now(&mut w.env, ts);
    push(w, price_usd);
    let mark = mark_fp(&w.env, "SOL");
    let meta = ok(sample(w), "record_sample");
    (mark, meta)
}

/// Three samples at 20 s gaps from the expiry at `prices`, then finalize at
/// `expiry + SETTLE_WINDOW_SECS`. Returns the marks read and the finalize.
fn settle_at(w: &mut World, prices: [f64; 3]) -> ([u128; 3], TransactionMetadata) {
    let mut marks = [0u128; 3];
    for (i, p) in prices.into_iter().enumerate() {
        marks[i] = sample_at(w, i as i64 * SETTLE_MIN_SAMPLE_GAP_SECS, p).0;
    }
    set_now(&mut w.env, w.e + SETTLE_WINDOW_SECS);
    let meta = ok(finalize(w), "finalize_settlement");
    (marks, meta)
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

/// floor(qty * max(0, S - K) / 1e14) for a long, max(0, K - S) for a short.
fn payoff(side: Side, k: u128, s: u128, qty: u64) -> u64 {
    let per = match side {
        Side::Long => s.saturating_sub(k),
        Side::Short => k.saturating_sub(s),
    };
    (qty as u128 * per / QTY_PRICE_TO_USDC) as u64
}

fn strike(w: &World, idx: i16) -> u128 {
    let s = series(&w.env, "SOL", w.e);
    strike_at(s.ref_price, idx, s.spacing_bps).unwrap()
}

// ---- tests --------------------------------------------------------------

#[test]
fn full_lifecycle_settles_and_pays() {
    let mut w = world();
    init_mint(&mut w.env, w.e, -20, Side::Long);
    let qty = 2 * UNIT;
    buy_ok(&mut w, -20, Side::Long, qty);
    let k = strike(&w, -20);
    let skey = series_pda("SOL", w.e);
    let s0 = series(&w.env, "SOL", w.e);
    let m0 = market(&w.env, "SOL");
    let v0 = vault(&w.env);
    let live0 = config(&w.env).total_live_series;
    assert_eq!(m0.live_series[0], skey);

    // three samples at 20 s gaps, a fresh oracle push before each
    let mut marks = vec![];
    let mut sample_cu = vec![];
    for (i, p) in [160.0, 161.0, 162.5].into_iter().enumerate() {
        let ts = w.e + 20 * i as i64;
        let (mark, meta) = sample_at(&mut w, 20 * i as i64, p);
        let ev: SampleRecorded = event(&meta);
        assert_eq!(
            (ev.series, ev.mark, ev.samples, ev.bucket, ev.ts),
            (skey, mark, i as u8 + 1, i as u64, ts)
        );
        assert_eq!(ev.mark_slot, mark_slot(&w.env));
        let s = series(&w.env, "SOL", w.e);
        assert_eq!(s.status, STATUS_SETTLING);
        assert_eq!(s.sample_count, i as u8 + 1);
        assert_eq!(s.last_sample_ts, ts);
        marks.push(mark);
        sample_cu.push(our_cu(&meta));
    }
    let sum: u128 = marks.iter().sum();
    assert_eq!(series(&w.env, "SOL", w.e).samples_sum, sum);
    let settle = sum / 3;
    let want = payoff(Side::Long, k, settle, qty);
    assert!(want > 50 * USDC, "deep in the money: {want}");

    // the window closes 300 s after expiry
    set_now(&mut w.env, w.e + SETTLE_WINDOW_SECS - 1);
    expect_code(finalize(&mut w), UnwickedError::NotEnoughSamples);
    set_now(&mut w.env, w.e + SETTLE_WINDOW_SECS);
    let fin = ok(finalize(&mut w), "finalize");
    let ev: Settled = event(&fin);
    assert_eq!(
        (ev.series, ev.settle_price, ev.samples, ev.total_payout),
        (skey, settle, 3, want)
    );

    let s = series(&w.env, "SOL", w.e);
    assert_eq!(s.status, STATUS_SETTLED);
    assert_eq!(s.settle_price, settle);
    assert_eq!(
        (
            s.net_delta_fp,
            s.liability_usdc,
            s.stress_up_usdc,
            s.stress_down_usdc
        ),
        (0, 0, 0, 0)
    );
    assert_eq!(s.slots, s0.slots, "slots keep the outstanding qty");
    let m = market(&w.env, "SOL");
    assert!(!m.live_series.contains(&skey));
    assert_eq!(m.live_series[0], Pubkey::default(), "cleared in place");
    let released = (qty as u128 * s0.ref_price / QTY_PRICE_TO_USDC) as u64;
    assert_eq!(m.open_notional_usdc, m0.open_notional_usdc - released);
    assert!(m.open_notional_usdc <= 1, "only the buy's rounding remains");
    assert_eq!(config(&w.env).total_live_series, live0 - 1);
    let v = vault(&w.env);
    assert_eq!(v.pending_payouts, v0.pending_payouts + want);
    // the stored NAV moves as refresh_nav would: the cached liability is
    // gone, the payout is owed
    assert_eq!(
        v.nav_usdc as i128,
        v0.nav_usdc as i128 + s0.liability_usdc as i128 - want as i128
    );
    // refresh_nav takes the new (empty) live set
    let ix = refresh_nav_ix(&w.env);
    let r = ok(send(&mut w.env, vec![ix]), "refresh_nav");
    assert!(r.compute_units_consumed > 0);
    expect_code(finalize(&mut w), UnwickedError::AlreadySettled);

    // redeem pays q * (S - K), floored
    let vault_usdc = pda(&[VAULT_USDC_SEED]);
    let pos = position_account(&w.buyer.key, w.e, -20, Side::Long);
    let mint = pos_pda(&skey, -20, Side::Long);
    let (usdc0, idle0) = (
        token_amount(&w.env, &w.buyer.usdc),
        token_amount(&w.env, &vault_usdc),
    );
    let red = ok(redeem(&mut w, -20, Side::Long, qty), "redeem");
    let ev: Redeemed = event(&red);
    assert_eq!(
        (
            ev.series,
            ev.idx,
            ev.side,
            ev.qty,
            ev.payout,
            ev.settle_price
        ),
        (skey, -20, Side::Long as u8, qty, want, settle)
    );
    assert_eq!(token_amount(&w.env, &w.buyer.usdc), usdc0 + want);
    assert_eq!(token_amount(&w.env, &vault_usdc), idle0 - want);
    assert_eq!(token_amount(&w.env, &pos), 0);
    assert_eq!(mint_supply(&w.env, &mint), 0);
    assert_eq!(vault(&w.env).pending_payouts, v0.pending_payouts);
    assert_eq!(series(&w.env, "SOL", w.e).slots[0], StrikeSlot::default());

    eprintln!(
        "CU record_sample {:?} | finalize (1 slot) {} | redeem {}",
        sample_cu,
        our_cu(&fin),
        our_cu(&red)
    );
}

#[test]
fn no_settlement_with_two_samples() {
    let mut w = world();
    init_mint(&mut w.env, w.e, -20, Side::Long);
    buy_ok(&mut w, -20, Side::Long, UNIT);
    // nothing before the expiry
    set_now(&mut w.env, w.e - 1);
    expect_code(sample(&mut w), UnwickedError::SettlementNotReady);
    expect_code(
        redeem(&mut w, -20, Side::Long, UNIT),
        UnwickedError::SettlementNotReady,
    );
    expect_code(finalize(&mut w), UnwickedError::NotEnoughSamples);

    sample_at(&mut w, 0, 151.0);
    sample_at(&mut w, 20, 152.0);
    // settling, not settled: redeem still waits
    expect_code(
        redeem(&mut w, -20, Side::Long, UNIT),
        UnwickedError::SettlementNotReady,
    );
    set_now(&mut w.env, w.e + SETTLE_WINDOW_SECS);
    expect_code(finalize(&mut w), UnwickedError::NotEnoughSamples);
    set_now(&mut w.env, w.e + 10 * SETTLE_WINDOW_SECS);
    expect_code(finalize(&mut w), UnwickedError::NotEnoughSamples);
    let s = series(&w.env, "SOL", w.e);
    assert_eq!((s.status, s.sample_count), (STATUS_SETTLING, 2));
    assert!(market(&w.env, "SOL")
        .live_series
        .contains(&series_pda("SOL", w.e)));

    // after the window a late sample still counts while short of three
    let late = w.e + 10 * SETTLE_WINDOW_SECS + 1;
    sample_at(&mut w, 10 * SETTLE_WINDOW_SECS + 1, 153.0);
    ok(finalize(&mut w), "finalize");
    assert_eq!(series(&w.env, "SOL", w.e).sample_count, 3);
    expect_code(finalize(&mut w), UnwickedError::AlreadySettled);
    set_now(&mut w.env, late + 60);
    expect_code(sample(&mut w), UnwickedError::AlreadySettled);
}

#[test]
fn sample_outside_accept_window_refused() {
    let mut w = world();
    // a position: an empty series would settle without waiting for the window
    init_mint(&mut w.env, w.e, -20, Side::Long);
    buy_ok(&mut w, -20, Side::Long, UNIT);
    let accept = SETTLE_SAMPLE_ACCEPT_SECS;
    let gap = SETTLE_MIN_SAMPLE_GAP_SECS;
    // bucket 0 takes samples in [e, e + 5) only (the clock only moves on:
    // Phoenix refuses oracle pushes that go back in time)
    for dt in [accept, gap - 1] {
        set_now(&mut w.env, w.e + dt);
        push(&mut w, 150.0);
        expect_code(sample(&mut w), UnwickedError::SampleTooSoon);
    }
    assert_eq!(series(&w.env, "SOL", w.e).sample_count, 0);
    // bucket 1: its last accepted second
    sample_at(&mut w, gap + accept - 1, 150.1);
    // bucket 2, one second late
    set_now(&mut w.env, w.e + 2 * gap + accept);
    push(&mut w, 150.2);
    expect_code(sample(&mut w), UnwickedError::SampleTooSoon);
    // a stale mark outside the accept window: the mark is checked first
    warp_slots(&mut w.env, MARK_FRESH_SLOTS + 1);
    set_now(&mut w.env, w.e + 3 * gap - 1);
    expect_code(sample(&mut w), UnwickedError::MarkStale);
    push(&mut w, 150.4);
    expect_code(sample(&mut w), UnwickedError::SampleTooSoon);
    set_now(&mut w.env, w.e + 3 * gap);
    ok(sample(&mut w), "second sample");
    sample_at(&mut w, 4 * gap, 150.5);
    let s = series(&w.env, "SOL", w.e);
    assert_eq!((s.sample_count, s.last_sample_bucket), (3, 4));
    // three samples, but the window is still open
    set_now(&mut w.env, w.e + SETTLE_WINDOW_SECS - 1);
    expect_code(finalize(&mut w), UnwickedError::NotEnoughSamples);
    set_now(&mut w.env, w.e + SETTLE_WINDOW_SECS);
    ok(finalize(&mut w), "finalize");
}

#[test]
fn one_sample_per_bucket() {
    let mut w = world();
    let gap = SETTLE_MIN_SAMPLE_GAP_SECS;
    sample_at(&mut w, 0, 150.0);
    // the same bucket again, inside its accept window, on a newer print
    set_now(&mut w.env, w.e + 3);
    push(&mut w, 151.0);
    expect_code(sample(&mut w), UnwickedError::SampleTooSoon);
    let s = series(&w.env, "SOL", w.e);
    assert_eq!((s.sample_count, s.last_sample_bucket), (1, 0));
    sample_at(&mut w, gap + 4, 151.0);
    set_now(&mut w.env, w.e + gap + 4);
    push(&mut w, 152.0);
    expect_code(sample(&mut w), UnwickedError::SampleTooSoon);
    // buckets can be skipped
    sample_at(&mut w, 4 * gap, 152.0);
    let s = series(&w.env, "SOL", w.e);
    assert_eq!((s.sample_count, s.last_sample_bucket), (3, 4));
    // the last bucket of the window (14) still counts
    sample_at(&mut w, SETTLE_WINDOW_SECS - gap, 153.0);
    assert_eq!(series(&w.env, "SOL", w.e).last_sample_bucket, 14);
    set_now(&mut w.env, w.e + SETTLE_WINDOW_SECS);
    let fin = ok(finalize(&mut w), "finalize");
    assert_eq!(event::<Settled>(&fin).samples, 4);
}

#[test]
fn sample_needs_newer_mark_slot() {
    let mut w = world();
    let gap = SETTLE_MIN_SAMPLE_GAP_SECS;
    sample_at(&mut w, 0, 150.0);
    let first = mark_slot(&w.env);
    assert_eq!(series(&w.env, "SOL", w.e).last_sample_mark_slot, first);
    // next bucket, same print: refused
    set_now(&mut w.env, w.e + gap);
    expect_code(sample(&mut w), UnwickedError::SampleTooSoon);
    // a later slot without a new print is still the same print
    warp_slots(&mut w.env, 1);
    expect_code(sample(&mut w), UnwickedError::SampleTooSoon);
    assert_eq!(mark_slot(&w.env), first);
    // a new print counts
    w.env.ctx.move_market_price_usd("SOL", 150.5);
    assert!(mark_slot(&w.env) > first);
    ok(sample(&mut w), "sample on a newer print");
    let s = series(&w.env, "SOL", w.e);
    assert_eq!(s.sample_count, 2);
    assert_eq!(s.last_sample_mark_slot, mark_slot(&w.env));
}

#[test]
fn late_sample_requires_keeper() {
    let mut w = world();
    let gap = SETTLE_MIN_SAMPLE_GAP_SECS;
    let anyone = w.buyer.key;
    // inside the window anyone samples
    set_now(&mut w.env, w.e);
    push(&mut w, 150.0);
    ok(sample_by(&mut w, anyone), "in-window sample by anyone");
    // the keeper was down for the rest of it: late samples are the keeper's
    let late = w.e + SETTLE_WINDOW_SECS;
    set_now(&mut w.env, late);
    push(&mut w, 151.0);
    expect_code(sample_by(&mut w, anyone), UnwickedError::Unauthorized);
    ok(sample(&mut w), "late sample by the keeper/admin");
    // a separate keeper key works too
    let ckey = pda(&[CONFIG_SEED]);
    let mut c = config(&w.env);
    c.keeper = anyone;
    store_acct(&mut w.env, &ckey, &c);
    set_now(&mut w.env, late + gap);
    push(&mut w, 152.0);
    let stranger = w.env.ctx.add_signer("stranger", 1_000_000_000);
    expect_code(sample_by(&mut w, stranger), UnwickedError::Unauthorized);
    ok(sample_by(&mut w, anyone), "late sample by the keeper");
    assert_eq!(series(&w.env, "SOL", w.e).sample_count, 3);
    ok(finalize(&mut w), "finalize");
}

#[test]
fn record_sample_refused_when_paused() {
    let mut w = world();
    init_mint(&mut w.env, w.e, -20, Side::Long);
    buy_ok(&mut w, -20, Side::Long, UNIT);
    let ix = set_paused_ix(&w.env, true);
    send_ok(&mut w.env, vec![ix], "pause");
    // refused first, even before the expiry
    set_now(&mut w.env, w.e - 1);
    expect_code(sample(&mut w), UnwickedError::Paused);
    set_now(&mut w.env, w.e);
    push(&mut w, 157.0);
    expect_code(sample(&mut w), UnwickedError::Paused);
    let ix = set_paused_ix(&w.env, false);
    send_ok(&mut w.env, vec![ix], "unpause");
    for i in 0..3 {
        sample_at(&mut w, i * SETTLE_MIN_SAMPLE_GAP_SECS, 157.0);
    }
    let ix = set_paused_ix(&w.env, true);
    send_ok(&mut w.env, vec![ix], "pause again");
    set_now(&mut w.env, w.e + 3 * SETTLE_MIN_SAMPLE_GAP_SECS);
    push(&mut w, 158.0);
    expect_code(sample(&mut w), UnwickedError::Paused);
    // finalize and redeem don't stop
    set_now(&mut w.env, w.e + SETTLE_WINDOW_SECS);
    ok(finalize(&mut w), "finalize while paused");
    let s = series(&w.env, "SOL", w.e);
    assert_eq!(s.sample_count, 3);
    let want = payoff(Side::Long, strike(&w, -20), s.settle_price, UNIT);
    assert!(want > 0);
    let usdc0 = token_amount(&w.env, &w.buyer.usdc);
    ok(redeem(&mut w, -20, Side::Long, UNIT), "redeem while paused");
    assert_eq!(token_amount(&w.env, &w.buyer.usdc), usdc0 + want);
}

#[test]
fn close_after_expiry_refused() {
    let mut w = world();
    init_mint(&mut w.env, w.e, -20, Side::Long);
    buy_ok(&mut w, -20, Side::Long, 2 * UNIT);
    set_now(&mut w.env, w.e - 1);
    let ix = close_ix(&w.env, &w.buyer, w.e, -20, Side::Long, UNIT);
    ok(send(&mut w.env, vec![ix]), "close before expiry");
    set_now(&mut w.env, w.e);
    let ix = close_ix(&w.env, &w.buyer, w.e, -20, Side::Long, UNIT);
    expect_code(send(&mut w.env, vec![ix]), UnwickedError::SeriesNotOpen);
    // settling: still refused
    sample_at(&mut w, 0, 150.0);
    let ix = close_ix(&w.env, &w.buyer, w.e, -20, Side::Long, UNIT);
    expect_code(send(&mut w.env, vec![ix]), UnwickedError::SeriesNotOpen);
    let pos = position_account(&w.buyer.key, w.e, -20, Side::Long);
    assert_eq!(token_amount(&w.env, &pos), UNIT);
}

#[test]
fn redeem_waits_for_liquidity_without_burning() {
    let mut w = world();
    init_mint(&mut w.env, w.e, -20, Side::Long);
    let qty = 2 * UNIT;
    buy_ok(&mut w, -20, Side::Long, qty);
    settle_at(&mut w, [158.0, 158.0, 158.0]);
    let owed = vault(&w.env).pending_payouts;
    assert!(owed > 0);
    // the keeper had idle USDC out at Phoenix: one micro-USDC short
    let vault_usdc = pda(&[VAULT_USDC_SEED]);
    let idle = token_amount(&w.env, &vault_usdc);
    set_token_amount(&mut w.env, &vault_usdc, owed - 1);
    let pos = position_account(&w.buyer.key, w.e, -20, Side::Long);
    let usdc0 = token_amount(&w.env, &w.buyer.usdc);
    expect_code(
        redeem(&mut w, -20, Side::Long, qty),
        UnwickedError::InsufficientLiquidity,
    );
    // nothing moved
    assert_eq!(token_amount(&w.env, &pos), qty);
    assert_eq!(token_amount(&w.env, &vault_usdc), owed - 1);
    assert_eq!(token_amount(&w.env, &w.buyer.usdc), usdc0);
    assert_eq!(vault(&w.env).pending_payouts, owed);
    assert_eq!(series(&w.env, "SOL", w.e).slots[0].long_qty, qty);
    // exactly enough pays
    set_token_amount(&mut w.env, &vault_usdc, owed);
    ok(redeem(&mut w, -20, Side::Long, qty), "redeem");
    assert_eq!(token_amount(&w.env, &vault_usdc), 0);
    assert_eq!(token_amount(&w.env, &w.buyer.usdc), usdc0 + owed);
    assert_eq!(token_amount(&w.env, &pos), 0);
    assert_eq!(vault(&w.env).pending_payouts, 0);
    assert!(idle > owed);
}

/// The redeem half of `mark_stale_refuses_buy_and_close_but_not_redeem`
/// (the buy and close halves are in `tests/trade.rs`).
#[test]
fn mark_stale_does_not_block_redeem() {
    let mut w = world();
    init_mint(&mut w.env, w.e, -20, Side::Long);
    buy_ok(&mut w, -20, Side::Long, UNIT);
    settle_at(&mut w, [157.0, 157.0, 157.0]);
    warp_slots(&mut w.env, MARK_FRESH_SLOTS + 1);
    // the mark is stale: anything that reads it is refused
    let ix = create_series_ix_cutoff(&w.env, now_ts(&w.env) + MIN_EXPIRY_SECS);
    expect_code(send(&mut w.env, vec![ix]), UnwickedError::MarkStale);
    let usdc0 = token_amount(&w.env, &w.buyer.usdc);
    let s = series(&w.env, "SOL", w.e);
    assert_eq!(s.status, STATUS_SETTLED);
    let want = payoff(Side::Long, strike(&w, -20), s.settle_price, UNIT);
    assert!(want > 0);
    ok(
        redeem(&mut w, -20, Side::Long, UNIT),
        "redeem on a stale mark",
    );
    assert_eq!(token_amount(&w.env, &w.buyer.usdc), usdc0 + want);
    let pos = position_account(&w.buyer.key, w.e, -20, Side::Long);
    assert_eq!(token_amount(&w.env, &pos), 0);
    assert_eq!(vault(&w.env).pending_payouts, 0);
}

#[test]
fn redeem_allowed_when_paused() {
    let mut w = world();
    init_mint(&mut w.env, w.e, -20, Side::Long);
    buy_ok(&mut w, -20, Side::Long, UNIT);
    settle_at(&mut w, [156.0, 156.0, 156.0]);
    let ix = set_paused_ix(&w.env, true);
    send_ok(&mut w.env, vec![ix], "pause");
    let usdc0 = token_amount(&w.env, &w.buyer.usdc);
    let s = series(&w.env, "SOL", w.e);
    assert_eq!(s.status, STATUS_SETTLED);
    let want = payoff(Side::Long, strike(&w, -20), s.settle_price, UNIT);
    assert!(want > 0);
    assert!(config(&w.env).paused);
    ok(redeem(&mut w, -20, Side::Long, UNIT), "redeem while paused");
    assert_eq!(token_amount(&w.env, &w.buyer.usdc), usdc0 + want);
    let pos = position_account(&w.buyer.key, w.e, -20, Side::Long);
    assert_eq!(token_amount(&w.env, &pos), 0);
    assert_eq!(vault(&w.env).pending_payouts, 0);
}

#[test]
fn short_side_settles() {
    let mut w = world();
    init_mint(&mut w.env, w.e, 20, Side::Short);
    init_mint(&mut w.env, w.e, -20, Side::Long);
    let (qs, ql) = (3 * UNIT, UNIT);
    buy_ok(&mut w, 20, Side::Short, qs);
    buy_ok(&mut w, -20, Side::Long, ql);
    let (ks, kl) = (strike(&w, 20), strike(&w, -20));
    // SOL falls below both strikes: the short pays K - S, the long nothing
    let (marks, fin) = settle_at(&mut w, [131.0, 130.0, 132.0]);
    let settle = marks.iter().sum::<u128>() / 3;
    assert!(settle < kl && kl < ks);
    let want_short = payoff(Side::Short, ks, settle, qs);
    assert_eq!(payoff(Side::Long, kl, settle, ql), 0);
    let ev: Settled = event(&fin);
    assert_eq!(ev.total_payout, want_short);
    assert_eq!(vault(&w.env).pending_payouts, want_short);

    // the worthless long still burns, pays nothing
    let usdc0 = token_amount(&w.env, &w.buyer.usdc);
    let red = ok(redeem(&mut w, -20, Side::Long, ql), "redeem long");
    assert_eq!(event::<Redeemed>(&red).payout, 0);
    assert_eq!(token_amount(&w.env, &w.buyer.usdc), usdc0);
    let pos_l = position_account(&w.buyer.key, w.e, -20, Side::Long);
    assert_eq!(token_amount(&w.env, &pos_l), 0);
    assert_eq!(vault(&w.env).pending_payouts, want_short);

    // the short in two parts, each floored on its own
    let part = UNIT;
    let p1 = payoff(Side::Short, ks, settle, part);
    let p2 = payoff(Side::Short, ks, settle, qs - part);
    assert!(p1 + p2 <= want_short);
    ok(redeem(&mut w, 20, Side::Short, part), "redeem short 1");
    assert_eq!(token_amount(&w.env, &w.buyer.usdc), usdc0 + p1);
    assert_eq!(vault(&w.env).pending_payouts, want_short - p1);
    let s = series(&w.env, "SOL", w.e);
    let slot = s.slots.iter().find(|x| x.used && x.idx == 20).unwrap();
    assert_eq!(slot.short_qty, qs - part);
    ok(redeem(&mut w, 20, Side::Short, qs - part), "redeem short 2");
    assert_eq!(token_amount(&w.env, &w.buyer.usdc), usdc0 + p1 + p2);
    assert_eq!(vault(&w.env).pending_payouts, want_short - p1 - p2);
    // nothing more to redeem: the holder's tokens are gone
    assert!(redeem(&mut w, 20, Side::Short, 1).is_err());
    expect_code(
        redeem(&mut w, 20, Side::Short, 0),
        UnwickedError::BelowMinNotional,
    );
}

#[test]
fn settlement_averages_samples() {
    let mut w = world();
    init_mint(&mut w.env, w.e, -20, Side::Long);
    let qty = 5 * UNIT + 3;
    buy_ok(&mut w, -20, Side::Long, qty);
    let (marks, fin) = settle_at(&mut w, [152.37, 149.11, 155.94]);
    assert!(marks[0] != marks[1] && marks[1] != marks[2]);
    let sum: u128 = marks.iter().sum();
    let settle = sum / 3;
    assert_ne!(sum % 3, 0, "the mean is floored");
    assert!(settle > marks[1] && settle < marks[2]);
    let s = series(&w.env, "SOL", w.e);
    assert_eq!(s.settle_price, settle);
    assert_eq!(s.samples_sum, sum);
    let want = payoff(Side::Long, strike(&w, -20), settle, qty);
    assert_eq!(event::<Settled>(&fin).total_payout, want);
    let usdc0 = token_amount(&w.env, &w.buyer.usdc);
    ok(redeem(&mut w, -20, Side::Long, qty), "redeem");
    assert_eq!(token_amount(&w.env, &w.buyer.usdc), usdc0 + want);
}

#[test]
fn late_sample_refused_once_enough() {
    let mut w = world();
    init_mint(&mut w.env, w.e, -20, Side::Long);
    let qty = 2 * UNIT;
    buy_ok(&mut w, -20, Side::Long, qty);
    let mut marks = [0u128; 3];
    for (i, p) in [158.0, 159.0, 160.0].into_iter().enumerate() {
        marks[i] = sample_at(&mut w, i as i64 * SETTLE_MIN_SAMPLE_GAP_SECS, p).0;
    }
    // the window has closed: a fourth sample at a juicy print is refused,
    // even from the keeper
    set_now(&mut w.env, w.e + SETTLE_WINDOW_SECS);
    push(&mut w, 175.0);
    expect_code(sample(&mut w), UnwickedError::SampleTooSoon);
    set_now(&mut w.env, w.e + 10 * SETTLE_WINDOW_SECS);
    expect_code(sample(&mut w), UnwickedError::SampleTooSoon);
    let s = series(&w.env, "SOL", w.e);
    assert_eq!((s.sample_count, s.samples_sum), (3, marks.iter().sum()));
    // finalize settles on the three
    let fin = ok(finalize(&mut w), "finalize");
    let settle = marks.iter().sum::<u128>() / 3;
    let ev: Settled = event(&fin);
    assert_eq!((ev.settle_price, ev.samples), (settle, 3));
    let want = payoff(Side::Long, strike(&w, -20), settle, qty);
    assert_eq!(ev.total_payout, want);
}

#[test]
fn late_samples_allowed_until_three() {
    let mut w = world();
    init_mint(&mut w.env, w.e, -20, Side::Long);
    let qty = UNIT;
    buy_ok(&mut w, -20, Side::Long, qty);
    // the keeper was down for the whole window
    set_now(&mut w.env, w.e + SETTLE_WINDOW_SECS + 100);
    expect_code(finalize(&mut w), UnwickedError::NotEnoughSamples);
    let late = SETTLE_WINDOW_SECS + 100;
    let gap = SETTLE_MIN_SAMPLE_GAP_SECS;
    let m1 = sample_at(&mut w, late, 154.0).0;
    // one bucket at a time after the window too, in its first 5 s
    set_now(&mut w.env, w.e + late + gap - 1);
    expect_code(sample(&mut w), UnwickedError::SampleTooSoon);
    let m2 = sample_at(&mut w, late + gap, 155.0).0;
    expect_code(finalize(&mut w), UnwickedError::NotEnoughSamples);
    let m3 = sample_at(&mut w, late + 2 * gap, 156.0).0;
    // three: no more
    set_now(&mut w.env, w.e + late + 3 * gap);
    expect_code(sample(&mut w), UnwickedError::SampleTooSoon);
    let fin = ok(finalize(&mut w), "finalize");
    let settle = (m1 + m2 + m3) / 3;
    let ev: Settled = event(&fin);
    assert_eq!((ev.settle_price, ev.samples), (settle, 3));
    let usdc0 = token_amount(&w.env, &w.buyer.usdc);
    let want = payoff(Side::Long, strike(&w, -20), settle, qty);
    assert!(want > 0);
    ok(redeem(&mut w, -20, Side::Long, qty), "redeem");
    assert_eq!(token_amount(&w.env, &w.buyer.usdc), usdc0 + want);
}

/// An empty series (here: bought, then closed) settles from its expiry on
/// without a single sample: price 0, nothing owed, its live slot and the
/// global count freed. Its leftover cache moves no NAV.
#[test]
fn empty_series_finalizes_without_samples() {
    let mut w = world();
    let skey = series_pda("SOL", w.e);
    init_mint(&mut w.env, w.e, -20, Side::Long);
    buy_ok(&mut w, -20, Side::Long, UNIT);
    let ix = close_ix(&w.env, &w.buyer, w.e, -20, Side::Long, UNIT);
    ok(send(&mut w.env, vec![ix]), "close");
    let mut s = series(&w.env, "SOL", w.e);
    assert!(s.is_empty());
    s.liability_usdc = 321 * USDC;
    s.net_delta_fp = 7;
    store_acct(&mut w.env, &skey, &s);
    let (m0, v0, live0) = (
        market(&w.env, "SOL"),
        vault(&w.env),
        config(&w.env).total_live_series,
    );
    assert_eq!(m0.live_series[0], skey);

    set_now(&mut w.env, w.e - 1);
    expect_code(finalize(&mut w), UnwickedError::NotEnoughSamples);
    set_now(&mut w.env, w.e);
    let fin = ok(finalize(&mut w), "finalize at the expiry");
    let ev: Settled = event(&fin);
    assert_eq!(
        (ev.series, ev.settle_price, ev.samples, ev.total_payout),
        (skey, 0, 0, 0)
    );
    let s = series(&w.env, "SOL", w.e);
    assert_eq!(
        (s.status, s.settle_price, s.sample_count),
        (STATUS_SETTLED, 0, 0)
    );
    assert_eq!((s.liability_usdc, s.net_delta_fp), (0, 0));
    let m = market(&w.env, "SOL");
    assert_eq!(m.live_series[0], Pubkey::default());
    assert_eq!(m.open_notional_usdc, m0.open_notional_usdc);
    assert_eq!(config(&w.env).total_live_series, live0 - 1);
    let v = vault(&w.env);
    assert_eq!(
        (v.nav_usdc, v.pending_payouts),
        (v0.nav_usdc, v0.pending_payouts)
    );
    expect_code(finalize(&mut w), UnwickedError::AlreadySettled);
    expect_code(sample(&mut w), UnwickedError::AlreadySettled);
    eprintln!(
        "CU finalize_settlement (empty, no samples) {}",
        our_cu(&fin)
    );
    // refresh_nav takes the new (empty) live set
    let ix = refresh_nav_ix(&w.env);
    ok(send(&mut w.env, vec![ix]), "refresh_nav");
    assert_eq!(vault(&w.env).nav_usdc, v0.nav_usdc);

    // a series never bought settles the same way
    let e2 = now_ts(&w.env) + MIN_EXPIRY_SECS;
    let ix = create_series_ix_cutoff(&w.env, e2);
    ok(send(&mut w.env, vec![ix]), "create_series");
    set_now(&mut w.env, e2);
    let fin = ok(send(&mut w.env, vec![finalize_ix(e2)]), "finalize unused");
    let ev: Settled = event(&fin);
    assert_eq!((ev.samples, ev.settle_price, ev.total_payout), (0, 0, 0));
    assert_eq!(config(&w.env).total_live_series, live0 - 1);
}

/// One unit left anywhere keeps the full rule: the window and three
/// samples, however long after the expiry.
#[test]
fn non_empty_series_still_needs_three_samples() {
    let mut w = world();
    init_mint(&mut w.env, w.e, -20, Side::Long);
    buy_ok(&mut w, -20, Side::Long, UNIT);
    // close all but the smallest unit
    let ix = close_ix(&w.env, &w.buyer, w.e, -20, Side::Long, UNIT - 1);
    ok(send(&mut w.env, vec![ix]), "close all but 1");
    let s = series(&w.env, "SOL", w.e);
    assert!(!s.is_empty());
    assert_eq!(s.slots[0].long_qty, 1);
    for dt in [0, SETTLE_WINDOW_SECS, 10 * SETTLE_WINDOW_SECS] {
        set_now(&mut w.env, w.e + dt);
        expect_code(finalize(&mut w), UnwickedError::NotEnoughSamples);
    }
    let late = 10 * SETTLE_WINDOW_SECS + SETTLE_MIN_SAMPLE_GAP_SECS;
    sample_at(&mut w, late, 150.0);
    sample_at(&mut w, late + SETTLE_MIN_SAMPLE_GAP_SECS, 151.0);
    expect_code(finalize(&mut w), UnwickedError::NotEnoughSamples);
    sample_at(&mut w, late + 2 * SETTLE_MIN_SAMPLE_GAP_SECS, 152.0);
    let fin = ok(finalize(&mut w), "finalize with three samples");
    assert_eq!(event::<Settled>(&fin).samples, 3);
    assert_eq!(series(&w.env, "SOL", w.e).status, STATUS_SETTLED);
}

#[test]
fn finalize_frees_live_slot_and_counter() {
    let mut w = world();
    // fill the market's four live slots
    let others: Vec<i64> = (2..=4).map(|i| w.t0 + i * MIN_EXPIRY_SECS).collect();
    for &e in &others {
        let ix = create_series_ix_cutoff(&w.env, e);
        send_ok(&mut w.env, vec![ix], "create_series");
    }
    assert_eq!(config(&w.env).total_live_series, 4);
    let full = w.t0 + 5 * MIN_EXPIRY_SECS;
    let ix = create_series_ix_cutoff(&w.env, full);
    expect_code(send(&mut w.env, vec![ix]), UnwickedError::SeriesNotOpen);
    let old_set = nav_accounts(&w.env);
    assert_eq!(old_set.2.len(), 4);

    // settle the first (no positions: nothing owed)
    settle_at(&mut w, [150.0, 150.0, 150.0]);
    let m = market(&w.env, "SOL");
    assert_eq!(m.live_series[0], Pubkey::default());
    let rest: Vec<Pubkey> = others.iter().map(|e| series_pda("SOL", *e)).collect();
    assert_eq!(
        &m.live_series[1..],
        &rest[..],
        "the others keep their slots"
    );
    assert_eq!(config(&w.env).total_live_series, 3);
    assert_eq!(vault(&w.env).pending_payouts, 0);

    // refresh_nav: the old set (with the settled series) is refused, the
    // new one taken
    let ixs: Vec<Instruction> = others
        .iter()
        .map(|e| update_series_ix(&w.env, "SOL", *e))
        .collect();
    send_ok(&mut w.env, ixs, "update the others");
    let ix = refresh_nav_ix_with(&w.env, &old_set.0, &old_set.1, &old_set.2);
    expect_code(send(&mut w.env, vec![ix]), UnwickedError::InvalidSeriesSet);
    let ix = refresh_nav_ix(&w.env);
    send_ok(&mut w.env, vec![ix], "refresh_nav after settlement");

    // a new series takes the freed slot, and NAV accepts the new live set
    let now = now_ts(&w.env);
    let fresh = now + MIN_EXPIRY_SECS;
    let ix = create_series_ix_cutoff(&w.env, fresh);
    send_ok(&mut w.env, vec![ix], "create_series in the freed slot");
    let m = market(&w.env, "SOL");
    assert_eq!(m.live_series[0], series_pda("SOL", fresh));
    assert_eq!(config(&w.env).total_live_series, 4);
    let ix = refresh_nav_ix(&w.env);
    send_ok(&mut w.env, vec![ix], "refresh_nav with the new series");
}

/// Finalize over 16 used slots (both sides held), and a sample, for CU.
#[test]
fn settlement_cu_sixteen_slots() {
    let mut w = world();
    let key = series_pda("SOL", w.e);
    let mut s = series(&w.env, "SOL", w.e);
    for (i, sl) in s.slots.iter_mut().enumerate() {
        *sl = StrikeSlot {
            idx: i as i16 * 3 - 24,
            used: true,
            long_qty: UNIT + i as u64,
            short_qty: 2 * UNIT + i as u64,
        };
    }
    store_acct(&mut w.env, &key, &s);
    let (marks, fin) = settle_at(&mut w, [150.0, 150.5, 151.0]);
    let settle = marks.iter().sum::<u128>() / 3;
    let want: u64 = s
        .slots
        .iter()
        .map(|sl| {
            let k = strike_at(s.ref_price, sl.idx, s.spacing_bps).unwrap();
            payoff(Side::Long, k, settle, sl.long_qty)
                + payoff(Side::Short, k, settle, sl.short_qty)
        })
        .sum();
    assert_eq!(event::<Settled>(&fin).total_payout, want);
    assert_eq!(vault(&w.env).pending_payouts, want);
    let cu = our_cu(&fin);
    eprintln!("CU finalize_settlement (16 slots, both sides) {cu}");
    assert!(cu < 100_000, "finalize CU {cu}");
}
