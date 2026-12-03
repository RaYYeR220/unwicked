//! LiteSVM tests for config / vault / market / risk-param instructions.
//! Needs the prebuilt SBF binary: anchor build --tools-version v1.52 --arch v0
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::solana_program::pubkey::Pubkey;
use anchor_lang::{system_program, InstructionData, ToAccountMetas};
use litesvm::LiteSVM;
use solana_account::Account;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use unwicked::constants::*;
use unwicked::errors::UnwickedError;
use unwicked::ix::admin::{AddMarketArgs, InitConfigParams, UpdateMarketArgs};
use unwicked::math::bs::VolParams;
use unwicked::state::config::Config;
use unwicked::state::market::Market;
use unwicked::state::vault::Vault;

use anchor_lang::AccountDeserialize;

struct Env {
    svm: LiteSVM,
    admin: Keypair,
    risk: Keypair,
    usdc: Pubkey,
}

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &unwicked::ID).0
}

fn sym(name: &str) -> [u8; 16] {
    let mut s = [0u8; 16];
    s[..name.len()].copy_from_slice(name.as_bytes());
    s
}

fn send(env: &mut Env, ixs: &[Instruction], signers: &[&Keypair]) -> Result<(), String> {
    env.svm.expire_blockhash();
    let payer = signers[0];
    let tx = Transaction::new(
        signers,
        Message::new(ixs, Some(&payer.pubkey())),
        env.svm.latest_blockhash(),
    );
    env.svm
        .send_transaction(tx)
        .map(|_| ())
        .map_err(|e| format!("{:?}", e.err))
}

fn expect_err(r: Result<(), String>, code: UnwickedError) {
    let want = format!("Custom({})", 6000 + code as u32);
    match r {
        Ok(()) => panic!("expected {want}, got Ok"),
        Err(e) => assert!(e.contains(&want), "expected {want}, got {e}"),
    }
}

fn new_env() -> Env {
    let so = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../target/deploy/unwicked.so"
    );
    let mut svm = LiteSVM::new();
    svm.add_program_from_file(unwicked::ID, so)
        .expect("build the .so first");
    let admin = Keypair::new();
    let risk = Keypair::new();
    svm.airdrop(&admin.pubkey(), 100_000_000_000).unwrap();
    svm.airdrop(&risk.pubkey(), 1_000_000_000).unwrap();
    // make `admin` the upgrade authority of the (upgradeable) program
    let pd = Pubkey::find_program_address(
        &[unwicked::ID.as_ref()],
        &anchor_lang::solana_program::bpf_loader_upgradeable::ID,
    )
    .0;
    let mut pda_acc = svm.get_account(&pd).unwrap();
    pda_acc.data[12] = 1; // Option::Some
    pda_acc.data[13..45].copy_from_slice(admin.pubkey().as_ref());
    svm.set_account(pd, pda_acc).unwrap();
    // fake classic-SPL USDC mint (6 dp)
    let usdc = Pubkey::new_unique();
    let mut data = vec![0u8; 82];
    data[44] = 6; // decimals
    data[45] = 1; // initialized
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
    Env {
        svm,
        admin,
        risk,
        usdc,
    }
}

fn vol(atm: u64) -> VolParams {
    VolParams {
        sigma_atm_ppm: atm,
        skew_put_ppm: 100_000,
        skew_call_ppm: 50_000,
    }
}

fn init_config(env: &mut Env) -> Result<(), String> {
    let admin = env.admin.insecure_clone();
    init_config_as(env, &admin)
}

fn init_config_as(env: &mut Env, signer: &Keypair) -> Result<(), String> {
    let ix = Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::InitConfig {
            admin: signer.pubkey(),
            config: pda(&[b"config"]),
            usdc_mint: env.usdc,
            program: unwicked::ID,
            program_data: Pubkey::find_program_address(
                &[unwicked::ID.as_ref()],
                &anchor_lang::solana_program::bpf_loader_upgradeable::ID,
            )
            .0,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::InitConfig {
            params: InitConfigParams {
                risk_authority: env.risk.pubkey(),
                keeper: Pubkey::new_unique(),
                mark_fresh_slots: MARK_FRESH_SLOTS,
                cache_fresh_slots: CACHE_FRESH_SLOTS,
                nav_fresh_slots: NAV_FRESH_SLOTS,
                params_stale_secs: PARAMS_STALE_SECS,
                stress_cap_bps: STRESS_CAP_BPS,
            },
        }
        .data(),
    };
    send(env, &[ix], &[signer])
}

