//! Phoenix LiteSVM fixture with our program loaded.
//!
//! The base is the official `phoenix-rise-litesvm-test` exchange: fake USDC
//! through Ember, BTC/ETH/SOL perps, a maker on every book and oracle pushes.
//! On top of it this sets up our config, vault and hedger, registers the
//! hedger PDA as a Phoenix trader and enables its capabilities. The fixture
//! `payer` is both the exchange root authority and our admin.
//!
//! Phoenix/Ember/Hawkeye binaries: when no `RISE_SDK_LOCALNET_*_SO` paths are
//! set, the deployed mainnet programs are fetched over RPC
//! (`PHOENIX_MAINNET_BPF_PROGRAMS=1`, `PHOENIX_MAINNET_RPC_URL` overrides the
//! public endpoint) and cached for 24 h under `target/deploy/.cache`.
#![allow(dead_code)]

use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::pubkey::Pubkey;
use anchor_lang::{system_program, InstructionData, ToAccountMetas};
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use phoenix_rise_litesvm_test::{
    decode_fixture_instruction, default_sdk_localnet_fixture, find_sdk_localnet_program_paths,
    parse_pubkey, parse_pubkeys, SdkLocalnetContext, SdkLocalnetProgram, ETERNAL_PROGRAM_ENV,
    PHOENIX_MAINNET_BPF_PROGRAMS_ENV,
};
use std::sync::Once;
use unwicked::constants::*;
use unwicked::ix::admin::{AddMarketArgs, InitConfigParams, UpdateMarketArgs};
use unwicked::math::bs::VolParams;
use unwicked::phoenix::read::{parse_map_entry, MAP_SLOTS_USED_OFFSET};

pub const ADMIN: &str = "payer";
pub const PHOENIX: Pubkey = anchor_lang::pubkey!("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
pub const EMBER: Pubkey = anchor_lang::pubkey!("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy");
pub const HAWKEYE: Pubkey = anchor_lang::pubkey!("RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj");
pub const ATA_PROGRAM: Pubkey =
    anchor_lang::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const COMPUTE_BUDGET: Pubkey = anchor_lang::pubkey!("ComputeBudget111111111111111111111111111111");
pub const CU_LIMIT: u32 = 1_400_000;
/// USDC funded to the hedger's token account (micro-USDC).
pub const HEDGER_USDC: u64 = 50_000_000_000;

pub struct Env {
    pub ctx: SdkLocalnetContext,
    pub admin: Pubkey,
    pub hedger: Pubkey,
    /// The hedger's cross-margin trader account (portfolio 0, subaccount 0).
    pub trader: Pubkey,
    pub hedger_usdc: Pubkey,
    pub hedger_collateral: Pubkey,
}

pub fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &unwicked::ID).0
}

pub fn trader_pda(authority: &Pubkey, pda_index: u8, sub: u8) -> Pubkey {
    Pubkey::find_program_address(
        &[b"trader", authority.as_ref(), &[pda_index, sub]],
        &PHOENIX,
    )
    .0
}

pub fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[
            owner.as_ref(),
            anchor_spl::token::ID.as_ref(),
            mint.as_ref(),
        ],
        &ATA_PROGRAM,
    )
    .0
}

pub fn addr(s: &str) -> Pubkey {
    parse_pubkey(s).unwrap()
}

/// Fixture instruction by transaction and instruction name.
pub fn fixture_ix(ctx: &SdkLocalnetContext, tx: &str, name: &str) -> Instruction {
    let t = ctx
        .fixture
        .setup_transactions
        .iter()
        .chain(ctx.fixture.action_templates.iter())
        .find(|t| t.name == tx)
        .unwrap_or_else(|| panic!("fixture tx {tx}"));
    let i = t
        .instructions
        .iter()
        .find(|i| i.name == name)
        .unwrap_or_else(|| panic!("fixture ix {tx}:{name}"));
    decode_fixture_instruction(i).unwrap()
}

/// GTI then ATB accounts, all writable (Phoenix's dynamic account tail).
pub fn tail_metas(ctx: &SdkLocalnetContext) -> Vec<AccountMeta> {
    parse_pubkeys(&ctx.fixture.addresses.global_trader_index)
        .into_iter()
        .chain(parse_pubkeys(&ctx.fixture.addresses.active_trader_buffer))
        .map(|k| AccountMeta::new(k, false))
        .collect()
}

