# Challenge checklist

Solana Foundation, Perps and Prediction Markets. The judges' question: could this be a real product that people will actually use? Each judging line below points to the evidence.

Where it stands: live on Solana devnet with test USDC (marks relayed from Phoenix mainnet by our keeper, vault not hedged there); the Phoenix hedge proven in tests against Phoenix's mainnet binaries; the mainnet build ready, not deployed. See [README](README.md#status). Nothing here claims a live mainnet hedge, real money or users.

## Real user and problem

| Point | Evidence |
| --- | --- |
| The user: a retail trader who uses leverage on crypto, stocks, gold, oil or FX and gets liquidated by moves that reverse. | [README](README.md) opening; [JUDGES.md](JUDGES.md) step 1 |
| The problem is common: 28.7% of 10x weekly perp longs on BTC, ETH and SOL were liquidated, and 55.3% of those closed the week above the liquidation price. | README numbers block, rendered from `backtest/results/headline.json` by `pnpm render:numbers` (MODELED, method in `backtest/README.md`) |
| The price of the fix is shown up front: a week of protection costs 0.8% / 1.5% of margin at 5x (long / short) and 8.0% / 10.2% at 10x. | Same table; the trade screen shows the fee before signing; `quoteBuy` in `packages/sdk/README.md` |
| The other side of the trade has a business: underwriters earn the spread and fees while the vault hedges itself on the mainnet build (the devnet vault is not hedged). | Underwriter row of the README table (MODELED); vault code `programs/unwicked/src/ix/vault.rs` |
| We say where it does not help: no mean-PnL edge over a perp at 10x and up or for shorts. | [CLAIMS.md](CLAIMS.md), "Honest limits" |

## Working end-to-end demo