fn market_args(name: &str) -> AddMarketArgs {
    AddMarketArgs {
        symbol: sym(name),
        phoenix_market: Pubkey::new_unique(),
        asset_index: 0,
        tick_size: 1,
        base_lots_decimals: 3,
        isolated_sub: 0,
        hedge_band_usdc: 1_000_000_000,
        max_hedge_step_lots: 1_000,
        slippage_bps: 50,
        max_lev: 10,
        spacing_bps: 100,
        gap_bps: 1_500,
        max_open_notional_usdc: 100_000_000_000,
        vol: vol(500_000),
        sigma_min_ppm: 100_000,
        sigma_max_ppm: 2_000_000,
        spread_bps: DEFAULT_SPREAD_BPS,
        min_fee_bps: MIN_FEE_BPS,
        funding_ppm_per_hour: 400,
    }
}

fn add_market_as(env: &mut Env, signer: &Keypair, name: &str) -> Result<(), String> {
    let args = market_args(name);
    let ix = Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::AddMarket {
            admin: signer.pubkey(),
            config: pda(&[b"config"]),
            market: pda(&[b"market", &args.symbol]),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::AddMarket { args }.data(),
    };
    send(env, &[ix], &[signer])
}

fn add_market(env: &mut Env, name: &str) -> Result<(), String> {
    let admin = env.admin.insecure_clone();
    add_market_as(env, &admin, name)
}

fn set_risk(env: &mut Env, signer: &Keypair, name: &str, atm: u64) -> Result<(), String> {
    set_risk_full(env, signer, name, vol(atm), 400)
}

fn set_risk_full(
    env: &mut Env,
    signer: &Keypair,
    name: &str,
    v: VolParams,
    funding: u64,
) -> Result<(), String> {
    let ix = Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::SetRiskParams {
            signer: signer.pubkey(),
            config: pda(&[b"config"]),
            market: pda(&[b"market", &sym(name)]),
        }
        .to_account_metas(None),
        data: unwicked::instruction::SetRiskParams {
            vol: v,
            spread_bps: 200,
            min_fee_bps: 5,
            funding_ppm_per_hour: funding,
        }
        .data(),
    };
    send(env, &[ix], &[signer])
}

fn load_market(env: &Env, name: &str) -> Market {
    let a = env.svm.get_account(&pda(&[b"market", &sym(name)])).unwrap();
    Market::try_deserialize(&mut a.data.as_slice()).unwrap()
}

#[test]
fn pda_addresses_are_pinned() {
    assert_eq!(
        pda(&[b"vault"]).to_string(),
        "3xaFSkzrCakzaZG3mB6vGLi8HtbNXFvPzqRMYXb2hwz8"
    );
    assert_eq!(
        pda(&[b"hedger"]).to_string(),
        "FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6A"
    );
}

#[test]
fn init_and_add_ten_markets() {
    let mut env = new_env();
    init_config(&mut env).unwrap();
    for i in 0..12 {
        add_market(&mut env, &format!("M{i}")).unwrap_or_else(|e| panic!("market {i}: {e}"));
    }
    let cfg = env.svm.get_account(&pda(&[b"config"])).unwrap();
    let cfg = Config::try_deserialize(&mut cfg.data.as_slice()).unwrap();
    assert_eq!(cfg.market_count, 12);
    assert_eq!(cfg.markets[11], pda(&[b"market", &sym("M11")]));
    assert_eq!(cfg.usdc_mint, env.usdc);
    assert!(add_market(&mut env, "M12").is_err(), "13th must fail");
}

#[test]
fn only_admin_adds_market() {
    let mut env = new_env();
    init_config(&mut env).unwrap();
    let risk = env.risk.insecure_clone();
    expect_err(
        add_market_as(&mut env, &risk, "BTC"),
        UnwickedError::Unauthorized,
    );
}

