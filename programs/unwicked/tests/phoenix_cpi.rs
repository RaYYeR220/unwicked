#![cfg(feature = "localnet-debug")]
//! The hedger PDA trades Phoenix perps by CPI: Ember + Phoenix deposit, an
//! IOC market order, and Hawkeye position/equity reads, all signed by
//! `[b"hedger", bump]`, inside the Phoenix LiteSVM fixture running the
//! mainnet program binaries.
//!
//! Needs the SBF build with the debug instructions:
//!   anchor build --tools-version v1.52 --arch v0 -- --features localnet-debug
//! then:
//!   cargo test -p unwicked --features localnet-debug --test phoenix_cpi -- --nocapture
//! The first run fetches Phoenix/Ember/Hawkeye from mainnet RPC (see
//! tests/common/phoenix_fixture.rs).
mod common;

use anchor_lang::AnchorDeserialize;
use common::phoenix_fixture::*;
use litesvm::types::TransactionMetadata;
use phoenix_rise::accounts::perp_asset_map::PerpAssetMap;
use unwicked::errors::UnwickedError;
use unwicked::ix::debug::DebugReadOut;
use unwicked::math::fixed::FP;
use unwicked::phoenix::read::{parse_map_entry, qlpbl_to_fp};

/// $10,000 in micro-USDC.
const DEPOSIT: u64 = 10_000_000_000;
const BID: u8 = 0;
const ASK: u8 = 1;

fn read(env: &mut Env, symbol: &str) -> (DebugReadOut, TransactionMetadata) {
    let ix = debug_read_ix(env, symbol);
    let meta = send_ok(env, vec![ix], "debug_read");
    let out = DebugReadOut::try_from_slice(&meta.return_data.data).expect("read return data");
    (out, meta)
}

/// USD price of one tick of `symbol`, in FP.
fn tick_fp(env: &Env, symbol: &str) -> u128 {
    let map = env
        .ctx
        .account_data(&addr(&env.ctx.fixture.addresses.perp_asset_map));
    let e = parse_map_entry(&map, asset_index(&env.ctx, symbol)).unwrap();
    qlpbl_to_fp(e.tick_size as u128, e.base_lot_decimals).unwrap()
}

fn fixture_price_fp(env: &Env, symbol: &str) -> u128 {
    // fixture prices are in 1e-3 USD atoms
    env.ctx.market(symbol).initial_mark_price_atoms as u128 * FP / 1_000
}

#[test]
fn perp_asset_map_offsets_match_crate() {
    let ctx = new_context();
    let data = ctx.account_data(&addr(&ctx.fixture.addresses.perp_asset_map));
    let map = PerpAssetMap::try_from_account_bytes(&data).unwrap();
    // the crate iterates live perp slots in account order; ours reads slot i
    let live: Vec<u32> = (0..map.slots_used())
        .filter(|&i| parse_map_entry(&data, i).is_ok())
        .collect();
    let mut seen = 0;
    for (entry, &i) in map.iter().zip(live.iter()) {
        let entry = entry.unwrap();
        let m = entry.metadata;
        let ours = parse_map_entry(&data, i).unwrap();
        let price = m.oracle_price().mark_price.price;
        let s = m.static_market_params();
        let sym = std::str::from_utf8(&ours.symbol)
            .unwrap()
            .trim_end_matches('\0');
        eprintln!(
            "slot {i}: {sym} map_index {} asset_id {}",
            m.map_index(),
            ours.asset_id
        );
        assert!(entry.symbol.matches(sym), "symbol @{i}");
        assert_eq!(ours.mark_slot, price.slot, "slot @{i}");
        assert_eq!(ours.mark_ticks, price.ticks.as_inner(), "ticks @{i}");
        assert_eq!(ours.tick_size, s.tick_size.as_inner(), "tick size @{i}");
        assert_eq!(ours.base_lot_decimals, s.base_lot_decimals, "decimals @{i}");
        assert_eq!(ours.asset_id, s.asset_id(), "asset id @{i}");
        assert_eq!(ours.market_account, s.market_account, "market @{i}");
        assert!(ours.mark_ticks > 0);
        seen += 1;
    }
    assert_eq!(seen, 3, "BTC, ETH, SOL");
    let sol = asset_index(&ctx, "SOL");
    let e = parse_map_entry(&data, sol).unwrap();
    assert_eq!(
        e.market_account,
        addr(&ctx.market("SOL").orderbook).to_bytes()
    );
}