pub fn cu_limit_ix() -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&CU_LIMIT.to_le_bytes());
    Instruction {
        program_id: COMPUTE_BUDGET,
        accounts: vec![],
        data,
    }
}

/// Send with a 1.4M CU limit, fee payer = admin.
#[allow(clippy::result_large_err)]
pub fn send(
    env: &mut Env,
    ixs: Vec<Instruction>,
) -> Result<TransactionMetadata, FailedTransactionMetadata> {
    let mut all = vec![cu_limit_ix()];
    all.extend(ixs);
    env.ctx.try_send_instructions_with_metadata(all, ADMIN)
}

pub fn send_ok(env: &mut Env, ixs: Vec<Instruction>, label: &str) -> TransactionMetadata {
    send(env, ixs)
        .unwrap_or_else(|e| panic!("{label} failed: {:?}\n{}", e.err, e.meta.logs.join("\n")))
}

pub fn custom(code: u32) -> String {
    format!("Custom({code})")
}

/// CU consumed by each invocation of `program` (innermost lines first, as
/// the runtime logs them).
pub fn program_cu(logs: &[String], program: &Pubkey) -> Vec<u64> {
    let prefix = format!("Program {program} consumed ");
    logs.iter()
        .filter_map(|l| l.strip_prefix(&prefix))
        .filter_map(|rest| rest.split_whitespace().next()?.parse().ok())
        .collect()
}

/// CU spent between consecutive `sol_log_compute_units` probes.
pub fn probe_deltas(logs: &[String]) -> Vec<u64> {
    let left: Vec<u64> = logs
        .iter()
        .filter_map(|l| l.strip_prefix("Program consumption: "))
        .filter_map(|rest| rest.split_whitespace().next()?.parse().ok())
        .collect();
    left.windows(2).map(|w| w[0] - w[1]).collect()
}

/// Map index of `symbol` in the PerpAssetMap.
pub fn asset_index(ctx: &SdkLocalnetContext, symbol: &str) -> u32 {
    let data = ctx.account_data(&addr(&ctx.fixture.addresses.perp_asset_map));
    let slots = u32::from_le_bytes(
        data[MAP_SLOTS_USED_OFFSET..MAP_SLOTS_USED_OFFSET + 4]
            .try_into()
            .unwrap(),
    );
    let mut want = [0u8; 16];
    want[..symbol.len()].copy_from_slice(symbol.as_bytes());
    (0..slots)
        .find(|&i| {
            parse_map_entry(&data, i)
                .map(|e| e.symbol == want)
                .unwrap_or(false)
        })
        .unwrap_or_else(|| panic!("{symbol} not in perp asset map"))
}

/// Push the fixture's oracle prices, splines and maker levels.
pub fn prime_market(ctx: &mut SdkLocalnetContext) {
    ctx.send_fixture_transaction("oracleSetPrices");
    ctx.send_fixture_transaction("splineUpdatePrices");
    ctx.send_fixture_transaction("orderbookPlaceLevels");
}

static PROGRAMS_ENV: Once = Once::new();

/// Fixture exchange + our program, no unwicked state yet.
pub fn new_context() -> SdkLocalnetContext {
    PROGRAMS_ENV.call_once(|| {
        if std::env::var(ETERNAL_PROGRAM_ENV).is_err()
            && std::env::var(PHOENIX_MAINNET_BPF_PROGRAMS_ENV).is_err()
        {
            std::env::set_var(PHOENIX_MAINNET_BPF_PROGRAMS_ENV, "1");
        }
    });
    let so = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../target/deploy/unwicked.so"
    );
    let fixture = default_sdk_localnet_fixture().expect("fixture json");
    let paths = find_sdk_localnet_program_paths().expect("Phoenix program binaries");
    let mut ctx = SdkLocalnetContext::new_with_programs(
        fixture,
        paths,
        [SdkLocalnetProgram::new(unwicked::ID, so)],
    );
    ctx.execute_setup();
    ctx.svm.warp_to_slot(200);
    prime_market(&mut ctx);
    ctx
}