#[test]
fn risk_params_bounds() {
    let mut env = new_env();
    init_config(&mut env).unwrap();
    add_market(&mut env, "BTC").unwrap();
    let risk = env.risk.insecure_clone();
    expect_err(
        set_risk(&mut env, &risk, "BTC", 2_000_001),
        UnwickedError::ParamOutOfBounds,
    );
    expect_err(
        set_risk(&mut env, &risk, "BTC", 99_999),
        UnwickedError::ParamOutOfBounds,
    );
}

#[test]
fn risk_params_step() {
    let mut env = new_env();
    init_config(&mut env).unwrap();
    add_market(&mut env, "BTC").unwrap();
    let risk = env.risk.insecure_clone();
    let admin = env.admin.insecure_clone();
    // stored sigma is 500_000
    expect_err(
        set_risk(&mut env, &risk, "BTC", 650_000),
        UnwickedError::ParamStepTooLarge,
    );
    set_risk(&mut env, &risk, "BTC", 600_000).unwrap();
    assert_eq!(load_market(&env, "BTC").vol.sigma_atm_ppm, 600_000);
    assert!(load_market(&env, "BTC").params_ts >= 0);
    // admin bypasses the step: 600k -> 780k is +30%
    set_risk(&mut env, &admin, "BTC", 780_000).unwrap();
    assert_eq!(load_market(&env, "BTC").vol.sigma_atm_ppm, 780_000);
    // a stranger is rejected
    let rando = Keypair::new();
    env.svm.airdrop(&rando.pubkey(), 1_000_000_000).unwrap();
    expect_err(
        set_risk(&mut env, &rando, "BTC", 780_000),
        UnwickedError::Unauthorized,
    );
}

fn init_vault_ix(env: &Env) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::InitVault {
            admin: env.admin.pubkey(),
            config: pda(&[b"config"]),
            vault: pda(&[b"vault"]),
            usdc_mint: env.usdc,
            vault_usdc: pda(&[b"vault-usdc"]),
            share_mint: pda(&[b"share-mint"]),
            token_program: anchor_spl::token::ID,
            token_2022_program: anchor_spl::token_2022::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::InitVault {}.data(),
    }
}

#[test]
fn init_vault_creates_accounts() {
    let mut env = new_env();
    init_config(&mut env).unwrap();
    let ix = init_vault_ix(&env);
    let admin = env.admin.insecure_clone();
    send(&mut env, &[ix], &[&admin]).unwrap();
    let mint = env.svm.get_account(&pda(&[b"share-mint"])).unwrap();
    assert_eq!(mint.owner, anchor_spl::token_2022::ID);
    let hay = String::from_utf8_lossy(&mint.data).to_string();
    assert!(hay.contains("Unwicked Vault Share") && hay.contains("UWV"));
    let vusdc = env.svm.get_account(&pda(&[b"vault-usdc"])).unwrap();
    assert_eq!(vusdc.owner, anchor_spl::token::ID);
    assert_eq!(&vusdc.data[32..64], pda(&[b"vault"]).as_ref());
}

#[test]
fn init_config_requires_upgrade_authority() {
    let mut env = new_env();
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), 10_000_000_000).unwrap();
    expect_err(
        init_config_as(&mut env, &stranger),
        UnwickedError::Unauthorized,
    );
    init_config(&mut env).unwrap();
}