#[test]
fn pda_hedger_round_trip() {
    let mut env = setup();

    // $10,000 USDC -> Ember -> Phoenix collateral, signed by the hedger PDA
    let dep = {
        let ix = debug_deposit_ix(&env, DEPOSIT);
        send_ok(&mut env, vec![ix], "debug_deposit")
    };
    assert_eq!(
        env.ctx.token_amount(&env.hedger_usdc),
        HEDGER_USDC - DEPOSIT
    );

    // buy 10 SOL lots IOC by CPI
    let hedge = {
        let ix = debug_hedge_ix(&env, "SOL", BID, 10);
        send_ok(&mut env, vec![ix], "debug_hedge")
    };
    // a buy pays quote lots in (fee included) and receives base lots out:
    // 10 lots at 150.5 = 15,050,000 quote lots + 3.5 bps taker fee
    let fill = hedge.logs.iter().find(|l| l.contains("fill ")).unwrap();
    assert!(
        fill.ends_with("fill base in 0 out 10 quote in 15055268 out 0"),
        "{fill}"
    );
    // one IOC order through cpi_market_order (checks + builder + CPI)
    let order_cu = probe_deltas(&hedge.logs);

    let (out, rd) = read(&mut env, "SOL");
    eprintln!("read: {out:?}");
    assert_eq!(out.position.base_lots, 10, "position after a 10-lot buy");

    let tick = tick_fp(&env, "SOL");
    let pushed = fixture_price_fp(&env, "SOL");
    assert!(
        out.mark.price_fp.abs_diff(pushed) <= tick,
        "mark {} vs pushed {}",
        out.mark.price_fp,
        pushed
    );
    // the buy lifts the first maker ask (150.5)
    assert!(
        out.position.entry_fp.abs_diff(pushed + FP / 2) <= tick,
        "entry {}",
        out.position.entry_fp
    );
    // equity = deposit - taker fee - (entry - mark) * 0.1 SOL, within $1
    assert!(
        out.equity.abs_diff(DEPOSIT) < 1_000_000,
        "equity {}",
        out.equity
    );

    // probes in debug_read: read_mark | tail split | read_position | read_equity
    let read_cu = probe_deltas(&rd.logs);
    eprintln!(
        "CU deposit: tx {} | ember {:?} | phoenix {:?}",
        dep.compute_units_consumed,
        program_cu(&dep.logs, &EMBER),
        program_cu(&dep.logs, &PHOENIX)
    );
    eprintln!(
        "CU IOC order: cpi_market_order {:?} | phoenix {:?} | tx {}",
        order_cu,
        program_cu(&hedge.logs, &PHOENIX),
        hedge.compute_units_consumed
    );
    eprintln!(
        "CU reads: read_mark/split/read_position/read_equity {:?} | hawkeye {:?} | tx {}",
        read_cu,
        program_cu(&rd.logs, &HAWKEYE),
        rd.compute_units_consumed
    );
    assert!(order_cu[0] < 100_000, "IOC order CU {}", order_cu[0]);
    assert!(
        read_cu.iter().sum::<u64>() < 100_000,
        "reads CU {read_cu:?}"
    );
}

#[test]
fn mark_stale_detected() {
    let mut env = setup();
    let (out, _) = read(&mut env, "SOL");
    let slot = env
        .ctx
        .svm
        .get_sysvar::<anchor_lang::solana_program::clock::Clock>()
        .slot;
    assert!(slot - out.mark.slot <= MARK_FRESH);
    env.ctx.svm.warp_to_slot(out.mark.slot + 60);
    let err = {
        let ix = debug_read_ix(&env, "SOL");
        send(&mut env, vec![ix])
    }
    .expect_err("stale mark must be refused");
    let want = custom(6000 + UnwickedError::MarkStale as u32);
    assert!(format!("{:?}", err.err).contains(&want), "{:?}", err.err);
}

const MARK_FRESH: u64 = unwicked::constants::MARK_FRESH_SLOTS;