/// Fixture + config + vault + hedger, the hedger registered on Phoenix with
/// all capabilities and `HEDGER_USDC` in its USDC token account.
pub fn setup() -> Env {
    let ctx = new_context();
    let admin = ctx.signer_pubkey(ADMIN);
    let hedger = pda(&[HEDGER_SEED]);
    let usdc = ctx.fake_usdc_mint();
    let collateral_mint = ctx.phoenix_collateral_mint();
    let mut env = Env {
        trader: trader_pda(&hedger, 0, 0),
        hedger_usdc: ata(&hedger, &usdc),
        hedger_collateral: ata(&hedger, &collateral_mint),
        ctx,
        admin,
        hedger,
    };

    // our program: admin = upgrade authority (init_config is gated on it)
    let program_data = Pubkey::find_program_address(
        &[unwicked::ID.as_ref()],
        &anchor_lang::solana_program::bpf_loader_upgradeable::ID,
    )
    .0;
    let mut pd = env.ctx.svm.get_account(&program_data).unwrap();
    pd.data[12] = 1;
    pd.data[13..45].copy_from_slice(admin.as_ref());
    env.ctx.svm.set_account(program_data, pd).unwrap();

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
    send_ok(&mut env, vec![init_config, init_vault], "init config+vault");
    send_ok(&mut env, vec![init_hedger_ix(admin)], "init_hedger");
    // our markets on the fixture books
    let markets: Vec<Instruction> = ["SOL", "BTC"]
        .into_iter()
        .map(|s| add_market_ix(&env, s))
        .collect();
    send_ok(&mut env, markets, "add markets");

    // register the hedger PDA as a Phoenix trader and enable its
    // capabilities, copying the fixture's taker0 onboarding instructions
    let taker = env.ctx.actor("taker0");
    let (taker_key, taker_trader) = (addr(&taker.pubkey), addr(&taker.trader_account));
    let swap = |mut ix: Instruction, hedger: Pubkey, trader: Pubkey| {
        for m in ix.accounts.iter_mut() {
            if m.pubkey == taker_key {
                m.pubkey = hedger;
            } else if m.pubkey == taker_trader {
                m.pubkey = trader;
            }
        }
        ix
    };
    let register = swap(
        fixture_ix(&env.ctx, "seedTaker0Collateral", "registerTaker0Trader"),
        hedger,
        env.trader,
    );
    let enable = swap(
        fixture_ix(
            &env.ctx,
            "seedTaker0Collateral",
            "enableTaker0TraderCapabilities",
        ),
        hedger,
        env.trader,
    );
    send_ok(&mut env, vec![register, enable], "register hedger trader");

    // the hedger's USDC and Phoenix-collateral token accounts, USDC funded
    let mut create = vec![];
    for (account, mint) in [
        (env.hedger_usdc, usdc),
        (env.hedger_collateral, collateral_mint),
    ] {
        create.push(Instruction {
            program_id: ATA_PROGRAM,
            accounts: vec![
                AccountMeta::new(admin, true),
                AccountMeta::new(account, false),
                AccountMeta::new_readonly(hedger, false),
                AccountMeta::new_readonly(mint, false),
                AccountMeta::new_readonly(system_program::ID, false),
                AccountMeta::new_readonly(anchor_spl::token::ID, false),
            ],
            data: vec![1],
        });
    }
    send_ok(&mut env, create, "hedger token accounts");
    let hedger_usdc = env.hedger_usdc;
    env.ctx
        .mint_fake_usdc_to_token_account(hedger_usdc, HEDGER_USDC);
    env
}

pub fn init_hedger_ix(admin: Pubkey) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::InitHedger {
            admin,
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            hedger: pda(&[HEDGER_SEED]),
        }
        .to_account_metas(None),
        data: unwicked::instruction::InitHedger {}.data(),
    }
}

pub fn sym(name: &str) -> [u8; 16] {
    let mut s = [0u8; 16];
    s[..name.len()].copy_from_slice(name.as_bytes());
    s
}

/// Our `Market` PDA for a fixture symbol.
pub fn market_pda(symbol: &str) -> Pubkey {
    pda(&[MARKET_SEED, &sym(symbol)])
}

/// `add_market` for a fixture market: phoenix_market = its orderbook,
/// asset_index = its PerpAssetMap slot.
pub fn add_market_ix(env: &Env, symbol: &str) -> Instruction {
    add_market_mapped_ix(env, symbol, symbol, 0)
}