#[test]
fn risk_params_skew_and_funding() {
    let mut env = new_env();
    init_config(&mut env).unwrap();
    add_market(&mut env, "BTC").unwrap();
    let risk = env.risk.insecure_clone();
    let admin = env.admin.insecure_clone();
    let v = |put, call| VolParams {
        sigma_atm_ppm: 500_000,
        skew_put_ppm: put,
        skew_call_ppm: call,
    };
    // bounds (admin too)
    expect_err(
        set_risk_full(&mut env, &admin, "BTC", v(1_500_001, 50_000), 0),
        UnwickedError::ParamOutOfBounds,
    );
    expect_err(
        set_risk_full(&mut env, &admin, "BTC", v(100_000, 1_500_001), 0),
        UnwickedError::ParamOutOfBounds,
    );
    expect_err(
        set_risk_full(&mut env, &risk, "BTC", v(100_000, 50_000), 501),
        UnwickedError::ParamOutOfBounds,
    );
    // step: stored put 100_000, call 50_000
    expect_err(
        set_risk_full(&mut env, &risk, "BTC", v(130_000, 50_000), 500),
        UnwickedError::ParamStepTooLarge,
    );
    expect_err(
        set_risk_full(&mut env, &risk, "BTC", v(100_000, 65_000), 500),
        UnwickedError::ParamStepTooLarge,
    );
    set_risk_full(&mut env, &risk, "BTC", v(120_000, 60_000), 500).unwrap();
    // admin bypasses the step
    set_risk_full(&mut env, &admin, "BTC", v(200_000, 100_000), 500).unwrap();
    assert_eq!(load_market(&env, "BTC").vol.skew_put_ppm, 200_000);
}

#[test]
fn bad_market_inputs_rejected() {
    let mut env = new_env();
    init_config(&mut env).unwrap();
    // lowercase symbol
    expect_err(add_market(&mut env, "btc"), UnwickedError::ParamOutOfBounds);
}

fn init_hedger_ix(signer: Pubkey) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::InitHedger {
            admin: signer,
            config: pda(&[b"config"]),
            vault: pda(&[b"vault"]),
            hedger: pda(&[b"hedger"]),
        }
        .to_account_metas(None),
        data: unwicked::instruction::InitHedger {}.data(),
    }
}

#[test]
fn init_hedger_admin_only() {
    let mut env = new_env();
    init_config(&mut env).unwrap();
    let admin = env.admin.insecure_clone();
    let ix = init_vault_ix(&env);
    send(&mut env, &[ix], &[&admin]).unwrap();
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    expect_err(
        send(&mut env, &[init_hedger_ix(stranger.pubkey())], &[&stranger]),
        UnwickedError::Unauthorized,
    );
    send(&mut env, &[init_hedger_ix(admin.pubkey())], &[&admin]).unwrap();
    let v = env.svm.get_account(&pda(&[b"vault"])).unwrap();
    let v = Vault::try_deserialize(&mut v.data.as_slice()).unwrap();
    assert_eq!(
        v.hedger_bump,
        Pubkey::find_program_address(&[b"hedger"], &unwicked::ID).1
    );
}

#[test]
fn spread_cap_is_5000_bps() {
    assert_eq!(DEFAULT_SPREAD_BPS, 2_000);
    let mut env = new_env();
    init_config(&mut env).unwrap();
    let admin = env.admin.insecure_clone();
    let add = |env: &mut Env, name: &str, spread: u16| {
        let mut args = market_args(name);
        args.spread_bps = spread;
        let ix = Instruction {
            program_id: unwicked::ID,
            accounts: unwicked::accounts::AddMarket {
                admin: admin.pubkey(),
                config: pda(&[b"config"]),
                market: pda(&[b"market", &args.symbol]),
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: unwicked::instruction::AddMarket { args }.data(),
        };
        send(env, &[ix], &[&admin])
    };
    expect_err(add(&mut env, "BTC", 5_001), UnwickedError::ParamOutOfBounds);
    add(&mut env, "BTC", 5_000).unwrap();
    assert_eq!(load_market(&env, "BTC").spread_bps, 5_000);

    let risk = env.risk.insecure_clone();
    let set = |env: &mut Env, spread: u16| {
        let ix = Instruction {
            program_id: unwicked::ID,
            accounts: unwicked::accounts::SetRiskParams {
                signer: risk.pubkey(),
                config: pda(&[b"config"]),
                market: pda(&[b"market", &sym("BTC")]),
            }
            .to_account_metas(None),
            data: unwicked::instruction::SetRiskParams {
                vol: vol(500_000),
                spread_bps: spread,
                min_fee_bps: 5,
                funding_ppm_per_hour: 0,
            }
            .data(),
        };
        send(env, &[ix], &[&risk])
    };
    expect_err(set(&mut env, 5_001), UnwickedError::ParamOutOfBounds);
    set(&mut env, 2_000).unwrap();
    set(&mut env, 5_000).unwrap();
    assert_eq!(load_market(&env, "BTC").spread_bps, 5_000);
}

fn add_market_with(env: &mut Env, args: AddMarketArgs) -> Result<(), String> {
    let admin = env.admin.insecure_clone();
    let ix = Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::AddMarket {
            admin: admin.pubkey(),
            config: pda(&[b"config"]),
            market: pda(&[b"market", &args.symbol]),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::AddMarket { args }.data(),
    };
    send(env, &[ix], &[&admin])
}

/// `update_market` of `name` keeping every knob but the isolated sub.
fn set_sub(env: &mut Env, name: &str, isolated_sub: u8) -> Result<(), String> {
    let admin = env.admin.insecure_clone();
    let m = load_market(env, name);
    let args = UpdateMarketArgs {
        isolated_sub,
        hedge_band_usdc: m.hedge_band_usdc,
        max_hedge_step_lots: m.max_hedge_step_lots,
        slippage_bps: m.slippage_bps,
        max_lev: m.max_lev,
        spacing_bps: m.spacing_bps,
        gap_bps: m.gap_bps,
        max_open_notional_usdc: m.max_open_notional_usdc,
        sigma_min_ppm: m.sigma_min_ppm,
        sigma_max_ppm: m.sigma_max_ppm,
    };
    let ix = Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::UpdateMarket {
            admin: admin.pubkey(),
            config: pda(&[b"config"]),
            market: pda(&[b"market", &sym(name)]),
        }
        .to_account_metas(None),
        data: unwicked::instruction::UpdateMarket { args }.data(),
    };
    send(env, &[ix], &[&admin])
}

