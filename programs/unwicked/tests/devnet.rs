#![cfg(feature = "devnet")]
// LiteSVM's failed-transaction metadata is a large error type.
#![allow(clippy::result_large_err)]
//! The devnet build on LiteSVM, without any Phoenix program: marks come
//! from the MarkMirror, nothing hedges. Devnet only deploys SBPF v3, so the
//! suite runs the v3 binary and refuses any other (LiteSVM's mainnet
//! feature set executes v3):
//!
//!   anchor build -- --features devnet        (platform-tools v1.57, SBPF v3)
//!   cargo test -p unwicked --features devnet --test devnet
//!
//! then `pnpm build:program` (platform-tools v1.52, SBPF v0) for the
//! production build again; DEPLOY.md has the toolchain switch.

use anchor_lang::error::ErrorCode;
use anchor_lang::solana_program::clock::Clock;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::pubkey::Pubkey;
use anchor_lang::{
    system_program, AccountDeserialize, AnchorDeserialize, Discriminator, InstructionData, Space,
    ToAccountMetas,
};
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use litesvm::LiteSVM;
use solana_account::Account;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use unwicked::constants::*;
use unwicked::errors::UnwickedError;
use unwicked::events::{MarksPosted, NavRefreshed, Settled};
use unwicked::ix::admin::{AddMarketArgs, InitConfigParams};
use unwicked::math::bs::{Side, VolParams};
use unwicked::math::quote::strike_at;
use unwicked::phoenix::read::qlpbl_to_fp;
use unwicked::state::mirror::{MarkPost, MirrorEntry, MARKS_SEED, MARK_MIRROR_ID};
use unwicked::state::{Config, MarkMirror, Market, Series, StrikeSlot, Vault};

type Sent = Result<TransactionMetadata, FailedTransactionMetadata>;

const USDC: u64 = 1_000_000;
const UNIT: u64 = 100_000_000;
const VAULT_SEED_USDC: u64 = 100_000 * USDC;
const BUYER_USDC: u64 = 1_000 * USDC;
const QTY_PRICE_TO_USDC: u128 = 100_000_000_000_000;
const ATA_PROGRAM: Pubkey = anchor_lang::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const COMPUTE_BUDGET: Pubkey = anchor_lang::pubkey!("ComputeBudget111111111111111111111111111111");
/// Phoenix's mainnet program: only used to derive the hedger's trader
/// address the SDK passes to `refresh_nav` (not read in this build).
const PHOENIX: Pubkey = anchor_lang::pubkey!("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
const START_SLOT: u64 = 1_000;
const START_TS: i64 = 1_780_000_000;

// ---- environment --------------------------------------------------------

struct Env {
    svm: LiteSVM,
    /// Admin, keeper and risk authority.
    admin: Keypair,
    relayer: Keypair,
    /// Test USDC: classic SPL Token mint, 6 decimals.
    usdc: Pubkey,
    /// Mainnet slot of the next post (strictly increasing).
    source_slot: u64,
}

/// A Phoenix perp as the keeper reads it on mainnet.
#[derive(Clone, Copy)]
struct Asset {
    index: u32,
    symbol: &'static str,
    market: Pubkey,
    tick_size: u64,
    asset_id: u32,
    decimals: i8,
}

/// SOL: tick 100 quote lots, 0.01 SOL lots, so ticks / 100 = USD.
fn sol() -> Asset {
    Asset {
        index: 3,
        symbol: "SOL",
        market: Pubkey::new_from_array([3; 32]),
        tick_size: 100,
        asset_id: 30,
        decimals: 2,
    }
}

/// BTC: tick 1 quote lot, 1e-4 BTC lots, so ticks / 100 = USD.
fn btc() -> Asset {
    Asset {
        index: 1,
        symbol: "BTC",
        market: Pubkey::new_from_array([1; 32]),
        tick_size: 1,
        asset_id: 10,
        decimals: 4,
    }
}

fn sym(name: &str) -> [u8; 16] {
    let mut s = [0u8; 16];
    s[..name.len()].copy_from_slice(name.as_bytes());
    s
}

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &unwicked::ID).0
}

fn market_pda(a: &Asset) -> Pubkey {
    pda(&[MARKET_SEED, &sym(a.symbol)])
}

fn series_pda(a: &Asset, expiry: i64) -> Pubkey {
    pda(&[SERIES_SEED, market_pda(a).as_ref(), &expiry.to_le_bytes()])
}

fn pos_pda(series: &Pubkey, idx: i16, side: Side) -> Pubkey {
    pda(&[POS_SEED, series.as_ref(), &idx.to_le_bytes(), &[side as u8]])
}

fn ata(owner: &Pubkey, mint: &Pubkey, token_program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[owner.as_ref(), token_program.as_ref(), mint.as_ref()],
        &ATA_PROGRAM,
    )
    .0
}

fn cu_limit_ix() -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&1_400_000u32.to_le_bytes());
    Instruction {
        program_id: COMPUTE_BUDGET,
        accounts: vec![],
        data,
    }
}

/// Send `ixs` signed by `signers`, the first one paying, behind a 1.4M CU
/// limit if `cu_limit` (mark posts go without: twelve entries fill a
/// transaction).
fn send_with(env: &mut Env, ixs: &[Instruction], signers: &[&Keypair], cu_limit: bool) -> Sent {
    env.svm.expire_blockhash();
    let mut all = vec![];
    if cu_limit {
        all.push(cu_limit_ix());
    }
    all.extend_from_slice(ixs);
    let tx = Transaction::new(
        signers,
        Message::new(&all, Some(&signers[0].pubkey())),
        env.svm.latest_blockhash(),
    );
    env.svm.send_transaction(tx)
}

fn send(env: &mut Env, ixs: &[Instruction], signers: &[&Keypair]) -> Sent {
    send_with(env, ixs, signers, true)
}

/// Signed by the admin alone.
fn send_admin(env: &mut Env, ixs: &[Instruction]) -> Sent {
    let admin = env.admin.insecure_clone();
    send(env, ixs, &[&admin])
}

fn ok(r: Sent, label: &str) -> TransactionMetadata {
    r.unwrap_or_else(|e| panic!("{label} failed: {:?}\n{}", e.err, e.meta.logs.join("\n")))
}