/// `add_market` of our market `symbol` on the fixture's `phoenix_symbol`
/// perp (the fixture only has BTC/ETH/SOL; launch-size tests map the other
/// launch symbols onto them).
pub fn add_market_mapped_ix(
    env: &Env,
    symbol: &str,
    phoenix_symbol: &str,
    isolated_sub: u8,
) -> Instruction {
    let m = env.ctx.market(phoenix_symbol);
    let args = AddMarketArgs {
        symbol: sym(symbol),
        phoenix_market: addr(&m.orderbook),
        asset_index: asset_index(&env.ctx, phoenix_symbol),
        tick_size: m.tick_size_in_quote_lots_per_base_lot,
        base_lots_decimals: m.base_lot_decimals as u8,
        isolated_sub,
        hedge_band_usdc: 1_000_000_000,
        max_hedge_step_lots: 1_000,
        // above DEFAULT_SLIPPAGE_BPS: the fixture's best maker levels sit
        // 0.33% off the mark
        slippage_bps: 50,
        max_lev: 20,
        spacing_bps: 50,
        gap_bps: 1_500,
        max_open_notional_usdc: 100_000_000_000,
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
            admin: env.admin,
            config: pda(&[CONFIG_SEED]),
            market: market_pda(symbol),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::AddMarket { args }.data(),
    }
}

fn collateral_accounts(env: &Env) -> Vec<AccountMeta> {
    let a = &env.ctx.fixture.addresses;
    let mut metas = unwicked::accounts::DebugCollateral {
        admin: env.admin,
        config: pda(&[CONFIG_SEED]),
        vault: pda(&[VAULT_SEED]),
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
    }
    .to_account_metas(None);
    metas.extend(tail_metas(&env.ctx));
    metas
}

pub fn debug_deposit_ix(env: &Env, amount: u64) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: collateral_accounts(env),
        data: unwicked::instruction::DebugDeposit { amount }.data(),
    }
}

pub fn debug_withdraw_ix(env: &Env, amount: u64) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: collateral_accounts(env),
        data: unwicked::instruction::DebugWithdraw { amount }.data(),
    }
}

pub fn debug_hedge_ix(env: &Env, symbol: &str, side: u8, lots: u64) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    let market = env.ctx.market(symbol);
    let mut accounts = unwicked::accounts::DebugHedge {
        admin: env.admin,
        config: pda(&[CONFIG_SEED]),
        vault: pda(&[VAULT_SEED]),
        market: market_pda(symbol),
        hedger: env.hedger,
        trader_account: env.trader,
        perp_asset_map: addr(&a.perp_asset_map),
        orderbook: addr(&market.orderbook),
        spline_collection: addr(&market.spline),
        global_config: addr(&a.global_config),
        log_authority: addr(&a.log_authority),
        phoenix_program: PHOENIX,
    }
    .to_account_metas(None);
    accounts.extend(tail_metas(&env.ctx));
    Instruction {
        program_id: unwicked::ID,
        accounts,
        data: unwicked::instruction::DebugHedge {
            asset: asset_index(&env.ctx, symbol),
            side,
            lots,
        }
        .data(),
    }
}

pub fn debug_read_ix(env: &Env, symbol: &str) -> Instruction {
    debug_read_sub_ix(env, symbol, 0)
}

/// Mark + position + equity of the hedger's subaccount `sub`.
pub fn debug_read_sub_ix(env: &Env, symbol: &str, sub: u8) -> Instruction {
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
    // Hawkeye reads only: the tail goes in read-only
    accounts.extend(
        tail_metas(&env.ctx)
            .into_iter()
            .map(|m| AccountMeta::new_readonly(m.pubkey, false)),
    );
    Instruction {
        program_id: unwicked::ID,
        accounts,
        data: unwicked::instruction::DebugRead {
            asset: asset_index(&env.ctx, symbol),
            sub,
        }
        .data(),
    }
}

