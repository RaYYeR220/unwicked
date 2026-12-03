#![cfg(feature = "localnet-debug")]
//! Series creation and Token-2022 position mints, inside the Phoenix fixture.
//!
//!   anchor build --tools-version v1.52 --arch v0 -- --features localnet-debug
//!   cargo test -p unwicked --features localnet-debug --test series
mod common;

use anchor_lang::solana_program::clock::Clock;
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::solana_program::pubkey::Pubkey;
use anchor_lang::ToAccountMetas;
use anchor_lang::{system_program, AccountDeserialize, AnchorDeserialize, InstructionData};
use common::phoenix_fixture::*;
use unwicked::constants::*;
use unwicked::errors::UnwickedError;
use unwicked::ix::debug::DebugReadOut;
use unwicked::math::bs::Side;
use unwicked::math::fixed::FP;
use unwicked::state::{Market, Series};

const T0: i64 = 1_796_400_000; // 2026-12-04 15:00:00 UTC
const DAY: i64 = 86_400;

fn set_now(env: &mut Env, ts: i64) {
    let mut c = env.ctx.svm.get_sysvar::<Clock>();
    c.unix_timestamp = ts;
    env.ctx.svm.set_sysvar(&c);
}

fn series_pda(symbol: &str, expiry: i64) -> Pubkey {
    pda(&[
        SERIES_SEED,
        market_pda(symbol).as_ref(),
        &expiry.to_le_bytes(),
    ])
}

fn pos_pda(series: &Pubkey, idx: i16, side: Side) -> Pubkey {
    pda(&[POS_SEED, series.as_ref(), &idx.to_le_bytes(), &[side as u8]])
}

fn create_ix(
    env: &Env,
    signer: Pubkey,
    symbol: &str,
    expiry: i64,
    kind: u8,
    ev: i64,
    cutoff: i64,
) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::CreateSeries {
            signer,
            config: pda(&[CONFIG_SEED]),
            market: market_pda(symbol),
            series: series_pda(symbol, expiry),
            perp_asset_map: addr(&a.perp_asset_map),
            global_config: addr(&a.global_config),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::CreateSeries {
            expiry_ts: expiry,
            kind,
            label: [7u8; 24],
            event_ts: ev,
            event_var_ppm: 123,
            sale_cutoff_secs: cutoff,
        }
        .data(),
    }
}

fn mint_ix(env: &Env, symbol: &str, expiry: i64, idx: i16, side: Side) -> Instruction {
    let series = series_pda(symbol, expiry);
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::InitPositionMint {
            payer: env.admin,
            series,
            market: market_pda(symbol),
            position_mint: pos_pda(&series, idx, side),
            token_2022_program: anchor_spl::token_2022::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::InitPositionMint {
            strike_idx: idx,
            side,
        }
        .data(),
    }
}

fn expect_refused(env: &mut Env, ix: Instruction, code: UnwickedError) {
    let err = send(env, vec![ix]).expect_err("must be refused");
    let want = custom(6000 + code as u32);
    assert!(
        format!("{:?}", err.err).contains(&want),
        "want {want}, got {:?}",
        err.err
    );
}

fn load_series(env: &Env, key: &Pubkey) -> Series {
    Series::try_deserialize(&mut env.ctx.account_data(key).as_slice()).unwrap()
}

fn mark(env: &mut Env, symbol: &str) -> u128 {
    let ix = debug_read_ix(env, symbol);
    let meta = send_ok(env, vec![ix], "debug_read");
    DebugReadOut::try_from_slice(&meta.return_data.data)
        .unwrap()
        .mark
        .price_fp
}

/// Name of the TokenMetadata TLV of a Token-2022 mint.
fn metadata_fields(data: &[u8], mint: &Pubkey) -> (String, String, String) {
    let mut p = 166;
    while p + 4 <= data.len() {
        let len = u16::from_le_bytes([data[p + 2], data[p + 3]]) as usize;
        let v = &data[p + 4..p + 4 + len];
        if len > 64 && &v[32..64] == mint.as_ref() {
            let mut o = 64;
            let mut s = || {
                let n = u32::from_le_bytes(v[o..o + 4].try_into().unwrap()) as usize;
                let r = String::from_utf8(v[o + 4..o + 4 + n].to_vec()).unwrap();
                o += 4 + n;
                r
            };
            return (s(), s(), s());
        }
        p += 4 + len;
    }
    panic!("no TokenMetadata TLV");
}

