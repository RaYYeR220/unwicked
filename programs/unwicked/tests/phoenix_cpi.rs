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

use anchor_lang::error::ErrorCode;
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::AnchorDeserialize;
use common::phoenix_fixture::*;
use litesvm::types::TransactionMetadata;
use phoenix_rise::accounts::global_config::GlobalConfig;
use phoenix_rise::accounts::multi_arena::MultiArenaHeader;
use phoenix_rise::accounts::perp_asset_map::PerpAssetMap;
use phoenix_rise::accounts::PhoenixAccount;
use unwicked::errors::UnwickedError;
use unwicked::ix::debug::DebugReadOut;
use unwicked::math::fixed::FP;
use unwicked::phoenix::read::{parse_map_entry, qlpbl_to_fp, PhoenixKeys, ARENA_NUM_ARENAS};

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

/// The transaction must fail with `want` (a `Custom(n)` string).
fn expect_refused(env: &mut Env, ix: Instruction, want: &str) {
    let err = send(env, vec![ix]).expect_err("must be refused");
    assert!(
        format!("{:?}", err.err).contains(want),
        "want {want}, got {:?}",
        err.err
    );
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
    let theirs: Vec<_> = map.iter().collect();
    assert_eq!(theirs.len(), live.len(), "live slot count");
    let mut seen = 0;
    for (entry, &i) in theirs.into_iter().zip(live.iter()) {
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

    // global config keys: ours vs the crate decoder vs the fixture addresses
    let a = &ctx.fixture.addresses;
    let gc_data = ctx.account_data(&addr(&a.global_config));
    let gc = GlobalConfig::try_from_account_bytes(&gc_data).unwrap();
    let keys = PhoenixKeys::parse(&gc_data).unwrap();
    assert_eq!(keys.perp_asset_map().to_bytes(), gc.perp_asset_map_key());
    assert_eq!(
        keys.gti_header().to_bytes(),
        gc.global_trader_index_header_key()
    );
    assert_eq!(
        keys.atb_header().to_bytes(),
        gc.active_trader_buffer_header_key()
    );
    assert_eq!(keys.global_vault().to_bytes(), gc.global_vault_key());
    assert_eq!(
        keys.collateral_mint().to_bytes(),
        gc.canonical_token_mint_key()
    );
    assert_eq!(keys.withdraw_queue().to_bytes(), gc.withdraw_queue_key());
    assert_eq!(keys.perp_asset_map(), addr(&a.perp_asset_map));
    assert_eq!(keys.gti_header(), addr(&a.global_trader_index[0]));
    assert_eq!(keys.atb_header(), addr(&a.active_trader_buffer[0]));
    assert_eq!(keys.global_vault(), addr(&a.global_vault));
    assert_eq!(keys.collateral_mint(), ctx.phoenix_collateral_mint());
    assert_eq!(keys.withdraw_queue(), addr(&a.withdraw_queue));

    // multi-arena num_arenas: ours vs the crate, and = the fixture group sizes
    for (key, kind, len) in [
        (
            keys.gti_header(),
            PhoenixAccount::GlobalTraderIndexHeader,
            a.global_trader_index.len(),
        ),
        (
            keys.atb_header(),
            PhoenixAccount::ActiveTraderBufferHeader,
            a.active_trader_buffer.len(),
        ),
    ] {
        let d = ctx.account_data(&key);
        let h = MultiArenaHeader::try_from_account_bytes("arena", &d, kind.discriminant()).unwrap();
        let ours = u16::from_le_bytes(
            d[ARENA_NUM_ARENAS..ARENA_NUM_ARENAS + 2]
                .try_into()
                .unwrap(),
        );
        assert_eq!(ours, h.num_arenas());
        assert_eq!(ours as usize, len);
    }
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

    // probes in debug_read: keys + read_mark | HawkeyeView::new | read_position | read_equity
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
        "CU reads: keys+read_mark/view/read_position/read_equity {:?} | hawkeye {:?} | tx {}",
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

#[test]
fn refuses_wrong_global_config() {
    let mut env = setup();
    let real = addr(&env.ctx.fixture.addresses.global_config);
    let fake = clone_account(&mut env, &real);
    let mut ix = debug_read_ix(&env, "SOL");
    swap_key(&mut ix, real, fake);
    expect_refused(&mut env, ix, &anchor_err(ErrorCode::ConstraintAddress));
    let mut ix = debug_hedge_ix(&env, "SOL", BID, 1);
    swap_key(&mut ix, real, fake);
    expect_refused(&mut env, ix, &anchor_err(ErrorCode::ConstraintAddress));
}

#[test]
fn refuses_fake_perp_asset_map() {
    let mut env = setup();
    let real = addr(&env.ctx.fixture.addresses.perp_asset_map);
    let fake = clone_account(&mut env, &real);
    for mut ix in [
        debug_read_ix(&env, "SOL"),
        debug_hedge_ix(&env, "SOL", BID, 1),
        debug_withdraw_ix(&env, 1_000_000),
    ] {
        swap_key(&mut ix, real, fake);
        expect_refused(&mut env, ix, &anchor_err(ErrorCode::ConstraintAddress));
    }
}

#[test]
fn refuses_foreign_trader_index_accounts() {
    let mut env = setup();
    let gti = addr(&env.ctx.fixture.addresses.global_trader_index[0]);
    // a copy of the GTI header in its place
    let fake = clone_account(&mut env, &gti);
    let mut ix = debug_read_ix(&env, "SOL");
    swap_key(&mut ix, gti, fake);
    expect_refused(&mut env, ix, &anchor_err(ErrorCode::ConstraintAddress));
    // a foreign arena: the header claims 2 arenas, arena 1 is not Phoenix's PDA
    let mut acc = env.ctx.svm.get_account(&gti).unwrap();
    acc.data[ARENA_NUM_ARENAS..ARENA_NUM_ARENAS + 2].copy_from_slice(&2u16.to_le_bytes());
    env.ctx.svm.set_account(gti, acc).unwrap();
    for mut ix in [
        debug_read_ix(&env, "SOL"),
        debug_hedge_ix(&env, "SOL", BID, 1),
    ] {
        let at = ix.accounts.iter().position(|m| m.pubkey == gti).unwrap();
        let mut arena = ix.accounts[at].clone();
        arena.pubkey = fake;
        ix.accounts.insert(at + 1, arena);
        expect_refused(&mut env, ix, &anchor_err(ErrorCode::ConstraintSeeds));
    }
}

#[test]
fn refuses_asset_of_another_market() {
    let mut env = setup();
    // SOL's map slot with our BTC market account
    for mut ix in [
        debug_read_ix(&env, "SOL"),
        debug_hedge_ix(&env, "SOL", BID, 1),
    ] {
        swap_key(&mut ix, market_pda("SOL"), market_pda("BTC"));
        expect_refused(&mut env, ix, &anchor_err(ErrorCode::ConstraintAddress));
    }
    // BTC market + BTC slot but SOL's orderbook
    let mut ix = debug_hedge_ix(&env, "BTC", BID, 1);
    swap_key(
        &mut ix,
        addr(&env.ctx.market("BTC").orderbook),
        addr(&env.ctx.market("SOL").orderbook),
    );
    expect_refused(&mut env, ix, &anchor_err(ErrorCode::ConstraintAddress));
}

#[test]
fn collateral_moves_only_through_hedger_token_accounts() {
    let mut env = setup();
    {
        let ix = debug_deposit_ix(&env, DEPOSIT);
        send_ok(&mut env, vec![ix], "debug_deposit")
    };
    let taker = env.ctx.actor("taker0");
    let (their_usdc, their_collateral) = (
        addr(&taker.fake_usdc_token_account),
        addr(&taker.phoenix_token_account),
    );
    let owner = anchor_err(ErrorCode::ConstraintTokenOwner);
    // withdraw paying out to someone else's USDC or collateral account
    let mut ix = debug_withdraw_ix(&env, 1_000_000_000);
    swap_key(&mut ix, env.hedger_usdc, their_usdc);
    expect_refused(&mut env, ix, &owner);
    let mut ix = debug_withdraw_ix(&env, 1_000_000_000);
    swap_key(&mut ix, env.hedger_collateral, their_collateral);
    expect_refused(&mut env, ix, &owner);
    // the USDC slot holding a collateral account: wrong mint
    let mut ix = debug_withdraw_ix(&env, 1_000_000_000);
    swap_key(&mut ix, env.hedger_usdc, env.hedger_collateral);
    expect_refused(&mut env, ix, &anchor_err(ErrorCode::ConstraintTokenMint));
    // deposit from someone else's USDC account
    let mut ix = debug_deposit_ix(&env, 1_000_000);
    swap_key(&mut ix, env.hedger_usdc, their_usdc);
    expect_refused(&mut env, ix, &owner);
    // a USDC mint other than config.usdc_mint
    let mut ix = debug_deposit_ix(&env, 1_000_000);
    swap_key(
        &mut ix,
        env.ctx.fake_usdc_mint(),
        env.ctx.phoenix_collateral_mint(),
    );
    expect_refused(&mut env, ix, &anchor_err(ErrorCode::ConstraintAddress));
}

#[test]
fn debug_probes_need_the_admin() {
    let mut env = setup();
    let stranger = env.ctx.actor("taker1");
    let stranger_key = addr(&stranger.pubkey);
    let mut ix = debug_read_ix(&env, "SOL");
    swap_key(&mut ix, env.admin, stranger_key);
    let err = env
        .ctx
        .try_send_instructions_with_metadata(vec![cu_limit_ix(), ix], &stranger.seed)
        .expect_err("non-admin must be refused");
    let want = custom(6000 + UnwickedError::Unauthorized as u32);
    assert!(format!("{:?}", err.err).contains(&want), "{:?}", err.err);
}