/// Register isolated subaccount `sub`, sync, move `amount` into it, trade.
pub fn debug_open_isolated_ix(
    env: &Env,
    sub: u8,
    amount: u64,
    symbol: &str,
    side: u8,
    lots: u64,
) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    let market = env.ctx.market(symbol);
    let mut accounts = unwicked::accounts::DebugIsolated {
        admin: env.admin,
        config: pda(&[CONFIG_SEED]),
        vault: pda(&[VAULT_SEED]),
        market: market_pda(symbol),
        hedger: env.hedger,
        parent_trader_account: env.trader,
        child_trader_account: trader_pda(&env.hedger, 0, sub),
        perp_asset_map: addr(&a.perp_asset_map),
        orderbook: addr(&market.orderbook),
        spline_collection: addr(&market.spline),
        global_config: addr(&a.global_config),
        log_authority: addr(&a.log_authority),
        phoenix_program: PHOENIX,
        system_program: system_program::ID,
    }
    .to_account_metas(None);
    accounts.extend(tail_metas(&env.ctx));
    Instruction {
        program_id: unwicked::ID,
        accounts,
        data: unwicked::instruction::DebugOpenIsolated {
            sub,
            amount,
            asset: asset_index(&env.ctx, symbol),
            side,
            lots,
        }
        .data(),
    }
}

/// Replace every meta for `from` with `to` (same flags).
pub fn swap_key(ix: &mut Instruction, from: Pubkey, to: Pubkey) {
    for m in ix.accounts.iter_mut().filter(|m| m.pubkey == from) {
        m.pubkey = to;
    }
}

/// Copy of `source` (data, owner, lamports) at a fresh address.
pub fn clone_account(env: &mut Env, source: &Pubkey) -> Pubkey {
    let fake = Pubkey::new_unique();
    let acc = env.ctx.svm.get_account(source).unwrap();
    env.ctx.svm.set_account(fake, acc).unwrap();
    fake
}

/// Anchor built-in error code as it shows up in a failed transaction.
pub fn anchor_err(code: anchor_lang::error::ErrorCode) -> String {
    custom(code as u32)
}

// ---- series, NAV and vault helpers -------------------------------------

pub const DAY: i64 = 86_400;
/// 1 underlying unit in position qty (8 decimals).
pub const UNIT: u64 = 100_000_000;

/// The fixture clock's unix time. Tests keep it: moving it far (e.g. to a
/// 2026 date) makes the next Phoenix oracle push run out of compute.
pub fn now_ts(env: &Env) -> i64 {
    env.ctx
        .svm
        .get_sysvar::<anchor_lang::solana_program::clock::Clock>()
        .unix_timestamp
}

pub fn current_slot(env: &Env) -> u64 {
    env.ctx
        .svm
        .get_sysvar::<anchor_lang::solana_program::clock::Clock>()
        .slot
}

/// Warp `n` slots ahead, keeping the unix time.
pub fn warp_slots(env: &mut Env, n: u64) {
    let slot = current_slot(env);
    env.ctx.svm.warp_to_slot(slot + n);
}

pub fn load_acct<T: anchor_lang::AccountDeserialize>(env: &Env, key: &Pubkey) -> T {
    T::try_deserialize(&mut env.ctx.account_data(key).as_slice()).unwrap()
}

/// Overwrite an account of ours with `value` (tests only: seeds state that
/// other instructions write, e.g. strike-slot quantities).
pub fn store_acct<T: anchor_lang::AccountSerialize>(env: &mut Env, key: &Pubkey, value: &T) {
    let mut acc = env.ctx.svm.get_account(key).unwrap();
    let mut buf = Vec::with_capacity(acc.data.len());
    value.try_serialize(&mut buf).unwrap();
    assert!(buf.len() <= acc.data.len());
    acc.data[..buf.len()].copy_from_slice(&buf);
    env.ctx.svm.set_account(*key, acc).unwrap();
}

pub fn series_pda(symbol: &str, expiry: i64) -> Pubkey {
    pda(&[
        SERIES_SEED,
        market_pda(symbol).as_ref(),
        &expiry.to_le_bytes(),
    ])
}

/// Daily series of `symbol` expiring at `expiry`, signed by the admin.
pub fn create_series_ix(env: &Env, symbol: &str, expiry: i64) -> Instruction {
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

pub fn update_series_ix(env: &Env, symbol: &str, expiry: i64) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::UpdateSeries {
            config: pda(&[CONFIG_SEED]),
            market: market_pda(symbol),
            series: series_pda(symbol, expiry),
            perp_asset_map: addr(&a.perp_asset_map),
            global_config: addr(&a.global_config),
        }
        .to_account_metas(None),
        data: unwicked::instruction::UpdateSeries {}.data(),
    }
}