| Point | Evidence |
| --- | --- |
| A judge can place a real devnet trade with no wallet (test USDC). | https://unwicked.vercel.app, "Try it live"; example [55ukZXSC..GGCm](https://explorer.solana.com/tx/55ukZXSCXR5RHSxSRDcLHhdECG8ZFLULEEWSjamN6muEaDP5Gob6sWSQk1DDePDip6tYyZCWcVAuUUCNGLCEGGCm?cluster=devnet) |
| A judge can see the program refuse a bad trade, on-chain, with a coded reason. | "see a refusal"; example [4yu4kxdV..94wy](https://explorer.solana.com/tx/4yu4kxdVCFbXvZwDpnMADZsCnRPi31jHDpiHT3yZmHsxUTBQxzDJ3cDM7Rre1CPTupZHC9jsKVX16A4gnspR94wy?cluster=devnet) (`LeverageOutOfBounds`, 6006) |
| Buy, settle and redeem have run on devnet, on one position. No hedge on devnet, see below. | Buy [`55ukZXSC…`](https://explorer.solana.com/tx/55ukZXSCXR5RHSxSRDcLHhdECG8ZFLULEEWSjamN6muEaDP5Gob6sWSQk1DDePDip6tYyZCWcVAuUUCNGLCEGGCm?cluster=devnet), settlement [`4Z3MiS7d…`](https://explorer.solana.com/tx/4Z3MiS7dZGNhhDsFsjkwF2J4R6ksDkKJinnB2yqogtxsCm8SAVWAyw6J5VpbkCZNhoRCJoB7SkyYM9mkapWkAXiB?cluster=devnet), redeem [`3kvbVT2w…`](https://explorer.solana.com/tx/3kvbVT2wqhXnj8MSZVkRba5GrXP2HyMwNQJkUiVsgjtijhHA8EYg7stVbmujQqhb5ydKnfcSW7n2XSWxAK3Pyz8E?cluster=devnet); feed at https://unwicked.vercel.app/proof |
| The same lifecycle, with the hedge, runs locally against Phoenix's mainnet programs. | `cargo test -p unwicked --features localnet-debug --test settle` (`full_lifecycle_settles_and_pays`) and `--test hedge` (`buy_update_hedge_matches_target`), after the test build |
| The devnet lifecycle on mirror marks runs locally on the v3 binary. | `cargo test -p unwicked --features devnet --test devnet` (`full_lifecycle_on_mirror_marks`), after `anchor build -- --features devnet` |
| The deployed program is this code. | Devnet executable hash `af35f04055abe318fd2661abf8fe29b039c3efcc87cb6b5d6ea59876b52e6ffc`, deploy `3tGWP56oFpZk2oteZ1VRhJ4F19HtDnjBaAGFJS3PCtpeY6dZ7VQf1ZMRQga5A1fuPyAbhpBSCQebaL3KC9bauzPV`, `solana-verify get-program-hash`; `pnpm verify:devnet` (158 PASS, 0 FAIL on 6 Dec 2026, launch amounts proven from their recorded transactions) |
| The mainnet build is ready. | SBPF v0, executable hash `394616601db30a39aba6572e76bd69a8cd4002a5004d21bfe19509a3261f437d`, `deployments/mainnet.json`, [DEPLOY.md](DEPLOY.md); `pnpm register:hedger` and `pnpm init:mainnet` dry runs. Not deployed. |
| Video walkthrough. | Pitch (2:45): https://youtu.be/nXPpzIdxbRY · Code walkthrough (4:41): https://youtu.be/SrJ6Llrsom4 |

## A reason it belongs on Solana

| Point | Evidence |
| --- | --- |
| The hedge is an instruction of the same program: read deltas, read the Phoenix position, CPI order signed by a PDA, read again, store. No operator wallet. Proven in LiteSVM against Phoenix's mainnet binaries; not run live (no Phoenix on devnet, not deployed on mainnet). | `programs/unwicked/src/ix/hedge.rs`, `programs/unwicked/src/phoenix/cpi.rs`; tests in `programs/unwicked/tests/hedge.rs` and `phoenix_cpi.rs`; hedger PDA `FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6A` |
| Positions are Token-2022 tokens with on-chain metadata, visible in wallets and transferable. | `programs/unwicked/src/ix/mint.rs`; test `position_mint_metadata` (series); devnet mint `FPnZJK8nEijfdaN8ufG5Ed9nG8UWhAVbGBHUbnuPBfSr` |
| Option pricing runs on-chain within compute limits: with the program built at opt-level "z": a buy ~134k CU (new position account), a close ~110k, a hedge ~137k with 4 live series, a 16-slot cache update (update_series) ~666k to 711k (about 40k to 44k per used slot), NAV over 24 live series (refresh_nav) ~170k, finalize with 16 samples ~67k. The keeper and SDK size every compute limit from these with at least 30% headroom (update_series: 30k fixed + 58k per used slot). | Printed by the trade, hedge and vault suites with `-- --nocapture` |
| Settlement samples a fast-moving mark fairly: one sample per 20 s bucket, only in its first 5 s, which needs blocks every few hundred milliseconds. | `programs/unwicked/src/ix/settle.rs`; settle suite |
| A roll (close or redeem, then buy) is one atomic transaction. | `rollTx` in `packages/sdk/src/tx.ts` |

## Quality of execution

| Point | Evidence |
| --- | --- |
| 841 automated tests: 93 program unit (the devnet-feature run, 103, is a superset and not added), 109 LiteSVM integration against Phoenix's programs, 17 devnet-build LiteSVM, 140 SDK, 49 widget, 224 keeper, 130 scripts, 69 web Playwright, 10 backtest. The 3 compute-unit probes in `tests/bench_math.rs` are separate and not counted. | Commands in [JUDGES.md](JUDGES.md) step 6 |
| Integer math checked against an f64 reference: ln relative error 6.4e-12, cdf absolute error 7.2e-13, Black-Scholes price error 1.5e-12 of spot. | `cargo test -p unwicked --lib -- --nocapture` (`ln_matches_f64`, `cdf_matches_f64`, `accuracy_vs_f64`) |
| The SDK matches the program bit for bit on 983 shared vectors; the backtest's float port matches its 303 Black-Scholes vectors to 1e-5. | `pnpm --filter @unwicked/sdk test`; `python -I -m pytest backtest`; `programs/unwicked/tests/vectors/` |
| Every refusal has its own code and a test that asserts it. | `programs/unwicked/src/errors.rs`; refusal table in [JUDGES.md](JUDGES.md) |
| Attack cases are tested: vault share inflation, dust lockout, hedge stacking in one slot, collateral leaving the vault, foreign Phoenix accounts, settlement cherry-picking. | Tests `inflation_attack_unprofitable`, `dust_holder_cannot_lock_deposits` (vault); `second_hedge_in_same_slot_refused`, `move_collateral_cannot_leave_vault` (hedge); `refuses_foreign_trader_index_accounts`, `refuses_fake_perp_asset_map` (phoenix_cpi); `one_sample_per_bucket`, `late_sample_requires_keeper` (settle) |
| Every public claim is tiered and every limit written down, including the one extra trust on devnet (the mark relayer, bounded on-chain by `post_marks`). | [CLAIMS.md](CLAIMS.md), [MOCKS.md](MOCKS.md) |

## Organiser's line: "Perpetuals: ... margin and risk engines, liquidations"

| Point | Evidence |
| --- | --- |
| Margin: the trader's margin is the option's intrinsic value at entry, paid in full with the fee; there are no margin calls. | `check_leverage`, `model_and_intrinsic` in `programs/unwicked/src/math/quote.rs`; `quoteBuy` in the SDK |
| Risk engine, per trade, in this order: not paused, series open, outside the sale cutoff, fresh mark, fresh risk parameters, strike on the grid, leverage bounds, minimum size, a strike slot, the market's open-notional cap, a fresh NAV and the vault stress cap, your slippage limit. | Module doc of `programs/unwicked/src/ix/trade.rs`; test `buy_refusal_order_around_the_mark_read` (trade) |
| Risk engine, per vault: NAV from Phoenix equity (none on devnet) and live series caches; stress loss under each market's price gap with the hedge held fixed; withdrawals and sales capped by it. | `programs/unwicked/src/ix/vault.rs`, `programs/unwicked/src/ix/cache.rs`; vault suite |
| Risk engine, hedge (mainnet build; off on devnet): delta hedge on Phoenix perps with collateral managed between the vault and Phoenix in a target band of margin usage. | `programs/unwicked/src/ix/hedge.rs`, `programs/unwicked/src/ix/collateral.rs`; keeper `move_collateral` job in `services/keeper/README.md` |
| Liquidations: the trader can't be liquidated; there is no liquidation instruction. Liquidation risk moves to the vault, which prices it as an option (and, on the mainnet build, hedges it), and Phoenix liquidations of the hedge are re-read on-chain with `sync_hedge`. | `programs/unwicked/src/lib.rs` (instruction list); `sync_hedge_records_position` (hedge); [CLAIMS.md](CLAIMS.md) #1 |