#[test]
fn series_created_with_ref_mark() {
    let mut env = setup();
    set_now(&mut env, T0);
    let expiry = T0 + DAY;
    let m = mark(&mut env, "SOL");
    let ix = create_ix(
        &env,
        env.admin,
        "SOL",
        expiry,
        KIND_DAILY,
        0,
        SALE_CUTOFF_DAILY_SECS,
    );
    send_ok(&mut env, vec![ix], "create_series");
    let key = series_pda("SOL", expiry);
    let s = load_series(&env, &key);
    assert_eq!(s.ref_price, m);
    assert!(s.ref_price > 0);
    assert_eq!(s.market, market_pda("SOL"));
    assert_eq!(
        (s.expiry_ts, s.kind, s.status),
        (expiry, KIND_DAILY, STATUS_OPEN)
    );
    assert_eq!(s.label, [7u8; 24]);
    assert_eq!(s.sale_cutoff_secs, SALE_CUTOFF_DAILY_SECS);
    assert_eq!(s.event_ts, 0);
    let mk =
        Market::try_deserialize(&mut env.ctx.account_data(&market_pda("SOL")).as_slice()).unwrap();
    assert_eq!(mk.live_series[0], key);
    assert_eq!(mk.live_series[1], Pubkey::default());

    // event kind keeps its event fields
    let ev = T0 + DAY / 2;
    let ix = create_ix(
        &env,
        env.admin,
        "SOL",
        expiry + 3600,
        KIND_EVENT,
        ev,
        SALE_CUTOFF_LONG_SECS,
    );
    send_ok(&mut env, vec![ix], "event series");
    let s2 = load_series(&env, &series_pda("SOL", expiry + 3600));
    assert_eq!(
        (s2.event_ts, s2.event_var_ppm, s2.kind),
        (ev, 123, KIND_EVENT)
    );
}

#[test]
fn only_keeper_or_admin_may_create() {
    let mut env = setup();
    set_now(&mut env, T0);
    // an unrelated signer (not config.keeper/admin)
    let other = env.ctx.add_signer("stranger", 1_000_000_000);
    let ix = create_ix(&env, other, "SOL", T0 + DAY, KIND_DAILY, 0, 600);
    let err = env
        .ctx
        .try_send_instructions_with_metadata(vec![ix], "stranger")
        .expect_err("refused");
    assert!(format!("{:?}", err.err).contains(&custom(6000 + UnwickedError::Unauthorized as u32)));
}

#[test]
fn fifth_live_series_refused() {
    let mut env = setup();
    set_now(&mut env, T0);
    for d in 1..=MAX_LIVE_SERIES as i64 {
        let ix = create_ix(&env, env.admin, "SOL", T0 + d * DAY, KIND_DAILY, 0, 600);
        send_ok(&mut env, vec![ix], "create");
    }
    let ix = create_ix(&env, env.admin, "SOL", T0 + 5 * DAY, KIND_DAILY, 0, 600);
    expect_refused(&mut env, ix, UnwickedError::SeriesNotOpen);
    // another market has its own slots
    let ix = create_ix(&env, env.admin, "BTC", T0 + DAY, KIND_DAILY, 0, 600);
    send_ok(&mut env, vec![ix], "btc series");
}

#[test]
fn expiry_bounds() {
    let mut env = setup();
    set_now(&mut env, T0);
    for bad in [T0 + 3_599, T0, T0 - DAY, T0 + 14 * DAY + 1] {
        let ix = create_ix(&env, env.admin, "SOL", bad, KIND_DAILY, 0, 600);
        expect_refused(&mut env, ix, UnwickedError::ExpiryOutOfRange);
    }
    for ok in [T0 + 3_600, T0 + 14 * DAY] {
        let ix = create_ix(&env, env.admin, "SOL", ok, KIND_DAILY, 0, 600);
        send_ok(&mut env, vec![ix], "edge expiry");
    }
}