/// The canonical `refresh_nav` account set read from chain state: registered
/// markets in Config order, the distinct isolated subs (ascending), and
/// every live series in Config order. The instruction takes markets, the
/// GTI/ATB tail, the series, then the subs' trader accounts.
pub fn nav_accounts(env: &Env) -> (Vec<Pubkey>, Vec<u8>, Vec<Pubkey>) {
    let cfg: unwicked::state::Config = load_acct(env, &pda(&[CONFIG_SEED]));
    let markets: Vec<Pubkey> = cfg.markets[..cfg.market_count as usize].to_vec();
    let mut subs = vec![];
    let mut series = vec![];
    for m in &markets {
        let mk: unwicked::state::Market = load_acct(env, m);
        if mk.isolated_sub != 0 && !subs.contains(&mk.isolated_sub) {
            subs.push(mk.isolated_sub);
        }
        series.extend(
            mk.live_series
                .iter()
                .filter(|k| **k != Pubkey::default())
                .copied(),
        );
    }
    subs.sort();
    (markets, subs, series)
}

/// `refresh_nav` with an explicit account set (for tampering tests).
pub fn refresh_nav_ix_with(
    env: &Env,
    markets: &[Pubkey],
    subs: &[u8],
    series: &[Pubkey],
) -> Instruction {
    let a = &env.ctx.fixture.addresses;
    let mut accounts = unwicked::accounts::RefreshNav {
        config: pda(&[CONFIG_SEED]),
        vault: pda(&[VAULT_SEED]),
        vault_usdc: pda(&[VAULT_USDC_SEED]),
        trader_account: env.trader,
        hedger_usdc: env.hedger_usdc,
        hedger_collateral: env.hedger_collateral,
        collateral_mint: env.ctx.phoenix_collateral_mint(),
        perp_asset_map: addr(&a.perp_asset_map),
        global_config: addr(&a.global_config),
        phoenix_program: PHOENIX,
        hawkeye_program: HAWKEYE,
    }
    .to_account_metas(None);
    let ro = |k: &Pubkey| AccountMeta::new_readonly(*k, false);
    accounts.extend(markets.iter().map(ro));
    accounts.extend(
        tail_metas(&env.ctx)
            .into_iter()
            .map(|m| AccountMeta::new_readonly(m.pubkey, false)),
    );
    accounts.extend(series.iter().map(ro));
    accounts.extend(subs.iter().map(|s| ro(&trader_pda(&env.hedger, 0, *s))));
    Instruction {
        program_id: unwicked::ID,
        accounts,
        data: unwicked::instruction::RefreshNav {}.data(),
    }
}

pub fn refresh_nav_ix(env: &Env) -> Instruction {
    let (markets, subs, series) = nav_accounts(env);
    refresh_nav_ix_with(env, &markets, &subs, &series)
}

/// Associated token account of `owner` for `mint` under `token_program`.
pub fn ata_of(owner: &Pubkey, mint: &Pubkey, token_program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[owner.as_ref(), token_program.as_ref(), mint.as_ref()],
        &ATA_PROGRAM,
    )
    .0
}

pub fn create_ata_ix(
    payer: &Pubkey,
    owner: &Pubkey,
    mint: &Pubkey,
    token_program: &Pubkey,
) -> Instruction {
    Instruction {
        program_id: ATA_PROGRAM,
        accounts: vec![
            AccountMeta::new(*payer, true),
            AccountMeta::new(ata_of(owner, mint, token_program), false),
            AccountMeta::new_readonly(*owner, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new_readonly(system_program::ID, false),
            AccountMeta::new_readonly(*token_program, false),
        ],
        data: vec![1], // CreateIdempotent
    }
}

/// An underwriter: USDC account funded with `usdc`, plus a Token-2022
/// share account.
pub struct Lp {
    pub key: Pubkey,
    pub usdc: Pubkey,
    pub shares: Pubkey,
}

pub fn new_lp(env: &mut Env, owner: Pubkey, usdc: u64) -> Lp {
    let usdc_mint = env.ctx.fake_usdc_mint();
    let share_mint = pda(&[SHARE_MINT_SEED]);
    let admin = env.admin;
    let ixs = vec![
        create_ata_ix(&admin, &owner, &usdc_mint, &anchor_spl::token::ID),
        create_ata_ix(&admin, &owner, &share_mint, &anchor_spl::token_2022::ID),
    ];
    send_ok(env, ixs, "lp token accounts");
    let lp = Lp {
        key: owner,
        usdc: ata_of(&owner, &usdc_mint, &anchor_spl::token::ID),
        shares: ata_of(&owner, &share_mint, &anchor_spl::token_2022::ID),
    };
    if usdc > 0 {
        env.ctx.mint_fake_usdc_to_token_account(lp.usdc, usdc);
    }
    lp
}

pub fn deposit_ix(lp: &Lp, usdc_amount: u64, min_shares: u64) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::Deposit {
            user: lp.key,
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            vault_usdc: pda(&[VAULT_USDC_SEED]),
            share_mint: pda(&[SHARE_MINT_SEED]),
            user_usdc: lp.usdc,
            user_shares: lp.shares,
            token_program: anchor_spl::token::ID,
            token_2022_program: anchor_spl::token_2022::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::Deposit {
            usdc_amount,
            min_shares,
        }
        .data(),
    }
}

