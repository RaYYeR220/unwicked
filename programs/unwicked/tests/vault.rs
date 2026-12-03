#![cfg(feature = "localnet-debug")]
//! Series cache, vault NAV and underwriter deposit/withdraw, inside the
//! Phoenix fixture.
//!
//!   anchor build --tools-version v1.52 --arch v0 -- --features localnet-debug
//!   cargo test -p unwicked --features localnet-debug --test vault -- --nocapture
mod common;

use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::solana_program::pubkey::Pubkey;
use common::phoenix_fixture::*;
use unwicked::constants::*;
use unwicked::errors::UnwickedError;
use unwicked::ix::cache::{compute_series_cache, CacheParams, SeriesCache};
use unwicked::math::fixed::FP;
use unwicked::phoenix::read::{parse_map_entry, qlpbl_to_fp};
use unwicked::state::{Market, Series, StrikeSlot, Vault};

const USDC: u64 = 1_000_000;
const ASK: u8 = 1;

fn vault(env: &Env) -> Vault {
    load_acct(env, &pda(&[VAULT_SEED]))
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

/// Overwrite the strike slots of a series (stands in for buys).
fn seed_slots(env: &mut Env, symbol: &str, expiry: i64, slots: &[StrikeSlot]) {
    let key = series_pda(symbol, expiry);
    let mut s: Series = load_acct(env, &key);
    for (i, slot) in slots.iter().enumerate() {
        s.slots[i] = *slot;
    }
    store_acct(env, &key, &s);
}

fn new_series(env: &mut Env, symbol: &str, expiry: i64) {
    let ix = create_series_ix(env, symbol, expiry);
    send_ok(env, vec![ix], "create_series");
}

fn update(env: &mut Env, symbol: &str, expiry: i64) -> u64 {
    let ix = update_series_ix(env, symbol, expiry);
    send_ok(env, vec![ix], "update_series").compute_units_consumed
}

fn refresh(env: &mut Env) -> u64 {
    let ix = refresh_nav_ix(env);
    send_ok(env, vec![ix], "refresh_nav").compute_units_consumed
}

/// Setup plus the clock's unix time (series expiries are relative to it).
fn setup_now() -> (Env, i64) {
    let env = setup();
    let t0 = now_ts(&env);
    (env, t0)
}

#[test]
fn update_series_empty_series_zero_cache() {
    let (mut env, t0) = setup_now();
    let e = t0 + DAY;
    new_series(&mut env, "SOL", e);
    // garbage in the cache must be recomputed away
    let key = series_pda("SOL", e);
    let mut s = series(&env, "SOL", e);
    s.net_delta_fp = -5;
    s.liability_usdc = 7;
    s.stress_up_usdc = 8;
    s.stress_down_usdc = 9;
    store_acct(&mut env, &key, &s);
    warp_slots(&mut env, 3);
    prime_market(&mut env.ctx);
    update(&mut env, "SOL", e);
    let s = series(&env, "SOL", e);
    assert_eq!(s.net_delta_fp, 0);
    assert_eq!(
        (s.liability_usdc, s.stress_up_usdc, s.stress_down_usdc),
        (0, 0, 0)
    );
    assert_eq!(s.cache_slot, current_slot(&env));

    // permissionless: a stranger can update (and pays the fee)
    let stranger = env.ctx.add_signer("stranger", 1_000_000_000);
    let _ = stranger;
    let ix = update_series_ix(&env, "SOL", e);
    env.ctx
        .try_send_instructions_with_metadata(vec![ix], "stranger")
        .expect("anyone may update a series");

    // a stale mark is refused
    warp_slots(&mut env, MARK_FRESH_SLOTS + 1);
    let ix = update_series_ix(&env, "SOL", e);
    expect_code(send(&mut env, vec![ix]), UnwickedError::MarkStale);
}

#[test]
fn update_series_matches_native_math_with_16_slots() {
    let (mut env, t0) = setup_now();
    let e = t0 + 2 * DAY;
    new_series(&mut env, "SOL", e);
    let slots: Vec<StrikeSlot> = (0..MAX_STRIKE_SLOTS as i16)
        .map(|i| StrikeSlot {
            idx: i - 8,
            used: true,
            long_qty: (i as u64 + 1) * UNIT / 3,
            short_qty: (16 - i as u64) * UNIT / 7,
        })
        .collect();
    seed_slots(&mut env, "SOL", e, &slots);
    let cu = update(&mut env, "SOL", e);
    eprintln!("update_series, 16 used slots (both sides): {cu} CU");
    assert!(cu < 1_400_000, "update_series CU {cu}");

    let s = series(&env, "SOL", e);
    let m: Market = load_acct(&env, &market_pda("SOL"));
    let want = compute_series_cache(
        &s.slots,
        &CacheParams::new(&s, &m, mark_fp(&env, "SOL"), t0),
    )
    .unwrap();
    let got = SeriesCache {
        net_delta_fp: s.net_delta_fp,
        liability_usdc: s.liability_usdc,
        stress_up_usdc: s.stress_up_usdc,
        stress_down_usdc: s.stress_down_usdc,
    };
    assert_eq!(got, want);
    assert!(s.liability_usdc > 0);
    // more short than long notional at the low strikes, more long at the high
    // ones: both stress legs differ from the mid
    assert_ne!(s.stress_up_usdc, s.liability_usdc);
    assert_ne!(s.stress_down_usdc, s.liability_usdc);
}

#[test]
fn refresh_nav_rejects_incomplete_series_set() {
    let (mut env, t0) = setup_now();
    let (s1, s2, b1) = (t0 + DAY, t0 + 2 * DAY, t0 + DAY);
    new_series(&mut env, "SOL", s1);
    new_series(&mut env, "SOL", s2);
    new_series(&mut env, "BTC", b1);
    let ups = vec![
        update_series_ix(&env, "SOL", s1),
        update_series_ix(&env, "SOL", s2),
        update_series_ix(&env, "BTC", b1),
    ];
    send_ok(&mut env, ups, "update all");

    let (markets, subs, all) = nav_accounts(&env);
    assert_eq!(
        all,
        vec![
            series_pda("SOL", s1),
            series_pda("SOL", s2),
            series_pda("BTC", b1)
        ]
    );
    let bad: Vec<(&str, Vec<Pubkey>, Vec<Pubkey>)> = vec![
        ("missing", markets.clone(), vec![all[0], all[2]]),
        ("missing last", markets.clone(), vec![all[0], all[1]]),
        (
            "out of order",
            markets.clone(),
            vec![all[1], all[0], all[2]],
        ),
        (
            "other market first",
            markets.clone(),
            vec![all[2], all[0], all[1]],
        ),
        (
            "extra",
            markets.clone(),
            vec![all[0], all[1], all[2], all[2]],
        ),
        (
            "foreign",
            markets.clone(),
            vec![all[0], all[1], Pubkey::new_unique()],
        ),
        ("markets swapped", vec![markets[1], markets[0]], all.clone()),
        ("market missing", vec![markets[0]], all.clone()),
    ];
    for (label, m, s) in bad {
        let ix = refresh_nav_ix_with(&env, &m, &subs, &s);
        let r = send(&mut env, vec![ix]);
        assert!(r.is_err(), "{label} accepted");
        expect_code(r, UnwickedError::InvalidSeriesSet);
    }
    // the complete set in Config order works, for anyone
    let _ = env.ctx.add_signer("keeper2", 1_000_000_000);
    let ix = refresh_nav_ix_with(&env, &markets, &subs, &all);
    env.ctx
        .try_send_instructions_with_metadata(vec![cu_limit_ix(), ix], "keeper2")
        .expect("complete set");
    assert_eq!(vault(&env).nav_slot, current_slot(&env));

    // a cache older than cache_fresh_slots is refused
    warp_slots(&mut env, CACHE_FRESH_SLOTS + 1);
    prime_market(&mut env.ctx);
    let ups = vec![
        update_series_ix(&env, "SOL", s1),
        update_series_ix(&env, "BTC", b1),
    ];
    send_ok(&mut env, ups, "update two of three");
    let ix = refresh_nav_ix(&env);
    expect_code(send(&mut env, vec![ix]), UnwickedError::CacheStale);
    update(&mut env, "SOL", s2);
    refresh(&mut env);
}

#[test]
fn refresh_nav_requires_fresh_marks() {
    let (mut env, t0) = setup_now();
    // no series at all: every registered market's mark still has to be fresh
    refresh(&mut env);
    warp_slots(&mut env, MARK_FRESH_SLOTS + 10);
    let ix = refresh_nav_ix(&env);
    expect_code(send(&mut env, vec![ix]), UnwickedError::MarkStale);
    prime_market(&mut env.ctx);
    refresh(&mut env);

    // fresh caches, stale marks
    let e = t0 + DAY;
    new_series(&mut env, "BTC", e);
    update(&mut env, "BTC", e);
    warp_slots(&mut env, MARK_FRESH_SLOTS + 10);
    const { assert!(MARK_FRESH_SLOTS + 10 <= CACHE_FRESH_SLOTS) };
    let ix = refresh_nav_ix(&env);
    expect_code(send(&mut env, vec![ix]), UnwickedError::MarkStale);
    prime_market(&mut env.ctx);
    refresh(&mut env);
}

#[test]
fn deposit_withdraw_at_nav() {
    let (mut env, _) = setup_now();
    let admin = env.admin;
    let lp = new_lp(&mut env, admin, 2_000 * USDC);
    refresh(&mut env);
    assert_eq!(vault(&env).nav_usdc, 0);

    // first deposit mints 1:1; under $1 is refused
    let ix = deposit_ix(&lp, USDC - 1, 0);
    expect_code(send(&mut env, vec![ix]), UnwickedError::BelowMinNotional);
    let ix = deposit_ix(&lp, 1_000 * USDC, 1_000 * USDC + 1);
    expect_code(send(&mut env, vec![ix]), UnwickedError::SlippageExceeded);
    let ix = deposit_ix(&lp, 1_000 * USDC, 1_000 * USDC);
    send_ok(&mut env, vec![ix], "deposit");
    assert_eq!(env.ctx.token_amount(&lp.shares), 1_000 * USDC);
    let v = vault(&env);
    assert_eq!((v.total_shares, v.nav_usdc), (1_000 * USDC, 1_000 * USDC));

    // 100 USDC of income lands straight in vault-usdc
    let vault_usdc = pda(&[VAULT_USDC_SEED]);
    let ix = spl_transfer_ix(&lp.usdc, &vault_usdc, &admin, 100 * USDC);
    send_ok(&mut env, vec![ix], "income");
    refresh(&mut env);
    assert_eq!(vault(&env).nav_usdc, 1_100 * USDC);

    // a second LP buys in at the new NAV (floor), dust is refused
    let lp2_key = env.ctx.add_signer("lp2", 1_000_000_000);
    let lp2 = new_lp(&mut env, lp2_key, 110 * USDC);
    let ix = deposit_ix(&lp2, 1, 0);
    expect_code(send(&mut env, vec![ix]), UnwickedError::BelowMinNotional);
    let ix = deposit_ix(&lp2, 110 * USDC, 0);
    send_ok(&mut env, vec![ix], "lp2 deposit");
    assert_eq!(env.ctx.token_amount(&lp2.shares), 100 * USDC);
    let v = vault(&env);
    assert_eq!((v.total_shares, v.nav_usdc), (1_100 * USDC, 1_210 * USDC));
    let ix = withdraw_ix(&lp2, 100 * USDC, 110 * USDC);
    send_ok(&mut env, vec![ix], "lp2 out");
    assert_eq!(env.ctx.token_amount(&lp2.usdc), 110 * USDC);

    // withdraw everything: >= 1099.99 USDC back
    let before = env.ctx.token_amount(&lp.usdc);
    let ix = withdraw_ix(&lp, 1_000 * USDC, 1_100 * USDC + 1);
    expect_code(send(&mut env, vec![ix]), UnwickedError::SlippageExceeded);
    let ix = withdraw_ix(&lp, 1_000 * USDC, 1_099_990_000);
    send_ok(&mut env, vec![ix], "withdraw all");
    let got = env.ctx.token_amount(&lp.usdc) - before;
    assert!(got >= 1_099_990_000, "withdrew {got}");
    assert_eq!(got, 1_100 * USDC);
    assert_eq!(env.ctx.token_amount(&lp.shares), 0);
    let v = vault(&env);
    assert_eq!((v.total_shares, v.nav_usdc), (0, 0));
    assert_eq!(env.ctx.token_amount(&vault_usdc), 0);
}

#[test]
fn stale_nav_refused() {
    let (mut env, _) = setup_now();
    let admin = env.admin;
    let lp = new_lp(&mut env, admin, 1_000 * USDC);
    // never refreshed
    let ix = deposit_ix(&lp, 10 * USDC, 0);
    expect_code(send(&mut env, vec![ix]), UnwickedError::NavStale);
    refresh(&mut env);
    let ix = deposit_ix(&lp, 10 * USDC, 0);
    send_ok(&mut env, vec![ix], "deposit at fresh nav");
    warp_slots(&mut env, NAV_FRESH_SLOTS + 1);
    let ix = deposit_ix(&lp, 10 * USDC, 0);
    expect_code(send(&mut env, vec![ix]), UnwickedError::NavStale);
    let ix = withdraw_ix(&lp, 10 * USDC, 0);
    expect_code(send(&mut env, vec![ix]), UnwickedError::NavStale);
    prime_market(&mut env.ctx);
    refresh(&mut env);
    let ix = withdraw_ix(&lp, 10 * USDC, 0);
    send_ok(&mut env, vec![ix], "withdraw at fresh nav");
}

#[test]
fn withdraw_refused_when_stress_cap_binds() {
    let (mut env, t0) = setup_now();
    let admin = env.admin;
    let lp = new_lp(&mut env, admin, 10_000 * USDC);
    refresh(&mut env);
    let ix = deposit_ix(&lp, 10_000 * USDC, 0);
    send_ok(&mut env, vec![ix], "deposit");

    // users hold 100 SOL of ATM floors (long calls) in a 1-day series
    let e = t0 + DAY;
    new_series(&mut env, "SOL", e);
    let atm = StrikeSlot {
        idx: 0,
        used: true,
        long_qty: 100 * UNIT,
        short_qty: 0,
    };
    seed_slots(&mut env, "SOL", e, &[atm]);
    update(&mut env, "SOL", e);
    refresh(&mut env);
    let s = series(&env, "SOL", e);
    let v = vault(&env);
    let unhedged = s.stress_up_usdc - s.liability_usdc;
    assert_eq!(v.stress_loss_usdc, unhedged, "up move is the loss");
    assert_eq!(v.nav_usdc, 10_000 * USDC - s.liability_usdc);
    eprintln!(
        "liability {} stress_up {} stress_down {} nav {} stress_loss {}",
        s.liability_usdc, s.stress_up_usdc, s.stress_down_usdc, v.nav_usdc, v.stress_loss_usdc
    );
    // cap = 30% of what stays: 5,000 out leaves too little
    let cap_after = |out: u64| (v.nav_usdc - out) as u128 * STRESS_CAP_BPS as u128 / 10_000;
    let out = 5_000 * USDC;
    assert!(v.stress_loss_usdc as u128 > cap_after(out));
    let ix = withdraw_ix(&lp, out, 0);
    expect_code(send(&mut env, vec![ix]), UnwickedError::StressCapExceeded);
    // a small withdrawal still fits
    let ix = withdraw_ix(&lp, 1_000 * USDC, 0);
    send_ok(&mut env, vec![ix], "small withdraw");

    // a long perp hedge of ~delta offsets the up move (hedge_base_lots is
    // written by the hedge crank; seeded here)
    let mkey = market_pda("SOL");
    let mut m: Market = load_acct(&env, &mkey);
    let lots_per_unit = 10i64.pow(m.base_lots_decimals as u32);
    let delta_units = s.net_delta_fp / FP as i128;
    assert!(
        (40..=60).contains(&delta_units),
        "ATM delta ~0.5: {delta_units}"
    );
    m.hedge_base_lots = s.net_delta_fp as i64 * lots_per_unit / FP as i64;
    store_acct(&mut env, &mkey, &m);
    refresh(&mut env);
    let hedged = vault(&env);
    eprintln!("hedged stress_loss {}", hedged.stress_loss_usdc);
    assert!(hedged.stress_loss_usdc < unhedged / 2);
    assert!(hedged.stress_loss_usdc > 0);
    // now the same 4,000 that was refused at 5,000 + 1,000 fits
    let ix = withdraw_ix(&lp, 4_000 * USDC, 0);
    send_ok(&mut env, vec![ix], "withdraw after hedge");
}

#[test]
fn withdraw_needs_idle_usdc() {
    let (mut env, _) = setup_now();
    let admin = env.admin;
    let lp = new_lp(&mut env, admin, 1_000 * USDC);
    refresh(&mut env);
    let ix = deposit_ix(&lp, 1_000 * USDC, 0);
    send_ok(&mut env, vec![ix], "deposit");
    // collateral moves out of vault-usdc (stands in for move_collateral):
    // NAV holds through the Phoenix equity, idle USDC does not
    let vault_usdc = pda(&[VAULT_USDC_SEED]);
    let mut acc = env.ctx.svm.get_account(&vault_usdc).unwrap();
    acc.data[64..72].copy_from_slice(&(400 * USDC).to_le_bytes());
    env.ctx.svm.set_account(vault_usdc, acc).unwrap();
    let ix = debug_deposit_ix(&env, 600 * USDC);
    send_ok(&mut env, vec![ix], "hedger collateral in");
    refresh(&mut env);
    let nav = vault(&env).nav_usdc;
    assert!(nav.abs_diff(1_000 * USDC) < USDC, "nav {nav}");
    let ix = withdraw_ix(&lp, 500 * USDC, 0);
    expect_code(
        send(&mut env, vec![ix]),
        UnwickedError::InsufficientLiquidity,
    );
    let ix = withdraw_ix(&lp, 300 * USDC, 0);
    send_ok(&mut env, vec![ix], "withdraw within idle");
}

/// The launch configuration: 10 markets (8 more mapped onto the fixture's
/// three perps), GOLD and WTIOIL on isolated subs 1 and 2, two live series
/// per market. refresh_nav has to fit one transaction.
#[test]
fn refresh_nav_cu_launch_size() {
    let (mut env, t0) = setup_now();
    let extra = [
        ("ETH", "ETH", 0u8),
        ("NVDA", "SOL", 0),
        ("TSLA", "SOL", 0),
        ("SPY", "BTC", 0),
        ("QQQ", "BTC", 0),
        ("GOLD", "ETH", 1),
        ("WTIOIL", "ETH", 2),
        ("EURUSD", "SOL", 0),
    ];
    let ixs: Vec<Instruction> = extra
        .iter()
        .map(|(s, p, sub)| add_market_mapped_ix(&env, s, p, *sub))
        .collect();
    send_ok(&mut env, ixs, "add launch markets");
    let ix = debug_deposit_ix(&env, 10_000 * USDC);
    send_ok(&mut env, vec![ix], "hedger collateral");
    for sub in [1u8, 2] {
        let ix = debug_open_isolated_ix(&env, sub, 1_000 * USDC, "SOL", ASK, 5);
        send_ok(&mut env, vec![ix], "isolated sub");
    }
    let symbols = [
        "SOL", "BTC", "ETH", "NVDA", "TSLA", "SPY", "QQQ", "GOLD", "WTIOIL", "EURUSD",
    ];
    let cu_no_series = refresh(&mut env);

    for sym in symbols {
        for d in [1, 7] {
            new_series(&mut env, sym, t0 + d * DAY);
        }
    }
    for chunk in symbols.chunks(5) {
        let ixs: Vec<Instruction> = chunk
            .iter()
            .flat_map(|s| [1, 7].map(|d| update_series_ix(&env, s, t0 + d * DAY)))
            .collect();
        send_ok(&mut env, ixs, "update series");
    }
    let (markets, subs, series) = nav_accounts(&env);
    assert_eq!(
        (markets.len(), subs.clone(), series.len()),
        (10, vec![1, 2], 20)
    );
    let ix = refresh_nav_ix(&env);
    let n_accounts = ix.accounts.len();
    let meta = send_ok(&mut env, vec![ix], "refresh_nav launch");
    let cu = meta.compute_units_consumed;
    let per_series = (cu - cu_no_series) / 20;
    eprintln!(
        "refresh_nav: 10 markets + 3 trader accounts, 0 series {cu_no_series} CU; \
         20 series {cu} CU ({per_series} CU/series); {n_accounts} instruction accounts"
    );
    assert!(cu < 1_400_000, "refresh_nav CU {cu}");
    let v = vault(&env);
    assert_eq!(v.nav_slot, current_slot(&env));
    // three Phoenix accounts' equity counted: 10k deposited, fees aside
    assert!(
        v.nav_usdc.abs_diff(10_000 * USDC) < 5 * USDC,
        "nav {}",
        v.nav_usdc
    );
    // a sub left out of the account list is refused
    let ix = refresh_nav_ix_with(&env, &markets, &[1], &series);
    expect_code(send(&mut env, vec![ix]), UnwickedError::InvalidSeriesSet);

    // The binding limit is the transaction's account-lock limit, not CU:
    // 64 on mainnet (increase_tx_account_lock_limit is inactive). The keys
    // are the instruction accounts + fee payer + this program + the compute
    // budget program. 39 live series fill it at the launch configuration.
    for (i, sym) in symbols.iter().enumerate() {
        let days: &[i64] = if i == 0 { &[2] } else { &[2, 3] };
        for d in days {
            new_series(&mut env, sym, t0 + d * DAY);
        }
    }
    for chunk in symbols.chunks(3) {
        let ixs: Vec<Instruction> = chunk
            .iter()
            .flat_map(|s| [1, 2, 3, 7].map(|d| (s, d)))
            .filter(|(s, d)| !(**s == "SOL" && *d == 3))
            .map(|(s, d)| update_series_ix(&env, s, t0 + d * DAY))
            .collect();
        send_ok(&mut env, ixs, "update series");
    }
    let ix = refresh_nav_ix(&env);
    let keys = ix.accounts.len() + 3;
    assert_eq!((nav_accounts(&env).2.len(), keys), (39, 64));
    let meta = send_ok(&mut env, vec![ix], "refresh_nav 39 series");
    eprintln!(
        "refresh_nav: 39 series (max at 64 account locks) {} CU",
        meta.compute_units_consumed
    );
    assert!(meta.compute_units_consumed < 1_400_000);
}