#[test]
fn argument_bounds() {
    let mut env = setup();
    set_now(&mut env, T0);
    let e = T0 + DAY;
    let bad = [
        create_ix(&env, env.admin, "SOL", e, 3, 0, 600),
        create_ix(&env, env.admin, "SOL", e, KIND_DAILY, 0, 0),
        create_ix(&env, env.admin, "SOL", e, KIND_DAILY, 0, DAY),
        create_ix(&env, env.admin, "SOL", e, KIND_EVENT, T0, 600),
        create_ix(&env, env.admin, "SOL", e, KIND_EVENT, e + 1, 600),
    ];
    for ix in bad {
        expect_refused(&mut env, ix, UnwickedError::ParamOutOfBounds);
    }
}

#[test]
fn stale_mark_refused() {
    let mut env = setup();
    set_now(&mut env, T0);
    env.ctx.svm.warp_to_slot(200 + MARK_FRESH_SLOTS + 10);
    let ix = create_ix(&env, env.admin, "SOL", T0 + DAY, KIND_DAILY, 0, 600);
    expect_refused(&mut env, ix, UnwickedError::MarkStale);
}

#[test]
fn position_mint_metadata() {
    let mut env = setup();
    set_now(&mut env, T0);
    let expiry = 1_796_504_400; // 2026-12-05 21:00 UTC
    let ix = create_ix(&env, env.admin, "SOL", expiry, KIND_DAILY, 0, 600);
    send_ok(&mut env, vec![ix], "create_series");
    // pin the reference price to $150 (ref_price sits at data offset 89)
    let skey = series_pda("SOL", expiry);
    let mut acc = env.ctx.svm.get_account(&skey).unwrap();
    acc.data[89..105].copy_from_slice(&(150 * FP).to_le_bytes());
    env.ctx.svm.set_account(skey, acc).unwrap();

    // anyone can init; spacing is 50 bps, so idx -20 is $135.00
    let ix = mint_ix(&env, "SOL", expiry, -20, Side::Long);
    send_ok(&mut env, vec![ix], "init_position_mint");
    let mint = pos_pda(&skey, -20, Side::Long);
    let data = env.ctx.account_data(&mint);
    assert_eq!(
        env.ctx.svm.get_account(&mint).unwrap().owner.to_bytes(),
        anchor_spl::token_2022::ID.to_bytes()
    );
    assert_eq!(data[44], POSITION_DECIMALS);
    assert_eq!(&data[0..4], &[1, 0, 0, 0], "mint authority present");
    assert_eq!(&data[4..36], skey.as_ref(), "mint authority = series");
    assert_eq!(&data[46..50], &[0, 0, 0, 0], "no freeze authority");
    let (name, symbol, uri) = metadata_fields(&data, &mint);
    assert_eq!(name, "SOL ↑ floor 135.00 · 05 Dec 21:00 UTC");
    assert_eq!(symbol, "UW-SOL");
    assert_eq!(uri, format!("{METADATA_URI_BASE}{mint}"));

    // short side, ceiling at +20 -> $165.00
    let ix = mint_ix(&env, "SOL", expiry, 20, Side::Short);
    send_ok(&mut env, vec![ix], "short mint");
    let m2 = pos_pda(&skey, 20, Side::Short);
    let (name, _, _) = metadata_fields(&env.ctx.account_data(&m2), &m2);
    assert_eq!(name, "SOL ↓ ceiling 165.00 · 05 Dec 21:00 UTC");

    // same (idx, side) twice is refused (already in use); idx beyond 200 is off grid
    let again = mint_ix(&env, "SOL", expiry, -20, Side::Long);
    assert!(send(&mut env, vec![again]).is_err());
    let ix = mint_ix(&env, "SOL", expiry, 201, Side::Long);
    expect_refused(&mut env, ix, UnwickedError::StrikeOffGrid);
    // -200 at 50 bps gives factor 0 -> off grid as well
    let ix = mint_ix(&env, "SOL", expiry, -200, Side::Long);
    expect_refused(&mut env, ix, UnwickedError::StrikeOffGrid);
}
