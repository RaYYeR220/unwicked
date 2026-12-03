#![cfg(feature = "localnet-debug")]
//! Series cache, vault NAV and underwriter deposit/withdraw, inside the
//! Phoenix fixture.
//!
//!   anchor build --tools-version v1.52 --arch v0 -- --features localnet-debug
//!   cargo test -p unwicked --features localnet-debug --test vault -- --nocapture
mod common;

use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::solana_program::pubkey::Pubkey;
use anchor_lang::{InstructionData, ToAccountMetas};
use common::phoenix_fixture::*;
use unwicked::constants::*;
use unwicked::errors::UnwickedError;
use unwicked::ix::cache::{compute_series_cache, CacheParams, SeriesCache};
use unwicked::math::bs::Side;
use unwicked::math::fixed::FP;
use unwicked::phoenix::read::{parse_map_entry, qlpbl_to_fp};
use unwicked::state::{Config, Market, Series, StrikeSlot, Vault};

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

/// A small open long at `idx` (0.01 underlying): makes a series non-empty.
fn one_long(idx: i16) -> StrikeSlot {
    StrikeSlot {
        idx,
        used: true,
        long_qty: UNIT / 100,
        short_qty: 0,
    }
}

/// Overwrite a series' cached delta, liability and stress (a stale cache
/// left behind, e.g. by the last close).
fn set_cache(env: &mut Env, symbol: &str, expiry: i64, liability: u64, up: u64, down: u64) {
    let key = series_pda(symbol, expiry);
    let mut s: Series = load_acct(env, &key);
    s.net_delta_fp = 5 * FP as i128;
    s.liability_usdc = liability;
    s.stress_up_usdc = up;
    s.stress_down_usdc = down;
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
/// The hedger's USDC token account starts empty here (NAV counts it).
fn setup_now() -> (Env, i64) {
    let mut env = setup();
    let hedger_usdc = env.hedger_usdc;
    set_token_amount(&mut env, &hedger_usdc, 0);
    let t0 = now_ts(&env);
    (env, t0)
}

fn pos_pda(series: &Pubkey, idx: i16, side: Side) -> Pubkey {
    pda(&[POS_SEED, series.as_ref(), &idx.to_le_bytes(), &[side as u8]])
}

fn init_mint_ix(env: &Env, symbol: &str, expiry: i64, idx: i16, side: Side) -> Instruction {
    let series = series_pda(symbol, expiry);
    Instruction {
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
    }
}

fn set_hedge_lots(env: &mut Env, symbol: &str, lots: i64) {
    let key = market_pda(symbol);
    let mut m: Market = load_acct(env, &key);
    m.hedge_base_lots = lots;
    store_acct(env, &key, &m);
}

/// Add `n` more markets mapped onto the fixture's SOL perp, each on its own
/// isolated subaccount (`add_market` refuses two markets on one Phoenix
/// market and subaccount).
fn add_mapped_markets(env: &mut Env, names: &[&str]) {
    let ixs: Vec<Instruction> = names
        .iter()
        .enumerate()
        .map(|(i, s)| add_market_mapped_ix(env, s, "SOL", i as u8 + 1))
        .collect();
    send_ok(env, ixs, "add markets");
}

/// Our market `symbol` on the fixture's `phoenix_symbol` perp at isolated
/// subaccount `sub`, even where another market already uses that pair. The
/// fixture has three perps, so the launch-size layout puts several markets
/// on one; `add_market` refuses a shared pair (they would trade one Phoenix
/// position), so the market is registered on the spare subaccount `spare`
/// and then pointed back at `sub`. Layout only: these markets never hedge.
fn add_shared_market(env: &mut Env, symbol: &str, phoenix_symbol: &str, sub: u8, spare: u8) {
    let ix = add_market_mapped_ix(env, symbol, phoenix_symbol, spare);
    send_ok(env, vec![ix], "add market");
    let key = market_pda(symbol);
    let mut m: Market = load_acct(env, &key);
    m.isolated_sub = sub;
    store_acct(env, &key, &m);
}

#[test]
fn update_series_empty_series_zero_cache() {
    let (mut env, t0) = setup_now();
    let e = t0 + DAY;
    new_series(&mut env, "SOL", e);
    // a new series has an exactly-zero cache, stamped at creation
    let s = series(&env, "SOL", e);
    assert_eq!((s.liability_usdc, s.cache_slot), (0, current_slot(&env)));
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

    // a cache older than cache_fresh_slots is refused (a series with an
    // open position: an empty one may be stale)
    seed_slots(&mut env, "SOL", s2, &[one_long(-10)]);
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
    // a market with a live series: fresh caches, stale mark
    let e = t0 + DAY;
    new_series(&mut env, "BTC", e);
    update(&mut env, "BTC", e);
    refresh(&mut env);
    warp_slots(&mut env, MARK_FRESH_SLOTS + 10);
    const { assert!(MARK_FRESH_SLOTS + 10 <= CACHE_FRESH_SLOTS) };
    let ix = refresh_nav_ix(&env);
    expect_code(send(&mut env, vec![ix]), UnwickedError::MarkStale);
    prime_market(&mut env.ctx);
    refresh(&mut env);
}

#[test]
fn inactive_market_stale_mark_does_not_halt_nav() {
    let (mut env, t0) = setup_now();
    // no series, no hedge anywhere: stale marks don't matter
    warp_slots(&mut env, MARK_FRESH_SLOTS + 10);
    refresh(&mut env);

    // SOL active (a live series, fresh mark); BTC idle with a stale mark
    let e = t0 + DAY;
    let sol = env.ctx.market("SOL").initial_mark_price_atoms as f64 / 1_000.0;
    env.ctx.move_market_price_usd("SOL", sol);
    new_series(&mut env, "SOL", e);
    update(&mut env, "SOL", e);
    refresh(&mut env);

    // a hedge on BTC makes it active again: its stale mark halts NAV
    set_hedge_lots(&mut env, "BTC", 3);
    let ix = refresh_nav_ix(&env);
    expect_code(send(&mut env, vec![ix]), UnwickedError::MarkStale);
    set_hedge_lots(&mut env, "BTC", 0);
    refresh(&mut env);
    // and SOL's own mark going stale halts it
    warp_slots(&mut env, MARK_FRESH_SLOTS + 1);
    let ix = refresh_nav_ix(&env);
    expect_code(send(&mut env, vec![ix]), UnwickedError::MarkStale);
}

#[test]
fn deposit_withdraw_at_nav() {
    let (mut env, _) = setup_now();
    let admin = env.admin;
    let lp = new_lp(&mut env, admin, 2_000 * USDC);
    refresh(&mut env);
    assert_eq!(vault(&env).nav_usdc, 0);

    // first deposit mints 1:1; minting nothing is refused
    let ix = deposit_ix(&lp, 0, 0);
    expect_code(send(&mut env, vec![ix]), UnwickedError::BelowMinNotional);
    let ix = deposit_ix(&lp, 1_000 * USDC, 1_000 * USDC + 1);
    expect_code(send(&mut env, vec![ix]), UnwickedError::SlippageExceeded);
    let ix = deposit_ix(&lp, 1_000 * USDC, 1_000 * USDC);
    send_ok(&mut env, vec![ix], "deposit");
    assert_eq!(env.ctx.token_amount(&lp.shares), 1_000 * USDC);
    let v = vault(&env);
    assert_eq!(
        (share_supply(&env), v.nav_usdc),
        (1_000 * USDC, 1_000 * USDC)
    );

    // 100 USDC of income lands straight in vault-usdc
    let vault_usdc = pda(&[VAULT_USDC_SEED]);
    let ix = spl_transfer_ix(&lp.usdc, &vault_usdc, &admin, 100 * USDC);
    send_ok(&mut env, vec![ix], "income");
    refresh(&mut env);
    assert_eq!(vault(&env).nav_usdc, 1_100 * USDC);

    // a second LP buys in at the new NAV through the virtual offset,
    // floor(amount * (supply + 1e6) / (NAV + 1e6)); dust is refused
    let lp2_key = env.ctx.add_signer("lp2", 1_000_000_000);
    let lp2 = new_lp(&mut env, lp2_key, 110 * USDC);
    let ix = deposit_ix(&lp2, 1, 0);
    expect_code(send(&mut env, vec![ix]), UnwickedError::BelowMinNotional);
    let ix = deposit_ix(&lp2, 110 * USDC, 0);
    send_ok(&mut env, vec![ix], "lp2 deposit");
    let lp2_shares = 100_009_082;
    assert_eq!(env.ctx.token_amount(&lp2.shares), lp2_shares);
    let v = vault(&env);
    assert_eq!(
        (share_supply(&env), v.nav_usdc),
        (1_000 * USDC + lp2_shares, 1_210 * USDC)
    );
    let ix = withdraw_ix(&lp2, lp2_shares, 110 * USDC - 1);
    send_ok(&mut env, vec![ix], "lp2 out");
    assert_eq!(env.ctx.token_amount(&lp2.usdc), 110 * USDC - 1);

    // withdraw everything: the 1e6 virtual shares keep their slice of the
    // 10% gain, offset * (price - 1) = 0.0999 USDC
    let before = env.ctx.token_amount(&lp.usdc);
    let ix = withdraw_ix(&lp, 1_000 * USDC, 1_100 * USDC + 1);
    expect_code(send(&mut env, vec![ix]), UnwickedError::SlippageExceeded);
    let ix = withdraw_ix(&lp, 1_000 * USDC, 1_099_900_000);
    send_ok(&mut env, vec![ix], "withdraw all");
    let got = env.ctx.token_amount(&lp.usdc) - before;
    assert_eq!(got, 1_099_900_100);
    assert_eq!(env.ctx.token_amount(&lp.shares), 0);
    let v = vault(&env);
    assert_eq!((share_supply(&env), v.nav_usdc), (0, 99_901));
    assert_eq!(env.ctx.token_amount(&vault_usdc), 99_901);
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
    let (vault_usdc, hedger_usdc) = (pda(&[VAULT_USDC_SEED]), env.hedger_usdc);
    set_token_amount(&mut env, &vault_usdc, 400 * USDC);
    set_token_amount(&mut env, &hedger_usdc, 600 * USDC);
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
/// per market, then up to the live-series cap. refresh_nav has to fit one
/// transaction.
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
    for (i, (s, p, sub)) in extra.iter().enumerate() {
        add_shared_market(&mut env, s, p, *sub, 100 + i as u8);
    }
    let hedger_usdc = env.hedger_usdc;
    set_token_amount(&mut env, &hedger_usdc, 10_000 * USDC);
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
    // budget program. At the live-series cap (24) the launch configuration
    // uses 52.
    for sym in &symbols[..4] {
        new_series(&mut env, sym, t0 + 2 * DAY);
    }
    let ix = create_series_ix(&env, "TSLA", t0 + 3 * DAY);
    expect_code(send(&mut env, vec![ix]), UnwickedError::SeriesNotOpen);
    let ups: Vec<Instruction> = nav_accounts(&env)
        .2
        .iter()
        .map(|k| {
            let s: Series = load_acct(&env, k);
            let m: Market = load_acct(&env, &s.market);
            let sym = std::str::from_utf8(&m.symbol)
                .unwrap()
                .trim_end_matches('\0');
            update_series_ix(&env, sym, s.expiry_ts)
        })
        .collect();
    for chunk in ups.chunks(6) {
        send_ok(&mut env, chunk.to_vec(), "update series");
    }
    let ix = refresh_nav_ix(&env);
    let keys = ix.accounts.len() + 3;
    assert_eq!(
        (nav_accounts(&env).2.len(), keys),
        (MAX_TOTAL_LIVE_SERIES as usize, 52)
    );
    // the real LP transaction: compute budget + refresh_nav + deposit/withdraw
    // (the LP is the fee payer); unique keys must stay under the 64 lock limit
    let admin = env.admin;
    let lp = new_lp(&mut env, admin, 2_000 * USDC);
    let mut keys_set: std::collections::HashSet<Pubkey> = std::collections::HashSet::new();
    keys_set.insert(lp.key);
    keys_set.insert(
        "ComputeBudget111111111111111111111111111111"
            .parse()
            .unwrap(),
    );
    for ix2 in [&ix, &deposit_ix(&lp, 1, 0), &withdraw_ix(&lp, 1, 0)] {
        keys_set.insert(ix2.program_id);
        keys_set.extend(ix2.accounts.iter().map(|a| a.pubkey));
    }
    eprintln!(
        "refresh_nav + deposit + withdraw unique keys: {}",
        keys_set.len()
    );
    assert!(keys_set.len() <= 64 - 4, "LP tx keys {}", keys_set.len());
    let meta = send_ok(&mut env, vec![ix], "refresh_nav 24 series");
    eprintln!(
        "refresh_nav: 24 series (live-series cap), {keys} tx keys, {} CU",
        meta.compute_units_consumed
    );
    assert!(meta.compute_units_consumed < 1_400_000);

    // the worst case: every series holds a position in its last slot only
    // (the emptiness check reads all 16), each cache fresh and counted
    let live = nav_accounts(&env).2;
    let ups: Vec<Instruction> = live
        .iter()
        .map(|k| {
            let mut s: Series = load_acct(&env, k);
            s.slots[MAX_STRIKE_SLOTS - 1] = one_long(-10);
            store_acct(&mut env, k, &s);
            let m: Market = load_acct(&env, &s.market);
            let sym = std::str::from_utf8(&m.symbol)
                .unwrap()
                .trim_end_matches(' ');
            update_series_ix(&env, sym, s.expiry_ts)
        })
        .collect();
    for chunk in ups.chunks(6) {
        send_ok(&mut env, chunk.to_vec(), "update held series");
    }
    let ix = refresh_nav_ix(&env);
    let meta = send_ok(&mut env, vec![ix], "refresh_nav 24 held series");
    eprintln!(
        "refresh_nav: 24 series with positions (last slot), {} CU",
        meta.compute_units_consumed
    );
    assert!(meta.compute_units_consumed < 1_400_000);
}

#[test]
fn total_live_series_capped() {
    let (mut env, t0) = setup_now();
    add_mapped_markets(&mut env, &["AA", "BB", "CC", "DD", "EE"]);
    let symbols = ["SOL", "BTC", "AA", "BB", "CC", "DD"];
    for sym in symbols {
        let ixs: Vec<Instruction> = (1..=MAX_LIVE_SERIES as i64)
            .map(|d| create_series_ix(&env, sym, t0 + d * DAY))
            .collect();
        send_ok(&mut env, ixs, "four series");
    }
    let cfg: Config = load_acct(&env, &pda(&[CONFIG_SEED]));
    assert_eq!(cfg.total_live_series, MAX_TOTAL_LIVE_SERIES);
    // EE has free slots, the protocol does not
    let ix = create_series_ix(&env, "EE", t0 + DAY);
    expect_code(send(&mut env, vec![ix]), UnwickedError::SeriesNotOpen);
}

#[test]
fn spacing_frozen_per_series() {
    let (mut env, t0) = setup_now();
    let e = t0 + DAY;
    new_series(&mut env, "SOL", e);
    // pin the reference price to $150 so strikes are round numbers
    let key = series_pda("SOL", e);
    let mut s = series(&env, "SOL", e);
    assert_eq!(s.spacing_bps, 50);
    s.ref_price = 150 * FP;
    store_acct(&mut env, &key, &s);
    let slot = StrikeSlot {
        idx: -20,
        used: true,
        long_qty: UNIT,
        short_qty: UNIT,
    };
    seed_slots(&mut env, "SOL", e, &[slot]);
    update(&mut env, "SOL", e);
    let before = series(&env, "SOL", e);

    let ix = update_market_ix(&env, "SOL", |a| a.spacing_bps = 100);
    send_ok(&mut env, vec![ix], "respace");
    update(&mut env, "SOL", e);
    let after = series(&env, "SOL", e);
    assert_eq!(
        (
            after.liability_usdc,
            after.net_delta_fp,
            after.stress_up_usdc
        ),
        (
            before.liability_usdc,
            before.net_delta_fp,
            before.stress_up_usdc
        )
    );
    // the position mint still names the series' own grid: idx -20 at 50 bps
    let ix = init_mint_ix(&env, "SOL", e, -20, Side::Long);
    send_ok(&mut env, vec![ix], "mint");
    let data = env.ctx.account_data(&pos_pda(&key, -20, Side::Long));
    let hay = String::from_utf8_lossy(&data);
    assert!(hay.contains("floor 135.00"), "strike moved");
    // a series created after the change uses the new spacing
    new_series(&mut env, "SOL", e + DAY);
    assert_eq!(series(&env, "SOL", e + DAY).spacing_bps, 100);
}

#[test]
fn isolated_sub_change_refused_with_live_series() {
    let (mut env, t0) = setup_now();
    new_series(&mut env, "SOL", t0 + DAY);
    let ix = update_market_ix(&env, "SOL", |a| a.isolated_sub = 1);
    expect_code(send(&mut env, vec![ix]), UnwickedError::ParamOutOfBounds);
    // other knobs still move
    let ix = update_market_ix(&env, "SOL", |a| a.hedge_band_usdc = 7);
    send_ok(&mut env, vec![ix], "band");
    // an idle market can move its sub, until it holds a hedge
    let ix = update_market_ix(&env, "BTC", |a| a.isolated_sub = 3);
    send_ok(&mut env, vec![ix], "btc sub");
    set_hedge_lots(&mut env, "BTC", -2);
    let ix = update_market_ix(&env, "BTC", |a| a.isolated_sub = 0);
    expect_code(send(&mut env, vec![ix]), UnwickedError::ParamOutOfBounds);
}

#[test]
fn nav_counts_hedger_token_balances() {
    let (mut env, _) = setup_now();
    refresh(&mut env);
    let base = vault(&env).nav_usdc;
    let (usdc, collateral) = (env.hedger_usdc, env.hedger_collateral);
    set_token_amount(&mut env, &usdc, 250 * USDC);
    set_token_amount(&mut env, &collateral, 150 * USDC);
    refresh(&mut env);
    assert_eq!(vault(&env).nav_usdc, base + 400 * USDC);
    // only the hedger's own associated accounts count
    let fake = clone_account(&mut env, &usdc);
    let mut ix = refresh_nav_ix(&env);
    swap_key(&mut ix, usdc, fake);
    let r = send(&mut env, vec![ix]);
    let want = anchor_err(anchor_lang::error::ErrorCode::ConstraintAddress);
    assert!(
        format!("{:?}", r.expect_err("fake").err).contains(&want),
        "foreign hedger USDC account"
    );
    let mut ix = refresh_nav_ix(&env);
    swap_key(&mut ix, collateral, usdc);
    assert!(send(&mut env, vec![ix]).is_err(), "accounts swapped");
    // collateral counts 1:1 as micro-USDC only while its mint has USDC's
    // 6 decimals
    let mint = env.ctx.phoenix_collateral_mint();
    let mut acc = env.ctx.svm.get_account(&mint).unwrap();
    acc.data[44] = 9;
    env.ctx.svm.set_account(mint, acc).unwrap();
    let ix = refresh_nav_ix(&env);
    expect_code(send(&mut env, vec![ix]), UnwickedError::MathOverflow);
}

#[test]
fn deposit_refused_with_stale_series_cache() {
    let (mut env, t0) = setup_now();
    let admin = env.admin;
    let lp = new_lp(&mut env, admin, 100 * USDC);
    let e = t0 + DAY;
    new_series(&mut env, "SOL", e);
    seed_slots(&mut env, "SOL", e, &[one_long(-10)]);
    update(&mut env, "SOL", e);
    // the cache ages past the mark window but stays inside the cache window
    warp_slots(&mut env, MARK_FRESH_SLOTS + 10);
    prime_market(&mut env.ctx);
    refresh(&mut env);
    let ix = deposit_ix(&lp, 10 * USDC, 0);
    expect_code(send(&mut env, vec![ix]), UnwickedError::NavStale);
    update(&mut env, "SOL", e);
    refresh(&mut env);
    let ix = deposit_ix(&lp, 10 * USDC, 0);
    send_ok(&mut env, vec![ix], "deposit after update");
    // the same holds for withdrawals
    warp_slots(&mut env, MARK_FRESH_SLOTS + 10);
    prime_market(&mut env.ctx);
    refresh(&mut env);
    let ix = withdraw_ix(&lp, 10 * USDC, 0);
    expect_code(send(&mut env, vec![ix]), UnwickedError::NavStale);
}

/// An empty series (no open quantity in any slot) counts as exactly 0 in
/// NAV and stress whatever its stored cache says, may be stale, and stays
/// out of `nav_min_cache_slot`; it must still be passed.
#[test]
fn refresh_nav_ignores_stale_empty_series() {
    let (mut env, t0) = setup_now();
    let admin = env.admin;
    let lp = new_lp(&mut env, admin, 10_000 * USDC);
    let ixs = vec![refresh_nav_ix(&env), deposit_ix(&lp, 10_000 * USDC, 0)];
    send_ok(&mut env, ixs, "refresh + deposit");
    let (held, idle, btc) = (t0 + DAY, t0 + 2 * DAY, t0 + DAY);
    new_series(&mut env, "SOL", held);
    new_series(&mut env, "SOL", idle);
    new_series(&mut env, "BTC", btc);
    seed_slots(
        &mut env,
        "SOL",
        held,
        &[
            StrikeSlot {
                idx: -10,
                used: true,
                long_qty: 3 * UNIT,
                short_qty: 0,
            },
            StrikeSlot {
                idx: 12,
                used: true,
                long_qty: 0,
                short_qty: 2 * UNIT,
            },
        ],
    );
    // the empty ones carry a leftover cache (and a used slot at 0 qty)
    seed_slots(
        &mut env,
        "SOL",
        idle,
        &[StrikeSlot {
            idx: 4,
            used: true,
            long_qty: 0,
            short_qty: 0,
        }],
    );
    set_cache(&mut env, "SOL", idle, 777 * USDC, 999 * USDC, 100 * USDC);
    set_cache(&mut env, "BTC", btc, 50 * USDC, 60 * USDC, 900 * USDC);

    // all ages past cache_fresh_slots; only the series with positions is
    // updated
    warp_slots(&mut env, CACHE_FRESH_SLOTS + 10);
    prime_market(&mut env.ctx);
    update(&mut env, "SOL", held);
    refresh(&mut env);
    let slot = current_slot(&env);
    let v = vault(&env);
    let h = series(&env, "SOL", held);
    assert!(h.liability_usdc > 0 && v.stress_loss_usdc > 0);
    for (sym, e) in [("SOL", idle), ("BTC", btc)] {
        assert!(slot - series(&env, sym, e).cache_slot > CACHE_FRESH_SLOTS);
    }
    assert_eq!((v.nav_slot, v.nav_min_cache_slot), (slot, h.cache_slot));
    // the leftover caches count for nothing: the same NAV and stress as with
    // them zeroed
    set_cache(&mut env, "SOL", idle, 0, 0, 0);
    set_cache(&mut env, "BTC", btc, 0, 0, 0);
    for (sym, e) in [("SOL", idle), ("BTC", btc)] {
        let key = series_pda(sym, e);
        let mut s = series(&env, sym, e);
        s.net_delta_fp = 0;
        store_acct(&mut env, &key, &s);
    }
    warp_slots(&mut env, 1);
    refresh(&mut env);
    let z = vault(&env);
    assert_eq!(
        (z.nav_usdc, z.stress_loss_usdc),
        (v.nav_usdc, v.stress_loss_usdc)
    );
    // and NAV holds the series with positions: deposits minus its liability
    assert!(
        (v.nav_usdc + h.liability_usdc).abs_diff(10_000 * USDC) < 5 * USDC,
        "nav {} + liability {}",
        v.nav_usdc,
        h.liability_usdc
    );

    // the set is still checked in full: an empty series can't be left out
    let (markets, subs, all) = nav_accounts(&env);
    for gone in [series_pda("SOL", idle), series_pda("BTC", btc)] {
        let without: Vec<Pubkey> = all.iter().copied().filter(|k| *k != gone).collect();
        let ix = refresh_nav_ix_with(&env, &markets, &subs, &without);
        expect_code(send(&mut env, vec![ix]), UnwickedError::InvalidSeriesSet);
    }
    // one unit in it and its stale cache is refused, until it is updated
    seed_slots(
        &mut env,
        "SOL",
        idle,
        &[StrikeSlot {
            idx: 4,
            used: true,
            long_qty: 0,
            short_qty: 1,
        }],
    );
    let ix = refresh_nav_ix(&env);
    expect_code(send(&mut env, vec![ix]), UnwickedError::CacheStale);
    update(&mut env, "SOL", idle);
    refresh(&mut env);
    assert_eq!(vault(&env).nav_min_cache_slot, h.cache_slot);
}

/// Deposits and withdrawals go through with only empty series live, their
/// caches past the mark window (and the cache window): no update needed.
#[test]
fn deposit_ok_with_stale_empty_series() {
    let (mut env, t0) = setup_now();
    let admin = env.admin;
    let lp = new_lp(&mut env, admin, 100 * USDC);
    let e = t0 + DAY;
    new_series(&mut env, "SOL", e);
    new_series(&mut env, "BTC", e);
    warp_slots(&mut env, CACHE_FRESH_SLOTS + 10);
    prime_market(&mut env.ctx);
    let ixs = vec![refresh_nav_ix(&env), deposit_ix(&lp, 10 * USDC, 0)];
    send_ok(&mut env, ixs, "refresh + deposit, stale empty series");
    let slot = current_slot(&env);
    let v = vault(&env);
    assert_eq!((v.nav_slot, v.nav_min_cache_slot), (slot, slot));
    assert!(slot - series(&env, "SOL", e).cache_slot > CACHE_FRESH_SLOTS);
    assert_eq!(env.ctx.token_amount(&lp.shares), 10 * USDC);
    let ixs = vec![refresh_nav_ix(&env), withdraw_ix(&lp, 4 * USDC, 0)];
    send_ok(&mut env, ixs, "refresh + withdraw, stale empty series");

    // a position in one of them: its cache is now needed, fresh
    seed_slots(&mut env, "SOL", e, &[one_long(-10)]);
    let ixs = vec![refresh_nav_ix(&env), deposit_ix(&lp, 10 * USDC, 0)];
    expect_code(send(&mut env, ixs), UnwickedError::CacheStale);
    warp_slots(&mut env, 1);
    let ixs = vec![
        update_series_ix(&env, "SOL", e),
        refresh_nav_ix(&env),
        deposit_ix(&lp, 10 * USDC, 0),
    ];
    send_ok(&mut env, ixs, "update + refresh + deposit");
    assert_eq!(
        vault(&env).nav_min_cache_slot,
        series(&env, "SOL", e).cache_slot
    );
}

#[test]
fn deposit_refused_when_nav_older_than_2_slots() {
    let (mut env, _) = setup_now();
    let admin = env.admin;
    let lp = new_lp(&mut env, admin, 100 * USDC);
    refresh(&mut env);
    warp_slots(&mut env, DEPOSIT_NAV_FRESH_SLOTS);
    let ix = deposit_ix(&lp, 10 * USDC, 0);
    send_ok(&mut env, vec![ix], "deposit 2 slots later");
    warp_slots(&mut env, 1);
    let ix = deposit_ix(&lp, 10 * USDC, 0);
    expect_code(send(&mut env, vec![ix]), UnwickedError::NavStale);
    let ix = withdraw_ix(&lp, 5 * USDC, 0);
    expect_code(send(&mut env, vec![ix]), UnwickedError::NavStale);
    // refresh and act in one transaction
    let ixs = vec![refresh_nav_ix(&env), deposit_ix(&lp, 10 * USDC, 0)];
    send_ok(&mut env, ixs, "refresh + deposit");
}

#[test]
fn deposit_refused_when_paused_withdraw_allowed() {
    let (mut env, _) = setup_now();
    let admin = env.admin;
    let lp = new_lp(&mut env, admin, 100 * USDC);
    refresh(&mut env);
    let ix = deposit_ix(&lp, 50 * USDC, 0);
    send_ok(&mut env, vec![ix], "deposit");
    let ix = set_paused_ix(&env, true);
    send_ok(&mut env, vec![ix], "pause");
    refresh(&mut env);
    let ix = deposit_ix(&lp, 10 * USDC, 0);
    expect_code(send(&mut env, vec![ix]), UnwickedError::Paused);
    let ix = withdraw_ix(&lp, 20 * USDC, 0);
    send_ok(&mut env, vec![ix], "withdraw while paused");
    let ix = set_paused_ix(&env, false);
    send_ok(&mut env, vec![ix], "unpause");
    let ix = deposit_ix(&lp, 10 * USDC, 0);
    send_ok(&mut env, vec![ix], "deposit after unpause");
}

#[test]
fn inflation_attack_unprofitable() {
    let (mut env, _) = setup_now();
    let admin = env.admin;
    let x = 1_000 * USDC; // the donation
    let attacker = new_lp(&mut env, admin, USDC + x);
    refresh(&mut env);
    // $1 in, then out down to a single share
    let ix = deposit_ix(&attacker, USDC, 0);
    send_ok(&mut env, vec![ix], "attacker deposit");
    let ix = withdraw_ix(&attacker, USDC - 1, 0);
    send_ok(&mut env, vec![ix], "down to one share");
    assert_eq!(share_supply(&env), 1);
    // donate straight into vault-usdc and mark it into NAV
    let vault_usdc = pda(&[VAULT_USDC_SEED]);
    let ix = spl_transfer_ix(&attacker.usdc, &vault_usdc, &admin, x);
    send_ok(&mut env, vec![ix], "donation");
    refresh(&mut env);
    assert_eq!(vault(&env).nav_usdc, x + 1);

    // the victim deposits as much as was donated, then leaves
    let d = x;
    let victim_key = env.ctx.add_signer("victim", 1_000_000_000);
    let victim = new_lp(&mut env, victim_key, d);
    let ix = deposit_ix(&victim, d, 1);
    send_ok(&mut env, vec![ix], "victim deposit");
    let shares = env.ctx.token_amount(&victim.shares);
    let ix = withdraw_ix(&victim, shares, 0);
    send_ok(&mut env, vec![ix], "victim out");
    let victim_loss = d - env.ctx.token_amount(&victim.usdc);
    // then the attacker cashes the last share
    let before = env.ctx.token_amount(&attacker.usdc);
    let ix = withdraw_ix(&attacker, 1, 0);
    send_ok(&mut env, vec![ix], "attacker out");
    let attacker_back = env.ctx.token_amount(&attacker.usdc) - before;
    eprintln!(
        "inflation: victim shares {shares}, victim loss {victim_loss} µUSDC, attacker got {attacker_back} µUSDC back of a {x} donation"
    );
    assert!(victim_loss < d / 1_000, "victim lost {victim_loss}");
    assert!(attacker_back < x / 1_000, "attacker got {attacker_back}");
    // the attacker's round trip loses about the whole donation
    let attacker_end = env.ctx.token_amount(&attacker.usdc);
    assert!(attacker_end < USDC + x / 1_000);
}

#[test]
fn dust_holder_cannot_lock_deposits() {
    let (mut env, _) = setup_now();
    let admin = env.admin;
    let lp = new_lp(&mut env, admin, 5 * USDC);
    refresh(&mut env);
    let ix = deposit_ix(&lp, 5 * USDC, 0);
    send_ok(&mut env, vec![ix], "deposit");
    // the holder burns down to 1 share outside the program (a lost key would
    // leave the same state); NAV stays $5
    let share_mint = pda(&[SHARE_MINT_SEED]);
    let ix = token2022_burn_ix(&lp.shares, &share_mint, &admin, 5 * USDC - 1);
    send_ok(&mut env, vec![ix], "burn to dust");
    assert_eq!(share_supply(&env), 1);
    // new capital still gets in, at a fair price
    let lp2_key = env.ctx.add_signer("lp2", 1_000_000_000);
    let lp2 = new_lp(&mut env, lp2_key, 9 * USDC);
    let ix = deposit_ix(&lp2, 9 * USDC, 1);
    send_ok(&mut env, vec![ix], "deposit next to a dust holder");
    let shares = env.ctx.token_amount(&lp2.shares);
    let ix = withdraw_ix(&lp2, shares, 0);
    send_ok(&mut env, vec![ix], "out again");
    let loss = 9 * USDC - env.ctx.token_amount(&lp2.usdc);
    eprintln!("dust holder: newcomer shares {shares}, round-trip loss {loss} µUSDC");
    assert!(loss <= 10, "lost {loss}");
}