pub fn withdraw_ix(lp: &Lp, shares: u64, min_usdc: u64) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::Withdraw {
            user: lp.key,
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            vault_usdc: pda(&[VAULT_USDC_SEED]),
            share_mint: pda(&[SHARE_MINT_SEED]),
            user_usdc: lp.usdc,
            user_shares: lp.shares,
            token_program: anchor_spl::token::ID,
            token_2022_program: anchor_spl::token_2022::ID,
        }
        .to_account_metas(None),
        data: unwicked::instruction::Withdraw { shares, min_usdc }.data(),
    }
}

/// SPL Token transfer (classic program) signed by `owner`.
pub fn spl_transfer_ix(from: &Pubkey, to: &Pubkey, owner: &Pubkey, amount: u64) -> Instruction {
    let mut data = vec![3u8];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction {
        program_id: anchor_spl::token::ID,
        accounts: vec![
            AccountMeta::new(*from, false),
            AccountMeta::new(*to, false),
            AccountMeta::new_readonly(*owner, true),
        ],
        data,
    }
}

/// The transaction must fail with our error `code`.
pub fn expect_code(
    r: Result<TransactionMetadata, FailedTransactionMetadata>,
    code: unwicked::errors::UnwickedError,
) {
    let want = custom(6000 + code as u32);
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

/// Overwrite the balance of an SPL token account (tests only).
pub fn set_token_amount(env: &mut Env, account: &Pubkey, amount: u64) {
    let mut acc = env.ctx.svm.get_account(account).unwrap();
    acc.data[64..72].copy_from_slice(&amount.to_le_bytes());
    env.ctx.svm.set_account(*account, acc).unwrap();
}

/// `update_market` with the market's current knobs, changed by `edit`.
pub fn update_market_ix(
    env: &Env,
    symbol: &str,
    edit: impl FnOnce(&mut UpdateMarketArgs),
) -> Instruction {
    let m: unwicked::state::Market = load_acct(env, &market_pda(symbol));
    let mut args = UpdateMarketArgs {
        isolated_sub: m.isolated_sub,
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
    edit(&mut args);
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::UpdateMarket {
            admin: env.admin,
            config: pda(&[CONFIG_SEED]),
            market: market_pda(symbol),
        }
        .to_account_metas(None),
        data: unwicked::instruction::UpdateMarket { args }.data(),
    }
}

pub fn set_paused_ix(env: &Env, paused: bool) -> Instruction {
    Instruction {
        program_id: unwicked::ID,
        accounts: unwicked::accounts::SetPaused {
            admin: env.admin,
            config: pda(&[CONFIG_SEED]),
        }
        .to_account_metas(None),
        data: unwicked::instruction::SetPaused { paused }.data(),
    }
}

/// Token-2022 `Burn` of `amount` from `account`, signed by its owner.
pub fn token2022_burn_ix(
    account: &Pubkey,
    mint: &Pubkey,
    owner: &Pubkey,
    amount: u64,
) -> Instruction {
    let mut data = vec![8u8];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction {
        program_id: anchor_spl::token_2022::ID,
        accounts: vec![
            AccountMeta::new(*account, false),
            AccountMeta::new(*mint, false),
            AccountMeta::new_readonly(*owner, true),
        ],
        data,
    }
}

/// Share supply of the vault's Token-2022 share mint.
pub fn share_supply(env: &Env) -> u64 {
    let d = env.ctx.account_data(&pda(&[SHARE_MINT_SEED]));
    u64::from_le_bytes(d[36..44].try_into().unwrap())
}