fn expect_custom(r: Sent, code: u32) {
    let want = format!("Custom({code})");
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

fn expect_code(r: Sent, code: UnwickedError) {
    expect_custom(r, 6000 + code as u32);
}

fn expect_anchor(r: Sent, code: ErrorCode) {
    expect_custom(r, code as u32);
}

fn clock(env: &Env) -> Clock {
    env.svm.get_sysvar::<Clock>()
}

fn slot(env: &Env) -> u64 {
    clock(env).slot
}

fn now(env: &Env) -> i64 {
    clock(env).unix_timestamp
}

fn set_now(env: &mut Env, ts: i64) {
    let mut c = clock(env);
    c.unix_timestamp = ts;
    env.svm.set_sysvar(&c);
}

/// `n` devnet slots later, same unix time.
fn warp(env: &mut Env, n: u64) {
    let ts = now(env);
    let s = slot(env);
    env.svm.warp_to_slot(s + n);
    set_now(env, ts);
}

fn load<T: AccountDeserialize>(env: &Env, key: &Pubkey) -> T {
    let acc = env.svm.get_account(key).expect("account");
    T::try_deserialize(&mut acc.data.as_slice()).unwrap()
}

fn mirror(env: &Env) -> MarkMirror {
    load(env, &MARK_MIRROR_ID)
}

fn entry(env: &Env, a: &Asset) -> MirrorEntry {
    let m = mirror(env);
    *m.entries[..m.count as usize]
        .iter()
        .find(|e| e.asset_index == a.index)
        .expect("mirror entry")
}

fn token_amount(env: &Env, account: &Pubkey) -> u64 {
    let d = env.svm.get_account(account).unwrap().data;
    u64::from_le_bytes(d[64..72].try_into().unwrap())
}

/// A classic SPL token account of `owner` for `mint` holding `amount`.
fn set_token_account(env: &mut Env, address: Pubkey, mint: &Pubkey, owner: &Pubkey, amount: u64) {
    let mut data = vec![0u8; 165];
    data[..32].copy_from_slice(mint.as_ref());
    data[32..64].copy_from_slice(owner.as_ref());
    data[64..72].copy_from_slice(&amount.to_le_bytes());
    data[108] = 1; // initialized
    env.svm
        .set_account(
            address,
            Account {
                lamports: 2_039_280,
                data,
                owner: anchor_spl::token::ID,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();
}

/// Every event of type `E` the transaction emitted, in order.
fn events<E: AnchorDeserialize + Discriminator>(meta: &TransactionMetadata) -> Vec<E> {
    meta.logs
        .iter()
        .filter_map(|l| l.strip_prefix("Program data: "))
        .map(b64_decode)
        .filter(|d| d.starts_with(E::DISCRIMINATOR))
        .map(|d| E::try_from_slice(&d[E::DISCRIMINATOR.len()..]).unwrap())
        .collect()
}

fn event<E: AnchorDeserialize + Discriminator>(meta: &TransactionMetadata) -> E {
    let mut found = events::<E>(meta);
    assert_eq!(found.len(), 1, "one event expected");
    found.remove(0)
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

/// CU of our program's top-level invocation.
fn our_cu(meta: &TransactionMetadata) -> u64 {
    let prefix = format!("Program {} consumed ", unwicked::ID);
    meta.logs
        .iter()
        .filter_map(|l| l.strip_prefix(&prefix))
        .filter_map(|rest| rest.split_whitespace().next()?.parse().ok())
        .next_back()
        .unwrap()
}

/// The devnet program, test USDC, config and vault. No mirror yet.
fn base_env() -> Env {
    let so = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../target/deploy/unwicked.so"
    );
    let elf = std::fs::read(so).expect("build the devnet program first");
    // ELF e_flags carry the SBPF version
    assert_eq!(
        u32::from_le_bytes(elf[0x30..0x34].try_into().unwrap()),
        3,
        "target/deploy/unwicked.so is not the SBPF v3 devnet build: anchor build -- --features devnet"
    );
    let mut svm = LiteSVM::new();
    svm.add_program(unwicked::ID, &elf).unwrap();
    let admin = Keypair::new();
    let relayer = Keypair::new();
    svm.airdrop(&admin.pubkey(), 1_000_000_000_000).unwrap();
    svm.airdrop(&relayer.pubkey(), 10_000_000_000).unwrap();
    // `admin` is the program's upgrade authority (init_config checks it)
    let program_data = Pubkey::find_program_address(
        &[unwicked::ID.as_ref()],
        &anchor_lang::solana_program::bpf_loader_upgradeable::ID,
    )
    .0;
    let mut pd = svm.get_account(&program_data).unwrap();
    pd.data[12] = 1;
    pd.data[13..45].copy_from_slice(admin.pubkey().as_ref());
    svm.set_account(program_data, pd).unwrap();
    // test USDC: classic SPL mint, 6 decimals
    let usdc = Pubkey::new_unique();
    let mut data = vec![0u8; 82];
    data[44] = 6;
    data[45] = 1;
    svm.set_account(
        usdc,
        Account {
            lamports: 1_461_600,
            data,
            owner: anchor_spl::token::ID,
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();
    let mut env = Env {
        svm,
        admin,
        relayer,
        usdc,
        source_slot: 400_000_000,
    };
    env.svm.warp_to_slot(START_SLOT);
    set_now(&mut env, START_TS);

    let admin = env.admin.pubkey();
    let init_config = Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::InitConfig {
            admin,
            config: pda(&[CONFIG_SEED]),
            usdc_mint: usdc,
            program: unwicked::ID,
            program_data,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::InitConfig {
            params: InitConfigParams {
                risk_authority: admin,
                keeper: admin,
                mark_fresh_slots: MARK_FRESH_SLOTS,
                cache_fresh_slots: CACHE_FRESH_SLOTS,
                nav_fresh_slots: NAV_FRESH_SLOTS,
                params_stale_secs: PARAMS_STALE_SECS,
                stress_cap_bps: STRESS_CAP_BPS,
            },
        }
        .data(),
    };
    let init_vault = Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::InitVault {
            admin,
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            usdc_mint: usdc,
            vault_usdc: pda(&[VAULT_USDC_SEED]),
            share_mint: pda(&[SHARE_MINT_SEED]),
            token_program: anchor_spl::token::ID,
            token_2022_program: anchor_spl::token_2022::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::InitVault {}.data(),
    };
    ok(
        send_admin(&mut env, &[init_config, init_vault]),
        "init config + vault",
    );
    env
}

/// `base_env` plus an empty mirror whose relayer is `env.relayer`.
fn new_env() -> Env {
    let mut env = base_env();
    let (admin, relayer) = (env.admin.pubkey(), env.relayer.pubkey());
    let ix = init_mark_mirror_ix(&admin, &relayer);
    let r = send_admin(&mut env, &[ix]);
    if let Err(e) = &r {
        let fallback = format!("Custom({})", ErrorCode::InstructionFallbackNotFound as u32);
        assert!(
            !format!("{:?}", e.err).contains(&fallback),
            "target/deploy/unwicked.so is not the devnet build: \
             anchor build -- --features devnet"
        );
    }
    ok(r, "init_mark_mirror");
    env
}

// ---- instructions -------------------------------------------------------

fn init_mark_mirror_ix(admin: &Pubkey, relayer: &Pubkey) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::InitMarkMirror {
            admin: *admin,
            config: pda(&[CONFIG_SEED]),
            mark_mirror: pda(&[MARKS_SEED]),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::InitMarkMirror { relayer: *relayer }.data(),
    }
}

fn set_mark_relayer_ix(admin: &Pubkey, relayer: &Pubkey) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::SetMarkRelayer {
            admin: *admin,
            config: pda(&[CONFIG_SEED]),
            mark_mirror: MARK_MIRROR_ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::SetMarkRelayer { relayer: *relayer }.data(),
    }
}

fn post_marks_ix(relayer: &Pubkey, entries: Vec<MarkPost>) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::PostMarks {
            relayer: *relayer,
            mark_mirror: MARK_MIRROR_ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::PostMarks { entries }.data(),
    }
}

/// A post of `a` at `ticks` (ticks / 100 = USD for both test assets), with
/// the next mainnet slot.
fn mark(env: &mut Env, a: &Asset, ticks: u64) -> MarkPost {
    env.source_slot += 1;
    MarkPost {
        asset_index: a.index,
        symbol: sym(a.symbol),
        market_account: a.market,
        tick_size: a.tick_size,
        asset_id: a.asset_id,
        base_lot_decimals: a.decimals,
        mark_ticks: ticks,
        source_slot: env.source_slot,
    }
}

/// `post_marks` signed by `signer`.
fn post_as(env: &mut Env, signer: &Keypair, entries: Vec<MarkPost>) -> Sent {
    let ix = post_marks_ix(&signer.pubkey(), entries);
    send_with(env, &[ix], &[signer], false)
}

fn post(env: &mut Env, entries: Vec<MarkPost>) -> Sent {
    let relayer = env.relayer.insecure_clone();
    post_as(env, &relayer, entries)
}

/// One fresh SOL mark at `ticks`, one devnet slot after the last.
fn post_sol(env: &mut Env, ticks: u64) -> TransactionMetadata {
    warp(env, 1);
    let p = mark(env, &sol(), ticks);
    ok(post(env, vec![p]), "post SOL")
}

/// `add_market` built from the asset's mirror entry.
fn add_market_ix(env: &Env, a: &Asset) -> Instruction {
    let e = entry(env, a);
    let args = AddMarketArgs {
        symbol: sym(a.symbol),
        phoenix_market: e.market_account,
        asset_index: e.asset_index,
        tick_size: e.tick_size,
        base_lots_decimals: e.base_lot_decimals as u8,
        isolated_sub: 0,
        hedge_band_usdc: 1_000_000_000,
        max_hedge_step_lots: 1_000,
        slippage_bps: DEFAULT_SLIPPAGE_BPS,
        max_lev: 20,
        spacing_bps: 50,
        gap_bps: 1_500,
        max_open_notional_usdc: 50_000 * USDC,
        vol: VolParams {
            sigma_atm_ppm: 600_000,
            skew_put_ppm: 100_000,
            skew_call_ppm: 50_000,
        },
        sigma_min_ppm: 100_000,
        sigma_max_ppm: 3_000_000,
        spread_bps: DEFAULT_SPREAD_BPS,
        min_fee_bps: MIN_FEE_BPS,
        funding_ppm_per_hour: 100,
    };
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::AddMarket {
            admin: env.admin.pubkey(),
            config: pda(&[CONFIG_SEED]),
            market: market_pda(a),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::AddMarket { args }.data(),
    }
}

fn create_series_ix(env: &Env, a: &Asset, expiry: i64) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::CreateSeries {
            signer: env.admin.pubkey(),
            config: pda(&[CONFIG_SEED]),
            market: market_pda(a),
            series: series_pda(a, expiry),
            perp_asset_map: MARK_MIRROR_ID,
            global_config: MARK_MIRROR_ID,
            system_program: system_program::ID,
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

fn init_mint_ix(env: &Env, expiry: i64, idx: i16, side: Side) -> Instruction {
    let series = series_pda(&sol(), expiry);
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::InitPositionMint {
            payer: env.admin.pubkey(),
            series,
            market: market_pda(&sol()),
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

fn update_series_ix(expiry: i64) -> Instruction {
    update_series_of_ix(&sol(), expiry)
}

fn update_series_of_ix(a: &Asset, expiry: i64) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::UpdateSeries {
            config: pda(&[CONFIG_SEED]),
            market: market_pda(a),
            series: series_pda(a, expiry),
            perp_asset_map: MARK_MIRROR_ID,
            global_config: MARK_MIRROR_ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::UpdateSeries {}.data(),
    }
}

fn hedger() -> Pubkey {
    pda(&[HEDGER_SEED])
}

/// `refresh_nav` with the named accounts the SDK derives and the given
/// remaining accounts.
fn refresh_nav_ix_with(env: &Env, remaining: &[Pubkey]) -> Instruction {
    let h = hedger();
    let mut accounts = unwicked::accounts::RefreshNav {
        config: pda(&[CONFIG_SEED]),
        vault: pda(&[VAULT_SEED]),
        vault_usdc: pda(&[VAULT_USDC_SEED]),
        trader_account: Pubkey::find_program_address(&[b"trader", h.as_ref(), &[0, 0]], &PHOENIX).0,
        hedger_usdc: ata(&h, &env.usdc, &anchor_spl::token::ID),
        hedger_collateral: Pubkey::new_from_array([9; 32]),
        collateral_mint: Pubkey::new_from_array([8; 32]),
        perp_asset_map: MARK_MIRROR_ID,
        global_config: MARK_MIRROR_ID,
        phoenix_program: PHOENIX,
        hawkeye_program: Pubkey::new_from_array([7; 32]),
    }
    .to_account_metas(None);
    accounts.extend(
        remaining
            .iter()
            .map(|k| AccountMeta::new_readonly(*k, false)),
    );
    Instruction {
        program_id: unwicked::ID,
        accounts,
        data: unwicked::instruction::RefreshNav {}.data(),
    }
}

/// Registered markets in Config order, then their live series.
fn nav_remaining(env: &Env) -> Vec<Pubkey> {
    let cfg: Config = load(env, &pda(&[CONFIG_SEED]));
    let markets = cfg.markets[..cfg.market_count as usize].to_vec();
    let mut keys = markets.clone();
    for m in &markets {
        let mk: Market = load(env, m);
        keys.extend(
            mk.live_series
                .iter()
                .filter(|k| **k != Pubkey::default())
                .copied(),
        );
    }
    keys
}

fn refresh_nav_ix(env: &Env) -> Instruction {
    refresh_nav_ix_with(env, &nav_remaining(env))
}

/// An underwriter or buyer: test USDC account and share account.
struct User {
    key: Keypair,
    usdc: Pubkey,
    shares: Pubkey,
}

fn new_user(env: &mut Env, usdc: u64) -> User {
    let key = Keypair::new();
    env.svm.airdrop(&key.pubkey(), 10_000_000_000).unwrap();
    let usdc_account = ata(&key.pubkey(), &env.usdc, &anchor_spl::token::ID);
    let mint = env.usdc;
    set_token_account(env, usdc_account, &mint, &key.pubkey(), usdc);
    let share_mint = pda(&[SHARE_MINT_SEED]);
    let create = Instruction {
        program_id: ATA_PROGRAM,
        accounts: vec![
            AccountMeta::new(env.admin.pubkey(), true),
            AccountMeta::new(
                ata(&key.pubkey(), &share_mint, &anchor_spl::token_2022::ID),
                false,
            ),
            AccountMeta::new_readonly(key.pubkey(), false),
            AccountMeta::new_readonly(share_mint, false),
            AccountMeta::new_readonly(system_program::ID, false),
            AccountMeta::new_readonly(anchor_spl::token_2022::ID, false),
        ],
        data: vec![1],
    };
    ok(send_admin(env, &[create]), "share account");
    User {
        shares: ata(&key.pubkey(), &share_mint, &anchor_spl::token_2022::ID),
        usdc: usdc_account,
        key,
    }
}

fn deposit_ix(u: &User, usdc_amount: u64) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::Deposit {
            user: u.key.pubkey(),
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            vault_usdc: pda(&[VAULT_USDC_SEED]),
            share_mint: pda(&[SHARE_MINT_SEED]),
            user_usdc: u.usdc,
            user_shares: u.shares,
            token_program: anchor_spl::token::ID,
            token_2022_program: anchor_spl::token_2022::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::Deposit {
            usdc_amount,
            min_shares: 0,
        }
        .data(),
    }
}

fn withdraw_ix(u: &User, shares: u64) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::Withdraw {
            user: u.key.pubkey(),
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            vault_usdc: pda(&[VAULT_USDC_SEED]),
            share_mint: pda(&[SHARE_MINT_SEED]),
            user_usdc: u.usdc,
            user_shares: u.shares,
            token_program: anchor_spl::token::ID,
            token_2022_program: anchor_spl::token_2022::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::Withdraw {
            shares,
            min_usdc: 0,
        }
        .data(),
    }
}

/// `refresh_nav` then `deposit` / `withdraw` in one transaction (deposits
/// need a NAV from the last two slots).
fn deposit(env: &mut Env, u: &User, amount: u64) -> Sent {
    let ixs = [refresh_nav_ix(env), deposit_ix(u, amount)];
    let k = u.key.insecure_clone();
    send(env, &ixs, &[&k])
}

fn withdraw(env: &mut Env, u: &User, shares: u64) -> Sent {
    let ixs = [refresh_nav_ix(env), withdraw_ix(u, shares)];
    let k = u.key.insecure_clone();
    send(env, &ixs, &[&k])
}

fn buy_ix(u: &User, expiry: i64, idx: i16, side: Side, qty: u64) -> Instruction {
    let series = series_pda(&sol(), expiry);
    let mint = pos_pda(&series, idx, side);
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::Buy {
            buyer: u.key.pubkey(),
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            vault_usdc: pda(&[VAULT_USDC_SEED]),
            market: market_pda(&sol()),
            series,
            position_mint: mint,
            buyer_position: ata(&u.key.pubkey(), &mint, &anchor_spl::token_2022::ID),
            buyer_usdc: u.usdc,
            perp_asset_map: MARK_MIRROR_ID,
            global_config: MARK_MIRROR_ID,
            token_program: anchor_spl::token::ID,
            token_2022_program: anchor_spl::token_2022::ID,
            associated_token_program: ATA_PROGRAM,
            system_program: system_program::ID,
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

fn close_ix(u: &User, expiry: i64, idx: i16, side: Side, qty: u64) -> Instruction {
    let series = series_pda(&sol(), expiry);
    let mint = pos_pda(&series, idx, side);
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::Close {
            holder: u.key.pubkey(),
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            vault_usdc: pda(&[VAULT_USDC_SEED]),
            market: market_pda(&sol()),
            series,
            position_mint: mint,
            holder_position: ata(&u.key.pubkey(), &mint, &anchor_spl::token_2022::ID),
            holder_usdc: u.usdc,
            perp_asset_map: MARK_MIRROR_ID,
            global_config: MARK_MIRROR_ID,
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

fn record_sample_ix(env: &Env, expiry: i64) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::RecordSample {
            sampler: env.admin.pubkey(),
            config: pda(&[CONFIG_SEED]),
            market: market_pda(&sol()),
            series: series_pda(&sol(), expiry),
            perp_asset_map: MARK_MIRROR_ID,
            global_config: MARK_MIRROR_ID,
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
            market: market_pda(&sol()),
            series: series_pda(&sol(), expiry),
        }
        .to_account_metas(None),
        data: unwicked::instruction::FinalizeSettlement {}.data(),
    }
}

fn redeem_ix(u: &User, expiry: i64, idx: i16, side: Side, qty: u64) -> Instruction {
    let series = series_pda(&sol(), expiry);
    let mint = pos_pda(&series, idx, side);
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::Redeem {
            holder: u.key.pubkey(),
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            vault_usdc: pda(&[VAULT_USDC_SEED]),
            series,
            position_mint: mint,
            holder_position: ata(&u.key.pubkey(), &mint, &anchor_spl::token_2022::ID),
            holder_usdc: u.usdc,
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

fn set_paused_ix(env: &Env, paused: bool) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::SetPaused {
            admin: env.admin.pubkey(),
            config: pda(&[CONFIG_SEED]),
        }
        .to_account_metas(None),
        data: unwicked::instruction::SetPaused { paused }.data(),
    }
}

fn user_send(env: &mut Env, u: &User, ixs: &[Instruction]) -> Sent {
    let k = u.key.insecure_clone();
    send(env, ixs, &[&k])
}

// ---- a running market ---------------------------------------------------

struct World {
    env: Env,
    /// Daily SOL series expiry (one hour out).
    e: i64,
    lp: User,
    buyer: User,
}

/// Marks for SOL ($150) and BTC ($90,000), both markets added from their
/// mirror entries, a daily SOL series, the vault seeded with 100,000 test
/// USDC and a buyer holding 1,000.
fn world() -> World {
    let mut env = new_env();
    let (s, b) = (
        mark(&mut env, &sol(), 15_000),
        mark(&mut env, &btc(), 9_000_000),
    );
    ok(post(&mut env, vec![s, b]), "first marks");
    let ixs = [add_market_ix(&env, &sol()), add_market_ix(&env, &btc())];
    ok(send_admin(&mut env, &ixs), "add markets from the mirror");
    let e = now(&env) + MIN_EXPIRY_SECS;
    let ix = create_series_ix(&env, &sol(), e);
    ok(send_admin(&mut env, &[ix]), "create_series");
    let lp = new_user(&mut env, VAULT_SEED_USDC);
    ok(deposit(&mut env, &lp, VAULT_SEED_USDC), "seed the vault");
    let buyer = new_user(&mut env, BUYER_USDC);
    World { env, e, lp, buyer }
}

fn buy(w: &mut World, idx: i16, side: Side, qty: u64) -> Sent {
    let ixs = [buy_ix(&w.buyer, w.e, idx, side, qty)];
    user_send(&mut w.env, &w.buyer, &ixs)
}

fn close(w: &mut World, idx: i16, side: Side, qty: u64) -> Sent {
    let ixs = [close_ix(&w.buyer, w.e, idx, side, qty)];
    user_send(&mut w.env, &w.buyer, &ixs)
}

fn redeem(w: &mut World, idx: i16, side: Side, qty: u64) -> Sent {
    let ixs = [redeem_ix(&w.buyer, w.e, idx, side, qty)];
    user_send(&mut w.env, &w.buyer, &ixs)
}

fn sample(w: &mut World) -> Sent {
    let ix = record_sample_ix(&w.env, w.e);
    send_admin(&mut w.env, &[ix])
}

/// Three samples from fresh posts at 20 s gaps from the expiry, then
/// finalize when the window closes. Returns the marks sampled (FP).
fn settle(w: &mut World, ticks: [u64; 3]) -> [u128; 3] {
    let marks = sample_three(w, ticks);
    finalize(w, marks);
    marks
}

/// Three samples from fresh posts at 20 s gaps from the expiry. Returns the
/// marks sampled (FP).
fn sample_three(w: &mut World, ticks: [u64; 3]) -> [u128; 3] {
    let mut marks = [0u128; 3];
    for (i, t) in ticks.into_iter().enumerate() {
        set_now(&mut w.env, w.e + i as i64 * SETTLE_MIN_SAMPLE_GAP_SECS);
        post_sol(&mut w.env, t);
        ok(sample(w), "record_sample");
        marks[i] = sol_fp(t);
    }
    marks
}

/// `finalize_settlement` once the window has closed; it must settle on the
/// mean of `marks`.
fn finalize(w: &mut World, marks: [u128; 3]) -> TransactionMetadata {
    set_now(&mut w.env, w.e + SETTLE_WINDOW_SECS);
    let ix = finalize_ix(w.e);
    let meta = ok(send_admin(&mut w.env, &[ix]), "finalize_settlement");
    let ev: Settled = event(&meta);
    assert_eq!(ev.settle_price, marks.iter().sum::<u128>() / 3);
    meta
}

/// The SOL price of `ticks` (FP), as the program converts it.
fn sol_fp(ticks: u64) -> u128 {
    let a = sol();
    qlpbl_to_fp(ticks as u128 * a.tick_size as u128, a.decimals).unwrap()
}

fn vault(env: &Env) -> Vault {
    load(env, &pda(&[VAULT_SEED]))
}

fn series(w: &World) -> Series {
    load(&w.env, &series_pda(&sol(), w.e))
}

// ---- the mirror ---------------------------------------------------------

#[test]
fn mirror_init_and_relayer_are_admin_only() {
    let mut env = new_env();
    let m = mirror(&env);
    assert_eq!((m.relayer, m.count, m.bump), (env.relayer.pubkey(), 0, 255));
    assert_eq!(pda(&[MARKS_SEED]), MARK_MIRROR_ID);
    let acc = env.svm.get_account(&MARK_MIRROR_ID).unwrap();
    assert_eq!(acc.owner, unwicked::ID);
    assert_eq!(acc.data.len(), 8 + MarkMirror::INIT_SPACE);

    // only once
    let (admin, relayer) = (env.admin.pubkey(), env.relayer.pubkey());
    let ix = init_mark_mirror_ix(&admin, &relayer);
    assert!(send_admin(&mut env, &[ix]).is_err());

    // set_mark_relayer: the admin only, not the relayer, not anyone
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    let r2 = Keypair::new();
    let relayer_kp = env.relayer.insecure_clone();
    for signer in [&relayer_kp, &stranger] {
        let ix = set_mark_relayer_ix(&signer.pubkey(), &r2.pubkey());
        expect_code(
            send(&mut env, &[ix], &[signer]),
            UnwickedError::Unauthorized,
        );
    }
    let ix = set_mark_relayer_ix(&admin, &r2.pubkey());
    ok(send_admin(&mut env, &[ix]), "set_mark_relayer");
    assert_eq!(mirror(&env).relayer, r2.pubkey());
}

#[test]
fn init_mark_mirror_refuses_a_non_admin() {
    let mut env = base_env();
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    let ix = init_mark_mirror_ix(&stranger.pubkey(), &stranger.pubkey());
    expect_code(
        send(&mut env, &[ix], &[&stranger]),
        UnwickedError::Unauthorized,
    );
    assert!(env
        .svm
        .get_account(&MARK_MIRROR_ID)
        .is_none_or(|a| a.data.is_empty()));
}

#[test]
fn post_marks_only_by_the_relayer() {
    let mut env = new_env();
    let admin = env.admin.insecure_clone();
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    for signer in [&admin, &stranger] {
        let p = mark(&mut env, &sol(), 15_000);
        expect_code(
            post_as(&mut env, signer, vec![p]),
            UnwickedError::Unauthorized,
        );
    }
    assert_eq!(mirror(&env).count, 0);
    let p = mark(&mut env, &sol(), 15_000);
    let meta = ok(post(&mut env, vec![p]), "relayer posts");
    let ev: MarksPosted = event(&meta);
    assert_eq!(ev.slot, slot(&env));
    assert_eq!(
        (
            ev.marks.len(),
            ev.marks[0].mark_ticks,
            ev.marks[0].source_slot
        ),
        (1, 15_000, p.source_slot)
    );
    let e = entry(&env, &sol());
    assert_eq!(
        (e.mark_ticks, e.source_slot, e.posted_slot),
        (15_000, p.source_slot, slot(&env))
    );
    assert_eq!(
        (
            e.symbol,
            e.market_account,
            e.tick_size,
            e.asset_id,
            e.base_lot_decimals
        ),
        (sym("SOL"), sol().market, 100, 30, 2)
    );

    // a new relayer takes over, the old one is out
    let r2 = Keypair::new();
    env.svm.airdrop(&r2.pubkey(), 1_000_000_000).unwrap();
    let ix = set_mark_relayer_ix(&admin.pubkey(), &r2.pubkey());
    ok(send_admin(&mut env, &[ix]), "set_mark_relayer");
    warp(&mut env, 1);
    let old = env.relayer.insecure_clone();
    let p = mark(&mut env, &sol(), 15_010);
    expect_code(
        post_as(&mut env, &old, vec![p]),
        UnwickedError::Unauthorized,
    );
    let p = mark(&mut env, &sol(), 15_010);
    ok(post_as(&mut env, &r2, vec![p]), "new relayer posts");
    assert_eq!(entry(&env, &sol()).mark_ticks, 15_010);
}

#[test]
fn post_marks_source_slot_moves_forward() {
    let mut env = new_env();
    let first = mark(&mut env, &sol(), 15_000);
    ok(post(&mut env, vec![first]), "first");
    warp(&mut env, 1);
    // the same print again, or an older one
    for source_slot in [first.source_slot, first.source_slot - 1] {
        let p = MarkPost {
            source_slot,
            mark_ticks: 15_005,
            ..first
        };
        expect_code(post(&mut env, vec![p]), UnwickedError::MarkStale);
    }
    // in one call: a later print of the same asset, then an older one
    let a = mark(&mut env, &sol(), 15_010);
    let older = MarkPost {
        source_slot: a.source_slot - 1,
        ..a
    };
    expect_code(post(&mut env, vec![a, older]), UnwickedError::MarkStale);
    assert_eq!(
        entry(&env, &sol()).mark_ticks,
        15_000,
        "whole call reverted"
    );
    ok(post(&mut env, vec![a]), "later print");
    assert_eq!(entry(&env, &sol()).source_slot, a.source_slot);
    // zero ticks are no mark
    let z = mark(&mut env, &sol(), 0);
    expect_code(post(&mut env, vec![z]), UnwickedError::ParamOutOfBounds);
}

#[test]
fn post_marks_step_bound_fresh_then_free() {
    let mut env = new_env();
    let p = mark(&mut env, &sol(), 10_000);
    ok(post(&mut env, vec![p]), "anchor at $100");
    // within CACHE_FRESH_SLOTS of the last post: at most 10% per post
    warp(&mut env, CACHE_FRESH_SLOTS);
    let p = mark(&mut env, &sol(), 11_001);
    expect_code(post(&mut env, vec![p]), UnwickedError::ParamStepTooLarge);
    let p = mark(&mut env, &sol(), 8_999);
    expect_code(post(&mut env, vec![p]), UnwickedError::ParamStepTooLarge);
    let p = mark(&mut env, &sol(), 11_000);
    ok(post(&mut env, vec![p]), "+10%");
    warp(&mut env, 1);
    let p = mark(&mut env, &sol(), 9_900);
    ok(post(&mut env, vec![p]), "-10%");
    // a gap longer than CACHE_FRESH_SLOTS: the next post re-anchors
    warp(&mut env, CACHE_FRESH_SLOTS + 1);
    let p = mark(&mut env, &sol(), 20_000);
    ok(post(&mut env, vec![p]), "re-anchor after a gap");
    assert_eq!(entry(&env, &sol()).mark_ticks, 20_000);
    // and the bound is back right after
    warp(&mut env, 1);
    let p = mark(&mut env, &sol(), 22_001);
    expect_code(post(&mut env, vec![p]), UnwickedError::ParamStepTooLarge);
}

#[test]
fn post_marks_one_per_entry_per_slot() {
    let mut env = new_env();
    let p = mark(&mut env, &sol(), 10_000);
    ok(post(&mut env, vec![p]), "anchor at $100");
    warp(&mut env, 1);
    // the same asset twice in one call: the second would stack a step
    let (a, b) = (
        mark(&mut env, &sol(), 11_000),
        mark(&mut env, &sol(), 12_100),
    );
    expect_code(post(&mut env, vec![a, b]), UnwickedError::ParamStepTooLarge);
    assert_eq!(
        entry(&env, &sol()).mark_ticks,
        10_000,
        "whole call reverted"
    );
    // a second call in the same slot, even a small move
    ok(post(&mut env, vec![a]), "+10%");
    let c = mark(&mut env, &sol(), 11_001);
    expect_code(post(&mut env, vec![c]), UnwickedError::ParamStepTooLarge);
    // another asset in the same slot is fine
    let d = mark(&mut env, &btc(), 9_000_000);
    ok(post(&mut env, vec![d]), "BTC, same slot");
    // the next slot takes the next step
    warp(&mut env, 1);
    ok(post(&mut env, vec![b]), "+10% one slot later");
    let e = entry(&env, &sol());
    assert_eq!((e.mark_ticks, e.posted_slot), (12_100, slot(&env)));
}

#[test]
fn mark_window_within_the_step_window() {
    // a mark too old to bound the next post must already be too old to
    // price a sale
    let mut w = world();
    let cfg: Config = load(&w.env, &pda(&[CONFIG_SEED]));
    assert!(cfg.mark_fresh_slots <= CACHE_FRESH_SLOTS);
    let ix = init_mint_ix(&w.env, w.e, -20, Side::Long);
    ok(send_admin(&mut w.env, &[ix]), "init_position_mint");
    warp(&mut w.env, CACHE_FRESH_SLOTS + 1);
    expect_code(buy(&mut w, -20, Side::Long, UNIT), UnwickedError::MarkStale);
}

fn asset(i: u32) -> Asset {
    Asset {
        index: 100 + i,
        symbol: "X",
        market: Pubkey::new_from_array([100 + i as u8; 32]),
        tick_size: 100,
        asset_id: 1_000 + i,
        decimals: 2,
    }
}

#[test]
fn post_marks_caps_at_twelve_assets() {
    let mut env = new_env();
    for chunk in [0..6u32, 6..12] {
        let ps: Vec<MarkPost> = chunk.map(|i| mark(&mut env, &asset(i), 5_000)).collect();
        ok(post(&mut env, ps), "six assets");
    }
    assert_eq!(mirror(&env).count, MAX_MARKETS as u8);
    let p = mark(&mut env, &asset(12), 5_000);
    expect_code(post(&mut env, vec![p]), UnwickedError::ParamOutOfBounds);
    // the twelve keep taking marks
    warp(&mut env, 1);
    let ps: Vec<MarkPost> = (0..12u32)
        .map(|i| mark(&mut env, &asset(i), 5_100))
        .collect();
    ok(post(&mut env, ps), "update all twelve");
    let m = mirror(&env);
    assert_eq!(m.count, 12);
    assert!(m.entries.iter().all(|e| e.mark_ticks == 5_100));
    // an empty call is refused
    expect_code(post(&mut env, vec![]), UnwickedError::ParamOutOfBounds);
}

#[test]
fn post_marks_static_fields_are_fixed() {
    let mut env = new_env();
    let p = mark(&mut env, &sol(), 15_000);
    ok(post(&mut env, vec![p]), "create SOL");
    let before = entry(&env, &sol());
    let edits: [fn(&mut MarkPost); 5] = [
        |p| p.symbol = sym("SOL2"),
        |p| p.market_account = Pubkey::new_unique(),
        |p| p.tick_size = 10,
        |p| p.asset_id += 1,
        |p| p.base_lot_decimals = 3,
    ];
    for edit in edits {
        warp(&mut env, 1);
        let mut p = mark(&mut env, &sol(), 15_001);
        edit(&mut p);
        expect_code(post(&mut env, vec![p]), UnwickedError::ParamOutOfBounds);
        assert_eq!(entry(&env, &sol()), before);
    }
    // a new entry needs a tick size and a market account
    let mut p = mark(&mut env, &btc(), 9_000_000);
    p.tick_size = 0;
    expect_code(post(&mut env, vec![p]), UnwickedError::ParamOutOfBounds);
    let mut p = mark(&mut env, &btc(), 9_000_000);
    p.market_account = Pubkey::default();
    expect_code(post(&mut env, vec![p]), UnwickedError::ParamOutOfBounds);
    assert_eq!(mirror(&env).count, 1);
}

#[test]
fn post_marks_allowed_while_paused() {
    let mut w = world();
    let ix = init_mint_ix(&w.env, w.e, -20, Side::Long);
    ok(send_admin(&mut w.env, &[ix]), "init_position_mint");
    ok(buy(&mut w, -20, Side::Long, UNIT), "buy");
    let ix = set_paused_ix(&w.env, true);
    ok(send_admin(&mut w.env, &[ix]), "pause");
    // the mark goes stale while paused, then the relayer refreshes it and
    // the holder can still get out
    warp(&mut w.env, MARK_FRESH_SLOTS + 1);
    expect_code(
        close(&mut w, -20, Side::Long, UNIT),
        UnwickedError::MarkStale,
    );
    post_sol(&mut w.env, 15_050);
    let usdc0 = token_amount(&w.env, &w.buyer.usdc);
    ok(close(&mut w, -20, Side::Long, UNIT), "close while paused");
    assert!(token_amount(&w.env, &w.buyer.usdc) > usdc0);
    // buys stay shut
    expect_code(buy(&mut w, -20, Side::Long, UNIT), UnwickedError::Paused);
}

#[test]
fn mark_reads_pin_the_mirror() {
    let mut w = world();
    let e2 = w.e + 3_600;
    // another account of ours in either slot
    for (map, gc) in [
        (pda(&[CONFIG_SEED]), MARK_MIRROR_ID),
        (MARK_MIRROR_ID, pda(&[CONFIG_SEED])),
    ] {
        let mut ix = create_series_ix(&w.env, &sol(), e2);
        ix.accounts[4].pubkey = map;
        ix.accounts[5].pubkey = gc;
        expect_anchor(send_admin(&mut w.env, &[ix]), ErrorCode::ConstraintAddress);
    }
    // a copy of the mirror elsewhere, even owned by us, is not the mirror
    let fake = Pubkey::new_unique();
    let acc = w.env.svm.get_account(&MARK_MIRROR_ID).unwrap();
    w.env.svm.set_account(fake, acc).unwrap();
    let mut ix = create_series_ix(&w.env, &sol(), e2);
    ix.accounts[4].pubkey = fake;
    expect_anchor(send_admin(&mut w.env, &[ix]), ErrorCode::ConstraintAddress);

    // a market whose Phoenix market is not the entry's
    let mut m: Market = load(&w.env, &market_pda(&sol()));
    let real = m.phoenix_market;
    m.phoenix_market = Pubkey::new_unique();
    store(&mut w.env, &market_pda(&sol()), &m);
    let ix = create_series_ix(&w.env, &sol(), e2);
    expect_anchor(send_admin(&mut w.env, &[ix]), ErrorCode::ConstraintAddress);
    // an asset the mirror doesn't hold has no mark
    m.phoenix_market = real;
    m.asset_index = 77;
    store(&mut w.env, &market_pda(&sol()), &m);
    let ix = create_series_ix(&w.env, &sol(), e2);
    expect_code(send_admin(&mut w.env, &[ix]), UnwickedError::MarkStale);
    m.asset_index = sol().index;
    store(&mut w.env, &market_pda(&sol()), &m);
    let ix = create_series_ix(&w.env, &sol(), e2);
    ok(send_admin(&mut w.env, &[ix]), "create_series");
}

fn store<T: anchor_lang::AccountSerialize>(env: &mut Env, key: &Pubkey, value: &T) {
    let mut acc = env.svm.get_account(key).unwrap();
    let mut buf = Vec::new();
    value.try_serialize(&mut buf).unwrap();
    acc.data[..buf.len()].copy_from_slice(&buf);
    env.svm.set_account(*key, acc).unwrap();
}

// ---- trading on mirrored marks ------------------------------------------

#[test]
fn full_lifecycle_on_mirror_marks() {
    let mut w = world();
    // the market came from the mirror entry
    let m: Market = load(&w.env, &market_pda(&sol()));
    let e = entry(&w.env, &sol());
    assert_eq!(
        (m.phoenix_market, m.asset_index, m.tick_size),
        (e.market_account, e.asset_index, e.tick_size)
    );
    // the series priced off the mirrored $150
    let s0 = series(&w);
    assert_eq!(s0.ref_price, sol_fp(15_000));
    assert_eq!(s0.ref_price, 150 * unwicked::math::fixed::FP);

    let (idx, qty) = (-20i16, 2 * UNIT);
    let ix = init_mint_ix(&w.env, w.e, idx, Side::Long);
    ok(send_admin(&mut w.env, &[ix]), "init_position_mint");
    let usdc0 = token_amount(&w.env, &w.buyer.usdc);
    ok(buy(&mut w, idx, Side::Long, qty), "buy");
    let cost = usdc0 - token_amount(&w.env, &w.buyer.usdc);
    assert!(cost > 0);

    // SOL +1%, the cache follows the mirror
    post_sol(&mut w.env, 15_150);
    ok(
        send_admin(&mut w.env, &[update_series_ix(w.e)]),
        "update_series",
    );
    let s1 = series(&w);
    assert_eq!(s1.cache_slot, slot(&w.env));
    assert!(s1.liability_usdc > 0 && s1.net_delta_fp > 0);

    // NAV = idle - liability - pending: no Phoenix equity
    let ix = refresh_nav_ix(&w.env);
    let meta = ok(send_admin(&mut w.env, &[ix]), "refresh_nav");
    let nav: NavRefreshed = event(&meta);
    let idle = token_amount(&w.env, &pda(&[VAULT_USDC_SEED]));
    assert_eq!(idle, VAULT_SEED_USDC + cost);
    assert_eq!(nav.phoenix_equity_usdc, 0);
    assert_eq!(nav.idle_usdc, idle);
    assert_eq!(nav.liability_usdc, s1.liability_usdc);
    assert_eq!(nav.nav_usdc, idle - s1.liability_usdc);
    assert!(nav.stress_loss_usdc > 0);
    assert_eq!(vault(&w.env).nav_usdc, nav.nav_usdc);

    // underwriters move in and out at that NAV
    let lp2 = new_user(&mut w.env, 1_000 * USDC);
    ok(deposit(&mut w.env, &lp2, 1_000 * USDC), "deposit");
    let shares = token_amount(&w.env, &lp2.shares);
    assert!(shares > 0);
    ok(withdraw(&mut w.env, &lp2, shares / 2), "withdraw");
    assert!(token_amount(&w.env, &lp2.usdc) > 0);

    // half back to the vault at the bid
    let before = token_amount(&w.env, &w.buyer.usdc);
    ok(close(&mut w, idx, Side::Long, qty / 2), "close");
    assert!(token_amount(&w.env, &w.buyer.usdc) > before);

    // expiry: three samples on three fresh posts, settle on their mean
    let marks = settle(&mut w, [15_200, 15_250, 15_300]);
    let s = series(&w);
    assert_eq!(s.status, STATUS_SETTLED);
    assert_eq!(s.sample_count, 3);
    let settle_price = marks.iter().sum::<u128>() / 3;
    assert_eq!(s.settle_price, settle_price);
    let k = strike_at(s.ref_price, idx, s.spacing_bps).unwrap();
    let left = qty - qty / 2;
    let payout = (left as u128 * (settle_price - k) / QTY_PRICE_TO_USDC) as u64;
    assert_eq!(vault(&w.env).pending_payouts, payout);

    let before = token_amount(&w.env, &w.buyer.usdc);
    ok(redeem(&mut w, idx, Side::Long, left), "redeem");
    assert_eq!(token_amount(&w.env, &w.buyer.usdc), before + payout);
    assert_eq!(vault(&w.env).pending_payouts, 0);
    // the underwriter can leave too
    let lp_shares = token_amount(&w.env, &w.lp.shares);
    let lp = User {
        key: w.lp.key.insecure_clone(),
        usdc: w.lp.usdc,
        shares: w.lp.shares,
    };
    ok(withdraw(&mut w.env, &lp, lp_shares / 2), "lp withdraws");
}

#[test]
fn stale_mirror_blocks_buys_not_exits() {
    let mut w = world();
    let idx = -20i16;
    let ix = init_mint_ix(&w.env, w.e, idx, Side::Long);
    ok(send_admin(&mut w.env, &[ix]), "init_position_mint");
    ok(buy(&mut w, idx, Side::Long, 2 * UNIT), "buy");

    // no post for longer than the mark window
    warp(&mut w.env, MARK_FRESH_SLOTS + 1);
    expect_code(buy(&mut w, idx, Side::Long, UNIT), UnwickedError::MarkStale);
    // as on mainnet, a close needs a fresh mark too
    expect_code(
        close(&mut w, idx, Side::Long, UNIT),
        UnwickedError::MarkStale,
    );
    let ix = refresh_nav_ix(&w.env);
    expect_code(send_admin(&mut w.env, &[ix]), UnwickedError::MarkStale);
    // a fresh post opens both again
    post_sol(&mut w.env, 15_000);
    ok(
        close(&mut w, idx, Side::Long, UNIT),
        "close on a fresh mark",
    );

    // sample, then let the mirror go stale for good: finalize and redeem
    // need no mark
    let marks = sample_three(&mut w, [15_000, 15_100, 15_200]);
    warp(&mut w.env, 10 * CACHE_FRESH_SLOTS);
    finalize(&mut w, marks);
    assert_eq!(series(&w).status, STATUS_SETTLED);
    let s = series(&w);
    let k = strike_at(s.ref_price, idx, s.spacing_bps).unwrap();
    let mean = marks.iter().sum::<u128>() / 3;
    let payout = (UNIT as u128 * (mean - k) / QTY_PRICE_TO_USDC) as u64;
    let before = token_amount(&w.env, &w.buyer.usdc);
    ok(
        redeem(&mut w, idx, Side::Long, UNIT),
        "redeem on a stale mirror",
    );
    assert_eq!(token_amount(&w.env, &w.buyer.usdc), before + payout);
    // with no live series every market is idle: NAV and withdrawals run
    let lp = User {
        key: w.lp.key.insecure_clone(),
        usdc: w.lp.usdc,
        shares: w.lp.shares,
    };
    let shares = token_amount(&w.env, &lp.shares);
    ok(
        withdraw(&mut w.env, &lp, shares / 4),
        "withdraw on a stale mirror",
    );
    // and new series wait for a fresh mark
    let ix = create_series_ix(&w.env, &sol(), now(&w.env) + MIN_EXPIRY_SECS);
    expect_code(send_admin(&mut w.env, &[ix]), UnwickedError::MarkStale);
}

#[test]
fn nav_has_no_phoenix_and_strict_accounts() {
    let mut w = world();
    let ix = init_mint_ix(&w.env, w.e, 20, Side::Short);
    ok(send_admin(&mut w.env, &[ix]), "init_position_mint");
    ok(buy(&mut w, 20, Side::Short, UNIT), "buy");
    // USDC in the hedger's own token account does not count: the vault
    // doesn't hedge here
    let h = hedger();
    let hedger_usdc = ata(&h, &w.env.usdc, &anchor_spl::token::ID);
    let mint = w.env.usdc;
    set_token_account(&mut w.env, hedger_usdc, &mint, &h, 50_000 * USDC);
    let ix = refresh_nav_ix(&w.env);
    let meta = ok(send_admin(&mut w.env, &[ix]), "refresh_nav");
    let nav: NavRefreshed = event(&meta);
    let idle = token_amount(&w.env, &pda(&[VAULT_USDC_SEED]));
    let s = series(&w);
    assert_eq!(nav.phoenix_equity_usdc, 0);
    assert_eq!(nav.nav_usdc, idle - s.liability_usdc);

    // markets then live series, nothing missing, nothing extra
    let full = nav_remaining(&w.env);
    let mut extra = full.clone();
    extra.push(Pubkey::new_unique());
    let mut no_series = full.clone();
    no_series.pop();
    let mut phoenix_tail = full[..2].to_vec();
    phoenix_tail.push(Pubkey::new_unique());
    phoenix_tail.extend_from_slice(&full[2..]);
    let mut swapped = full.clone();
    swapped.swap(0, 1);
    for set in [extra, no_series, phoenix_tail, swapped] {
        let ix = refresh_nav_ix_with(&w.env, &set);
        expect_code(
            send_admin(&mut w.env, &[ix]),
            UnwickedError::InvalidSeriesSet,
        );
    }
    // a series with positions needs a fresh cache
    warp(&mut w.env, CACHE_FRESH_SLOTS + 1);
    post_sol(&mut w.env, 15_000);
    let ix = refresh_nav_ix(&w.env);
    expect_code(send_admin(&mut w.env, &[ix]), UnwickedError::CacheStale);
    let ixs = [update_series_ix(w.e), refresh_nav_ix(&w.env)];
    ok(send_admin(&mut w.env, &ixs), "update_series + refresh_nav");
    // the mirror is the only mark source
    let mut ix = refresh_nav_ix(&w.env);
    ix.accounts[7].pubkey = Pubkey::new_unique();
    expect_anchor(send_admin(&mut w.env, &[ix]), ErrorCode::ConstraintAddress);
    let mut ix = refresh_nav_ix(&w.env);
    ix.accounts[8].pubkey = Pubkey::new_unique();
    expect_anchor(send_admin(&mut w.env, &[ix]), ErrorCode::ConstraintAddress);
}

// ---- no hedging ----------------------------------------------------------

#[test]
fn hedging_fails_closed() {
    let mut w = world();
    let env = &mut w.env;
    let admin = env.admin.pubkey();
    let h = hedger();
    let any = |b: u8| Pubkey::new_from_array([b; 32]);
    let hedging = [
        Instruction {
            program_id: unwicked::ID,
            accounts: unwicked::accounts::InitHedger {
                admin,
                config: pda(&[CONFIG_SEED]),
                vault: pda(&[VAULT_SEED]),
                hedger: h,
            }
            .to_account_metas(None),
            data: unwicked::instruction::InitHedger {}.data(),
        },
        Instruction {
            program_id: unwicked::ID,
            accounts: unwicked::accounts::Hedge {
                config: pda(&[CONFIG_SEED]),
                vault: pda(&[VAULT_SEED]),
                market: market_pda(&sol()),
                hedger: h,
                trader_account: any(20),
                perp_asset_map: MARK_MIRROR_ID,
                orderbook: sol().market,
                spline_collection: any(21),
                global_config: MARK_MIRROR_ID,
                log_authority: any(22),
                phoenix_program: PHOENIX,
                hawkeye_program: any(23),
            }
            .to_account_metas(None),
            data: unwicked::instruction::Hedge {}.data(),
        },
        Instruction {
            program_id: unwicked::ID,
            accounts: unwicked::accounts::SyncHedge {
                vault: pda(&[VAULT_SEED]),
                market: market_pda(&sol()),
                trader_account: any(20),
                perp_asset_map: MARK_MIRROR_ID,
                global_config: MARK_MIRROR_ID,
                phoenix_program: PHOENIX,
                hawkeye_program: any(23),
            }
            .to_account_metas(None),
            data: unwicked::instruction::SyncHedge {}.data(),
        },
        Instruction {
            program_id: unwicked::ID,
            accounts: unwicked::accounts::MoveCollateral {
                signer: admin,
                config: pda(&[CONFIG_SEED]),
                vault: pda(&[VAULT_SEED]),
                vault_usdc: pda(&[VAULT_USDC_SEED]),
                hedger: h,
                trader_account: any(20),
                hedger_usdc: ata(&h, &env.usdc, &anchor_spl::token::ID),
                hedger_collateral: ata(&h, &any(24), &anchor_spl::token::ID),
                usdc_mint: env.usdc,
                collateral_mint: any(24),
                ember_state: any(25),
                ember_vault: any(26),
                global_vault: any(27),
                global_config: MARK_MIRROR_ID,
                log_authority: any(22),
                perp_asset_map: MARK_MIRROR_ID,
                withdraw_queue: any(28),
                phoenix_program: PHOENIX,
                ember_program: any(29),
                token_program: anchor_spl::token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: unwicked::instruction::MoveCollateral {
                amount: 1_000 * USDC,
                to_phoenix: true,
                sub: 0,
            }
            .data(),
        },
        Instruction {
            program_id: unwicked::ID,
            accounts: unwicked::accounts::SweepCollateral {
                config: pda(&[CONFIG_SEED]),
                vault: pda(&[VAULT_SEED]),
                vault_usdc: pda(&[VAULT_USDC_SEED]),
                hedger: h,
                hedger_usdc: ata(&h, &env.usdc, &anchor_spl::token::ID),
                hedger_collateral: ata(&h, &any(24), &anchor_spl::token::ID),
                usdc_mint: env.usdc,
                collateral_mint: any(24),
                ember_state: any(25),
                ember_vault: any(26),
                global_config: MARK_MIRROR_ID,
                withdraw_queue: any(28),
                ember_program: any(29),
                token_program: anchor_spl::token::ID,
            }
            .to_account_metas(None),
            data: unwicked::instruction::SweepCollateral {}.data(),
        },
    ];
    let idle = token_amount(env, &pda(&[VAULT_USDC_SEED]));
    let v0 = vault(env);
    for ix in hedging {
        expect_code(send_admin(env, &[ix]), UnwickedError::HedgingUnavailable);
    }
    assert_eq!(token_amount(env, &pda(&[VAULT_USDC_SEED])), idle);
    let v = vault(env);
    assert_eq!(
        (v.hedger_bump, v.pending_phoenix_withdraw_usdc),
        (v0.hedger_bump, v0.pending_phoenix_withdraw_usdc)
    );
    let m: Market = load(env, &market_pda(&sol()));
    assert_eq!((m.hedge_base_lots, m.hedge_slot), (0, 0));

    // the Phoenix test instructions are not in this build at all
    // (sha256("global:<name>")[..8])
    for disc in [
        [152u8, 165, 123, 153, 202, 123, 98, 241], // debug_deposit
        [7, 187, 94, 6, 140, 203, 93, 55],         // debug_withdraw
        [172, 154, 10, 240, 122, 77, 31, 114],     // debug_withdraw_raw
        [161, 75, 47, 144, 46, 92, 214, 90],       // debug_hedge
        [38, 167, 91, 201, 101, 158, 33, 78],      // debug_open_isolated
        [191, 111, 217, 193, 233, 168, 112, 107],  // debug_read
    ] {
        let ix = Instruction {
            program_id: unwicked::ID,
            accounts: vec![AccountMeta::new(admin, true)],
            data: disc.to_vec(),
        };
        expect_anchor(
            send_admin(env, &[ix]),
            ErrorCode::InstructionFallbackNotFound,
        );
    }
}

// ---- cost ---------------------------------------------------------------

#[test]
fn post_marks_cu_ten_entries() {
    let mut env = new_env();
    let assets: Vec<Asset> = (0..10).map(asset).collect();
    let first: Vec<MarkPost> = assets.iter().map(|a| mark(&mut env, a, 5_000)).collect();
    let created = ok(post(&mut env, first), "create ten");
    warp(&mut env, 20);
    let next: Vec<MarkPost> = assets.iter().map(|a| mark(&mut env, a, 5_050)).collect();
    let tx = Transaction::new(
        &[&env.relayer],
        Message::new(
            &[post_marks_ix(&env.relayer.pubkey(), next.clone())],
            Some(&env.relayer.pubkey()),
        ),
        env.svm.latest_blockhash(),
    );
    let size = bincode_len(&tx);
    let updated = ok(post(&mut env, next), "update ten");
    let (c, u) = (our_cu(&created), our_cu(&updated));
    println!("post_marks x10: create {c} CU, update {u} CU, transaction {size} bytes");
    assert_eq!(event::<MarksPosted>(&updated).marks.len(), 10);
    assert!(c < 100_000 && u < 100_000, "create {c}, update {u}");
    assert!(size <= 1_232, "transaction {size} bytes");
}

/// Serialized size of a legacy transaction: signatures, then the message.
fn bincode_len(tx: &Transaction) -> usize {
    let sigs = tx.signatures.len();
    1 + 64 * sigs + tx.message.serialize().len()
}

// ---- compute units --------------------------------------------------------

/// CU of each top-level instruction of ours in the transaction, in order.
fn our_cus(meta: &TransactionMetadata) -> Vec<u64> {
    let prefix = format!("Program {} consumed ", unwicked::ID);
    meta.logs
        .iter()
        .filter_map(|l| l.strip_prefix(&prefix))
        .filter_map(|rest| rest.split_whitespace().next()?.parse().ok())
        .collect()
}

/// Limits the SDK and keeper request (packages/sdk/src/cu.ts, tx.ts and
/// services/keeper/src/ix.ts). Each is a whole-transaction limit.
mod budget {
    pub const TRADE: u64 = 400_000;
    pub const SETTLE: u64 = 400_000;
    pub const CREATE_SERIES: u64 = 70_000;
    pub const VAULT_IX: u64 = 120_000;
    pub fn post_marks(n: u64) -> u64 {
        30_000 + 8_000 * n.max(1)
    }
    pub fn update_series(used: u64) -> u64 {
        20_000 + 58_000 * used
    }
    pub fn refresh_nav(live: u64) -> u64 {
        175_000 + 3_500 * live
    }
}

/// One measured transaction: our program's CU and the whole transaction's
/// (compute-budget instruction included) against the limit requested.
struct CuRow {
    name: String,
    program: u64,
    tx: u64,
    budget: u64,
}

fn cu_row(rows: &mut Vec<CuRow>, name: &str, meta: &TransactionMetadata, budget: u64) {
    rows.push(CuRow {
        name: name.into(),
        program: our_cus(meta).iter().sum(),
        tx: meta.compute_units_consumed,
        budget,
    });
}

/// The launch symbols, for a ten-market layout.
const LAUNCH: [&str; 10] = [
    "BTC", "ETH", "SOL", "NVDA", "TSLA", "SPY", "QQQ", "GOLD", "WTIOIL", "EURUSD",
];

fn launch_asset(i: usize) -> Asset {
    Asset {
        index: 50 + i as u32,
        symbol: LAUNCH[i],
        market: Pubkey::new_from_array([50 + i as u8; 32]),
        tick_size: 100,
        asset_id: 500 + i as u32,
        decimals: 2,
    }
}

/// A position in the series' last strike slot (so the emptiness check reads
/// all 16) and a cache stamped now.
fn seed_last_slot(env: &mut Env, key: &Pubkey) {
    let mut s: Series = load(env, key);
    s.slots[15] = StrikeSlot {
        idx: -10,
        used: true,
        long_qty: UNIT,
        short_qty: 0,
    };
    s.liability_usdc = 5 * USDC;
    s.stress_up_usdc = 6 * USDC;
    s.stress_down_usdc = 4 * USDC;
    s.cache_slot = slot(env);
    store(env, key, &s);
}

/// `n` used strike slots holding both sides, around the money.
fn seed_used_slots(env: &mut Env, key: &Pubkey, n: usize) {
    let mut s: Series = load(env, key);
    for (i, sl) in s.slots.iter_mut().enumerate() {
        *sl = if i < n {
            StrikeSlot {
                idx: i as i16 - 8,
                used: true,
                long_qty: UNIT + i as u64,
                short_qty: 2 * UNIT + i as u64,
            }
        } else {
            StrikeSlot::default()
        };
    }
    store(env, key, &s);
}

/// Every instruction the keeper, SDK and web send on devnet, measured on the
/// devnet build (SBPF v3) against the limits they request. Prints the table
/// (`-- --nocapture`).
#[test]
fn compute_units_by_instruction() {
    let mut rows: Vec<CuRow> = vec![];

    // post_marks x10: create, then update
    let mut env = new_env();
    let assets: Vec<Asset> = (0..10).map(launch_asset).collect();
    let ps: Vec<MarkPost> = assets.iter().map(|a| mark(&mut env, a, 5_000)).collect();
    let m = ok(post(&mut env, ps), "post x10 create");
    cu_row(
        &mut rows,
        "post_marks x10 (create)",
        &m,
        budget::post_marks(10),
    );
    warp(&mut env, 1);
    let ps: Vec<MarkPost> = assets.iter().map(|a| mark(&mut env, a, 5_050)).collect();
    let m = ok(post(&mut env, ps), "post x10 update");
    cu_row(
        &mut rows,
        "post_marks x10 (update)",
        &m,
        budget::post_marks(10),
    );

    // refresh_nav over the launch layout: ten markets, 0 to 24 live series,
    // each holding a position in its last strike slot
    let ixs: Vec<Instruction> = assets.iter().map(|a| add_market_ix(&env, a)).collect();
    ok(send_admin(&mut env, &ixs), "add ten markets");
    let t0 = now(&env);
    let mut live = 0u64;
    for target in [0u64, 1, 4, 8, 12, 16, 20, 24] {
        while live < target {
            let a = &assets[(live / 4) as usize];
            let e = t0 + MIN_EXPIRY_SECS + (live % 4) as i64 * 3_600;
            let ix = create_series_ix(&env, a, e);
            ok(send_admin(&mut env, &[ix]), "create_series");
            seed_last_slot(&mut env, &series_pda(a, e));
            live += 1;
        }
        let ix = refresh_nav_ix(&env);
        let m = ok(send_admin(&mut env, &[ix]), "refresh_nav");
        let name = format!("refresh_nav, {target} live series");
        cu_row(&mut rows, &name, &m, budget::refresh_nav(target));
    }

    // update_series by used strike slots, on the first of those series
    let (a, e) = (assets[0], t0 + MIN_EXPIRY_SECS);
    for used in [1usize, 2, 4, 8, 12, 16] {
        seed_used_slots(&mut env, &series_pda(&a, e), used);
        warp(&mut env, 1);
        let m = ok(
            send_admin(&mut env, &[update_series_of_ix(&a, e)]),
            "update_series",
        );
        let name = format!("update_series, {used} used slots");
        cu_row(&mut rows, &name, &m, budget::update_series(used as u64));
    }

    // the SOL market: series, trading, vault, settlement
    let mut w = world();
    let e2 = w.e + 3_600;
    let ix = create_series_ix(&w.env, &sol(), e2);
    let m = ok(send_admin(&mut w.env, &[ix]), "create_series");
    cu_row(
        &mut rows,
        "create_series (daily)",
        &m,
        budget::CREATE_SERIES,
    );
    let mut ix = create_series_ix(&w.env, &sol(), e2 + 3_600);
    ix.data = unwicked::instruction::CreateSeries {
        expiry_ts: e2 + 3_600,
        kind: KIND_EVENT,
        label: [0u8; 24],
        event_ts: e2,
        event_var_ppm: 4_000,
        sale_cutoff_secs: SALE_CUTOFF_LONG_SECS,
    }
    .data();
    let m = ok(send_admin(&mut w.env, &[ix]), "create_series event");
    cu_row(
        &mut rows,
        "create_series (event)",
        &m,
        budget::CREATE_SERIES,
    );

    // init_position_mint + first buy in one transaction, as the SDK sends
    // them; then a buy into the existing token account and a close
    let ixs = [
        init_mint_ix(&w.env, w.e, -20, Side::Long),
        buy_ix(&w.buyer, w.e, -20, Side::Long, 2 * UNIT),
    ];
    let (buyer, admin) = (w.buyer.key.insecure_clone(), w.env.admin.insecure_clone());
    let m = ok(
        send(&mut w.env, &ixs, &[&buyer, &admin]),
        "init_position_mint + buy",
    );
    let cus = our_cus(&m);
    rows.push(CuRow {
        name: "init_position_mint (in the buy tx)".into(),
        program: cus[0],
        tx: 0,
        budget: 0,
    });
    rows.push(CuRow {
        name: "buy, new token account (in the same tx)".into(),
        program: cus[1],
        tx: 0,
        budget: 0,
    });
    cu_row(
        &mut rows,
        "init_position_mint + buy (tx)",
        &m,
        budget::TRADE,
    );
    let m = ok(buy(&mut w, -20, Side::Long, UNIT), "buy");
    cu_row(&mut rows, "buy", &m, budget::TRADE);
    let m = ok(close(&mut w, -20, Side::Long, UNIT), "close");
    cu_row(&mut rows, "close", &m, budget::TRADE);

    // deposit / withdraw, each behind its refresh_nav (one live series)
    let lp2 = new_user(&mut w.env, 1_000 * USDC);
    let m = ok(deposit(&mut w.env, &lp2, 1_000 * USDC), "deposit");
    let cus = our_cus(&m);
    rows.push(CuRow {
        name: "deposit (instruction)".into(),
        program: cus[1],
        tx: 0,
        budget: budget::VAULT_IX,
    });
    cu_row(
        &mut rows,
        "refresh_nav + deposit (tx, 2 live series)",
        &m,
        budget::refresh_nav(2) + budget::VAULT_IX,
    );
    let shares = token_amount(&w.env, &lp2.shares);
    let m = ok(withdraw(&mut w.env, &lp2, shares / 2), "withdraw");
    let cus = our_cus(&m);
    rows.push(CuRow {
        name: "withdraw (instruction)".into(),
        program: cus[1],
        tx: 0,
        budget: budget::VAULT_IX,
    });
    cu_row(
        &mut rows,
        "refresh_nav + withdraw (tx, 2 live series)",
        &m,
        budget::refresh_nav(2) + budget::VAULT_IX,
    );

    // settlement of a series with all 16 strike slots used, both sides
    let key = series_pda(&sol(), w.e);
    let mut s = series(&w);
    let held = s.slots[0];
    for (i, sl) in s.slots.iter_mut().enumerate().skip(1) {
        *sl = StrikeSlot {
            idx: i as i16 * 3 - 24,
            used: true,
            long_qty: UNIT + i as u64,
            short_qty: 2 * UNIT + i as u64,
        };
    }
    assert!(held.used && held.long_qty == 2 * UNIT);
    store(&mut w.env, &key, &s);
    let mut sample_cu = vec![];
    for (i, t) in [15_000u64, 15_100, 15_200].into_iter().enumerate() {
        set_now(&mut w.env, w.e + i as i64 * SETTLE_MIN_SAMPLE_GAP_SECS);
        post_sol(&mut w.env, t);
        let m = ok(sample(&mut w), "record_sample");
        sample_cu.push(m);
    }
    for m in &sample_cu {
        cu_row(&mut rows, "record_sample", m, budget::SETTLE);
    }
    let m = finalize(&mut w, [sol_fp(15_000), sol_fp(15_100), sol_fp(15_200)]);
    cu_row(
        &mut rows,
        "finalize_settlement (16 slots)",
        &m,
        budget::SETTLE,
    );
    let m = ok(redeem(&mut w, -20, Side::Long, UNIT), "redeem");
    cu_row(&mut rows, "redeem", &m, budget::TRADE);

    println!("| instruction | program CU | tx CU | limit requested |");
    println!("| --- | --- | --- | --- |");
    for r in &rows {
        let tx = if r.tx > 0 {
            r.tx.to_string()
        } else {
            "-".into()
        };
        let b = if r.budget > 0 {
            r.budget.to_string()
        } else {
            "-".into()
        };
        println!("| {} | {} | {} | {} |", r.name, r.program, tx, b);
    }
    for r in &rows {
        let used = if r.tx > 0 { r.tx } else { r.program };
        assert!(
            r.budget == 0 || used <= r.budget,
            "{}: {used} CU over the {} requested",
            r.name,
            r.budget
        );
    }
}