#[test]
fn mark_tracks_oracle_push() {
    let mut env = setup();
    env.ctx.move_market_price_usd("SOL", 151.234);
    let (out, _) = read(&mut env, "SOL");
    let want = 151_234 * FP / 1_000;
    assert!(
        out.mark.price_fp.abs_diff(want) <= tick_fp(&env, "SOL"),
        "mark {} vs pushed {}",
        out.mark.price_fp,
        want
    );
}

#[test]
fn pda_hedger_sells_and_withdraws() {
    let mut env = setup();
    {
        let ix = debug_deposit_ix(&env, DEPOSIT);
        send_ok(&mut env, vec![ix], "debug_deposit")
    };
    let ix = debug_hedge_ix(&env, "SOL", ASK, 7);
    let short = send_ok(&mut env, vec![ix], "short 7");
    // a sell pays base lots in and receives quote lots out
    let fill = short.logs.iter().find(|l| l.contains("fill ")).unwrap();
    assert!(
        fill.contains("fill base in 7 out 0 quote in 0 out "),
        "{fill}"
    );
    let (out, _) = read(&mut env, "SOL");
    assert_eq!(out.position.base_lots, -7);
    assert!(out.position.upnl_usdc < 0, "short entered below the mark");
    {
        let ix = debug_hedge_ix(&env, "SOL", BID, 7);
        send_ok(&mut env, vec![ix], "close")
    };
    let (out, _) = read(&mut env, "SOL");
    assert_eq!(out.position.base_lots, 0);

    // withdraw $1,000 back to the hedger's USDC account
    let slot = env
        .ctx
        .svm
        .get_sysvar::<anchor_lang::solana_program::clock::Clock>()
        .slot;
    env.ctx.svm.warp_to_slot(slot + 1_000);
    prime_market(&mut env.ctx);
    let before = env.ctx.token_amount(&env.hedger_usdc);
    let wd = {
        let ix = debug_withdraw_ix(&env, 1_000_000_000);
        send_ok(&mut env, vec![ix], "debug_withdraw")
    };
    let after = env.ctx.token_amount(&env.hedger_usdc);
    eprintln!(
        "withdraw: +{} micro-USDC, CU {}",
        after - before,
        wd.compute_units_consumed
    );
    assert!(after > before && after - before <= 1_000_000_000);
}

#[test]
fn pda_hedger_isolated_subaccount() {
    let mut env = setup();
    {
        let ix = debug_deposit_ix(&env, DEPOSIT);
        send_ok(&mut env, vec![ix], "debug_deposit")
    };
    // register sub 1, sync capabilities, move $2,000 in, short 5 SOL lots from it
    let ix = debug_open_isolated_ix(&env, 1, 2_000_000_000, "SOL", ASK, 5);
    let open = send_ok(&mut env, vec![ix], "debug_open_isolated");
    eprintln!(
        "isolated open tx CU {} (phoenix {:?})",
        open.compute_units_consumed,
        program_cu(&open.logs, &PHOENIX)
    );
    let ix = debug_read_sub_ix(&env, "SOL", 1);
    let sub = send_ok(&mut env, vec![ix], "read sub 1");
    let sub = DebugReadOut::try_from_slice(&sub.return_data.data).unwrap();
    assert_eq!(sub.position.base_lots, -5);
    assert!(
        sub.equity.abs_diff(2_000_000_000) < 1_000_000,
        "sub equity {}",
        sub.equity
    );
    let (cross, _) = read(&mut env, "SOL");
    assert_eq!(cross.position.base_lots, 0);
    assert!(
        cross.equity.abs_diff(DEPOSIT - 2_000_000_000) < 1_000_000,
        "cross equity {}",
        cross.equity
    );
}

#[test]
fn read_refuses_foreign_trader() {
    let mut env = setup();
    let mut ix = debug_read_ix(&env, "SOL");
    let foreign = addr(&env.ctx.actor("taker0").trader_account);
    for m in ix.accounts.iter_mut() {
        if m.pubkey == env.trader {
            m.pubkey = foreign;
        }
    }
    let err = send(&mut env, vec![ix]).expect_err("foreign trader account must be refused");
    let want = custom(6000 + UnwickedError::Unauthorized as u32);
    assert!(format!("{:?}", err.err).contains(&want), "{:?}", err.err);
}