#[test]
fn slippage_cap_is_100_bps() {
    assert_eq!((MAX_SLIPPAGE_BPS, DEFAULT_SLIPPAGE_BPS), (100, 30));
    let mut env = new_env();
    init_config(&mut env).unwrap();
    let mut args = market_args("BTC");
    args.slippage_bps = 101;
    expect_err(
        add_market_with(&mut env, args),
        UnwickedError::ParamOutOfBounds,
    );
    let mut args = market_args("BTC");
    args.slippage_bps = 100;
    add_market_with(&mut env, args).unwrap();
    assert_eq!(load_market(&env, "BTC").slippage_bps, 100);
}

/// Two markets on one Phoenix market and subaccount would trade one
/// position; add_market and update_market refuse the second.
#[test]
fn one_market_per_phoenix_book_and_sub() {
    let mut env = new_env();
    init_config(&mut env).unwrap();
    let book = Pubkey::new_unique();
    let on = |name: &str, sub: u8| {
        let mut a = market_args(name);
        a.phoenix_market = book;
        a.isolated_sub = sub;
        a
    };
    add_market_with(&mut env, on("AAA", 0)).unwrap();
    expect_err(
        add_market_with(&mut env, on("BBB", 0)),
        UnwickedError::ParamOutOfBounds,
    );
    // the same book on another subaccount is a separate position
    add_market_with(&mut env, on("BBB", 1)).unwrap();
    expect_err(
        add_market_with(&mut env, on("CCC", 1)),
        UnwickedError::ParamOutOfBounds,
    );
    // another book on subaccount 0 is fine
    add_market(&mut env, "DDD").unwrap();
    // update_market can't move a market onto a taken pair...
    expect_err(set_sub(&mut env, "BBB", 0), UnwickedError::ParamOutOfBounds);
    // ...and frees the old pair when it moves
    set_sub(&mut env, "BBB", 2).unwrap();
    add_market_with(&mut env, on("CCC", 1)).unwrap();
    let cfg = env.svm.get_account(&pda(&[b"config"])).unwrap();
    let cfg = Config::try_deserialize(&mut cfg.data.as_slice()).unwrap();
    assert_eq!(cfg.market_count, 4);
    assert_eq!(cfg.hedge_books[..4], [book, book, cfg.hedge_books[2], book]);
    assert_eq!(cfg.hedge_subs[..4], [0, 2, 0, 1]);
    // keeping the sub is not a move
    set_sub(&mut env, "AAA", 0).unwrap();
}
