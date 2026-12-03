#![cfg(feature = "localnet-debug")]
//! Compute-unit probe for the fixed-point math (one "pricing bundle" =
//! ln + sqrt + 2x norm_cdf). Needs the SBF build with the debug instruction:
//!   anchor build --tools-version v1.52 --arch v0 -- --features localnet-debug
//! then: cargo test -p unwicked --features localnet-debug --test bench_math -- --ignored --nocapture
//! Ignored by default because it needs that prebuilt .so.
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::InstructionData;
use litesvm::LiteSVM;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

const FP: i128 = 1_000_000_000_000;
const BUDGET_PER_BUNDLE: u64 = 15_000;

fn bundle_cu(svm: &mut LiteSVM, payer: &Keypair, x: i128) -> u64 {
    let data = unwicked::instruction::BenchMath { x }.data();
    let ix = Instruction { program_id: unwicked::ID, accounts: vec![], data };
    svm.expire_blockhash();
    let tx = Transaction::new(
        &[payer],
        Message::new(&[ix], Some(&payer.pubkey())),
        svm.latest_blockhash(),
    );
    match svm.send_transaction(tx) {
        Ok(meta) => meta.compute_units_consumed,
        Err(e) => panic!("bench_math failed: {:?}", e.err),
    }
}

#[test]
#[ignore = "needs target/deploy/unwicked.so built with --features localnet-debug"]
fn bench_math_cu() {
    let so = concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/deploy/unwicked.so");
    let mut svm = LiteSVM::new();
    svm.add_program_from_file(unwicked::ID, so).expect("build the .so first");
    let payer = Keypair::new();
    svm.airdrop(&payer.pubkey(), 10_000_000_000).unwrap();

    let mut worst = 0;
    for x in [FP / 100, FP / 2, FP, 3 * FP / 2, 2 * FP, 5 * FP, 30 * FP, 1000 * FP, 123_456 * FP] {
        let cu = bundle_cu(&mut svm, &payer, x);
        println!("bundle x={x}: {cu} CU");
        worst = worst.max(cu);
    }
    println!("worst bundle: {worst} CU (budget {BUDGET_PER_BUNDLE}); 64 bundles = {}", worst * 64);
    assert!(worst <= BUDGET_PER_BUNDLE, "bundle too expensive: {worst} CU");
}

#[test]
#[ignore = "needs target/deploy/unwicked.so built with --features localnet-debug"]
fn bench_math_parts() {
    let so = concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/deploy/unwicked.so");
    let mut svm = LiteSVM::new();
    svm.add_program_from_file(unwicked::ID, so).expect("build the .so first");
    let payer = Keypair::new();
    svm.airdrop(&payer.pubkey(), 10_000_000_000).unwrap();
    for (name, which) in [("empty", 0u8), ("ln", 1), ("sqrt", 2), ("cdf", 3), ("exp", 4)] {
        let mut worst = 0;
        for x in [FP / 100, FP / 2, FP, 3 * FP / 2, 5 * FP, 30 * FP] {
            let data = unwicked::instruction::BenchMathPart { x, which }.data();
            let ix = Instruction { program_id: unwicked::ID, accounts: vec![], data };
            svm.expire_blockhash();
            let tx = Transaction::new(
                &[&payer],
                Message::new(&[ix], Some(&payer.pubkey())),
                svm.latest_blockhash(),
            );
            let cu = svm.send_transaction(tx).map(|m| m.compute_units_consumed).unwrap_or(0);
            worst = worst.max(cu);
        }
        println!("part {name}: worst {worst} CU");
    }
}
