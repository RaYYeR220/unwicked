# Claims

Every public claim about Unwicked, and how to check it. Each one carries a tier:

- **REPRODUCIBLE**: run the command or read the file and you get the same answer.
- **VERIFIED-LIVE**: visible on **Solana devnet** at the link or by `pnpm verify:devnet`. Nothing is claimed live on mainnet.
- **MODELED**: from the historical backtest in `backtest/`. A simulation on past prices, not live trading.
- **NOT-CLAIMED**: something we deliberately do not say. Listed at the end.

Where things stand: the program is live on devnet with test USDC, its marks relayed from Phoenix mainnet by our keeper, and its vault not hedged ([README](README.md#status)). The Phoenix hedge is REPRODUCIBLE in tests against Phoenix's mainnet binaries; it has never run live. The mainnet build is ready and not deployed. VERIFIED-LIVE is used only where a live transaction or endpoint exists today: the deploy, the init signatures, the demo buy, the demo refusal, the mark relay, the faucet endpoint and `pnpm verify:devnet`. The first daily series settles at 21:00 UTC on 6 Dec 2026; settlement and redeem rows are marked pending until then.

Test commands below assume the setup in the [README](README.md#run-locally). The LiteSVM suites (`--test <suite>`) need the test build: `anchor build --tools-version v1.52 --arch v0 -- --features localnet-debug`, then `cargo test -p unwicked --features localnet-debug --test <suite>`.

## The position

| # | Claim | Tier | Evidence |
| --- | --- | --- | --- |
| 1 | Nothing closes a position early. There is no liquidation instruction; only the holder's signature can burn position tokens (`close`, `redeem`). | REPRODUCIBLE | Full instruction list in `programs/unwicked/src/lib.rs`. `Close` and `Redeem` take `holder: Signer` and burn with the holder as authority (`src/ix/trade.rs`, `src/ix/settle.rs`). |
| 2 | Position tokens have no freeze authority and no permanent delegate. | REPRODUCIBLE | `InitPositionMint` in `src/ix/mint.rs`: mint authority = series PDA, metadata pointer only. |
| 3 | The most you can lose is what you paid: margin plus fee, charged once at the buy, never more than the `max_cost_usdc` you sign. | REPRODUCIBLE | Check 12 in the `src/ix/trade.rs` module doc. Test `slippage_bound_is_exact` (trade). |
| 4 | PnL is linear above the floor (long) or below the ceiling (short). Payout = `floor(qty * max(0, S - K) / 1e14)` for a long, `K - S` for a short. | REPRODUCIBLE | `payoff_usdc` in `src/math/quote.rs`; 60 payoff vectors in `programs/unwicked/tests/vectors/bs.json`; tests `full_lifecycle_settles_and_pays`, `short_side_settles` (settle). |
| 5 | Leverage 2x to 20x. 20x on daily series only; weekly, weekend and event series cap at 10x. | REPRODUCIBLE | `check_leverage` (`src/math/quote.rs`), `max_leverage` (`src/ix/trade.rs`); tests `daily_series_allows_20x`, `weekly_series_caps_leverage_at_10x` (trade). |
| 6 | Per-market leverage caps and the ten markets as registered on devnet (limits as in `DEPLOY.md`, open notional $50,000 per market). | VERIFIED-LIVE | Market accounts in the [README](README.md#deployed-addresses); `pnpm verify:devnet` checks each market's parameters against the launch table; init signatures in `deployments/devnet.json`. |
| 7 | Position tokens are Token-2022 with on-chain metadata (name such as `SOL ↑ floor 135.00 · 05 Dec 21:00 UTC`, symbol `UW-SOL`). | REPRODUCIBLE / VERIFIED-LIVE | `src/ix/mint.rs` (`position_name`, test `names`); test `position_mint_metadata` (series). Live devnet mint (the demo buy): `FPnZJK8nEijfdaN8ufG5Ed9nG8UWhAVbGBHUbnuPBfSr`. |
| 8 | Our switches don't block exits from an open or a settled series: `close` works while paused and with stale risk parameters (at a doubled spread); `redeem` works while paused and with a stale mark; `withdraw` works while paused. (A pause does hold up the settlement of an expired series; see Honest limits.) | REPRODUCIBLE | Tests `close_allowed_when_paused`, `params_stale_close_still_works_with_wider_spread` (trade); `redeem_allowed_when_paused`, `mark_stale_does_not_block_redeem` (settle); `deposit_refused_when_paused_withdraw_allowed` (vault). |
| 9 | Roll is one transaction: close or redeem the old position and buy the next. | REPRODUCIBLE | `rollTx` in `packages/sdk/src/tx.ts`; `pnpm --filter @unwicked/sdk test`. |

## Pricing

| # | Claim | Tier | Evidence |
| --- | --- | --- | --- |
| 10 | Prices are computed on-chain: Black-Scholes (zero rates) in integer fixed point at 1e12, no floats, on a smile `sigma = sigma_atm + skew * abs(ln(K/S))`, plus event variance when a scheduled event falls before expiry. | REPRODUCIBLE | `src/math/fixed.rs`, `src/math/bs.rs` (exact recipe in the module doc). `cargo test -p unwicked --lib`: ln, exp, sqrt and cdf against an f64 reference, put-call parity, monotonicity in K and variance, price bounds, delta sign. |
| 11 | Fee = time value + spread on the time value (20% by default, at most 50%) + min fee on notional (5 bps by default, at most 1%) + expected funding at the current rate. Every rounding favours the vault. | REPRODUCIBLE | `ask_usdc`, `bid_usdc`, `funding_addon_usdc` in `src/math/quote.rs`; `DEFAULT_SPREAD_BPS`, `MAX_SPREAD_BPS`, `MIN_FEE_BPS`, `MAX_MIN_FEE_BPS` in `src/constants.rs`; tests `ask_ge_model_ge_bid` (lib), `dust_orders_refused_and_rounding_favours_vault` (trade). |
| 12 | The SDK quote is the on-chain price to the micro-USDC for the same inputs (mark, time, parameters); the `max_cost_usdc` you sign bounds any difference if the mark moves before the transaction lands. | REPRODUCIBLE | `pnpm --filter @unwicked/sdk test` replays `programs/unwicked/tests/vectors/math.json` (341 cases) and `bs.json` (642 cases) and requires an exact match. The program's unit tests generate these files and replay `bs.json` (`replay_vectors`). |
| 13 | The backtest prices with the same formula, as a float port. | REPRODUCIBLE | `python -I -m pytest backtest`: `test_vectors.py` checks `backtest/pricing.py` against the 303 Black-Scholes cases in `bs.json` to 1e-5 relative. |
| 14 | A buy fits comfortably in a transaction (program built with opt-level "z"): ~134k compute units when it creates the position account, close ~110k; the builders request 400k. | REPRODUCIBLE | Printed by `buy_pays_the_ask_and_mints_tokens` and `buy_then_close_round_trip` (trade) with `-- --nocapture`. |

## Vault and risk

| # | Claim | Tier | Evidence |
| --- | --- | --- | --- |
| 15 | NAV = idle vault USDC + the hedger's Phoenix equity + funds in transit - live series liabilities (at model mid) - pending payouts. On devnet there is no Phoenix equity: NAV = idle vault USDC - liabilities - pending payouts. | REPRODUCIBLE | `src/ix/vault.rs` module doc and `nav_usdc`; tests `deposit_withdraw_at_nav`, `nav_counts_hedger_token_balances` (vault), `nav_has_no_phoenix_and_strict_accounts` (devnet). |
| 16 | A sale is refused if the vault's worst-case loss under each market's price gap (hedge held fixed) would exceed the stress cap (30% of NAV by default); withdrawals face the same cap. | REPRODUCIBLE | Check 11 in `src/ix/trade.rs`; `market_stress_loss` in `src/ix/vault.rs`; tests `consecutive_buys_accumulate_stress` (trade), `withdraw_refused_when_stress_cap_binds` (vault). |
| 17 | Every refusal is a named error code (26 codes, 6000 to 6025; the devnet build appends 6026 `HedgingUnavailable`), and the tests assert the exact code. | REPRODUCIBLE / VERIFIED-LIVE | `src/errors.rs`; refusal order pinned by `buy_refusal_order_around_the_mark_read` (trade). Live devnet refusal, 21x tried: `4yu4kxdVCFbXvZwDpnMADZsCnRPi31jHDpiHT3yZmHsxUTBQxzDJ3cDM7Rre1CPTupZHC9jsKVX16A4gnspR94wy` (6006 `LeverageOutOfBounds`). Scoreboard: https://unwicked.vercel.app/proof. |
| 18 | Shares can't be inflated by a first depositor, and a dust holder can't lock deposits. | REPRODUCIBLE | Virtual offset in `deposit_shares` (`src/ix/vault.rs`); tests `inflation_attack_unprofitable`, `dust_holder_cannot_lock_deposits` (vault). |
| 19 | Risk parameters are bounded on-chain: sigma inside the market's [min, max], at most a 25% change per update for sigma and both skews, skew at most 1.5, funding at most 500 ppm per hour. Parameters older than 3 h stop new sales and double the spread on early closes; they block nothing else. | REPRODUCIBLE | `src/ix/risk.rs`, `src/constants.rs`; tests `risk_params_bounds`, `risk_params_step`, `risk_params_skew_and_funding`, `spread_cap_is_5000_bps` (admin). |
| 20 | Only the program's upgrade authority could initialise the config. | REPRODUCIBLE | `InitConfig` in `src/ix/admin.rs`; test `init_config_requires_upgrade_authority` (admin). |

## Hedging

Mainnet build, proven in LiteSVM against Phoenix's mainnet programs. **None of this has run live**: Phoenix has no devnet and the program is not deployed on mainnet.

| # | Claim | Tier | Evidence |
| --- | --- | --- | --- |
| 21 | The vault can hedge its net delta on Phoenix perps by CPI from our program, signed by the hedger PDA `FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6A`. No operator wallet holds the hedge. | REPRODUCIBLE | `src/ix/hedge.rs`, `src/phoenix/cpi.rs`; tests `buy_update_hedge_matches_target`, `isolated_sub_hedge` (hedge), `pda_hedger_sells_and_withdraws` (phoenix_cpi) in `programs/unwicked/tests/hedge.rs` and `phoenix_cpi.rs`. |
| 22 | One hedge order per market per slot, at most 1% past the mark (0.3% by default), sent only when the gap to the target is worth more than the market's band, and at most the market's step size per order. | REPRODUCIBLE | `MAX_SLIPPAGE_BPS`, `DEFAULT_SLIPPAGE_BPS` in `src/constants.rs`; tests `second_hedge_in_same_slot_refused`, `hedge_band_respected` (hedge), `slippage_cap_is_100_bps` (admin). |
| 23 | Collateral only moves between the vault's USDC account and the hedger's own accounts; no key can send it anywhere else. | REPRODUCIBLE | `src/ix/collateral.rs` module doc; tests `move_collateral_cannot_leave_vault`, `only_keeper_moves_collateral` (hedge), `collateral_moves_only_through_hedger_token_accounts` (phoenix_cpi). |
| 24 | A hedge costs ~137k compute units with 4 live series (opt-level "z"); the builders request 1M. | REPRODUCIBLE | Printed by `buy_update_hedge_matches_target` and `hedge_cu_four_live_series` (hedge) with `-- --nocapture`. |
| 24a | On devnet the vault is not hedged: `init_hedger`, `hedge`, `sync_hedge`, `move_collateral`, `sweep_collateral` and the Phoenix debug instructions fail with `HedgingUnavailable` (6026). | REPRODUCIBLE | Test `hedging_fails_closed` (`programs/unwicked/tests/devnet.rs`). The keeper's hedge, sync, collateral and sweep jobs are off on devnet and listed so in `/health`. |

## Settlement

| # | Claim | Tier | Evidence |
| --- | --- | --- | --- |
| 25 | Settlement price = mean of at least 3 Phoenix mark samples (on devnet: of the mirrored Phoenix mark, with the mirror's devnet posted slot as the sample's slot), one per 20 s bucket, each in the bucket's first 5 s and on a newer print than the last, within 300 s after expiry. | REPRODUCIBLE / VERIFIED-LIVE | `src/ix/settle.rs`; tests `settlement_averages_samples`, `one_sample_per_bucket`, `sample_outside_accept_window_refused`, `sample_needs_newer_mark_slot`, `no_settlement_with_two_samples` (settle). Live on devnet: the BTC daily series of 6 Dec 2026 settled on sampled mirror marks, [`4Z3MiS7d…`](https://explorer.solana.com/tx/4Z3MiS7dZGNhhDsFsjkwF2J4R6ksDkKJinnB2yqogtxsCm8SAVWAyw6J5VpbkCZNhoRCJoB7SkyYM9mkapWkAXiB?cluster=devnet). Devnet build: `full_lifecycle_on_mirror_marks` (devnet). |
| 26 | Redeem pays `floor(payoff)` and never more than the series' reserved payouts. | REPRODUCIBLE / VERIFIED-LIVE | `src/ix/settle.rs`; tests `full_lifecycle_settles_and_pays`, `redeem_waits_for_liquidity_without_burning` (settle). Live on devnet: the demo position from that series redeemed, [`3kvbVT2w…`](https://explorer.solana.com/tx/3kvbVT2wqhXnj8MSZVkRba5GrXP2HyMwNQJkUiVsgjtijhHA8EYg7stVbmujQqhb5ydKnfcSW7n2XSWxAK3Pyz8E?cluster=devnet). |

## Mark mirror (devnet)

The only trust added on devnet. Phoenix marks are read from Phoenix's mainnet PerpAssetMap by our keeper and written into the `MarkMirror` account by `post_marks`.

| # | Claim | Tier | Evidence |
| --- | --- | --- | --- |
| 26a | Only the recorded relayer can post marks; only the admin can create the mirror or change the relayer. Posting is allowed while paused (exits need fresh marks). | REPRODUCIBLE | Tests `mirror_init_and_relayer_are_admin_only`, `init_mark_mirror_refuses_a_non_admin`, `post_marks_only_by_the_relayer`, `post_marks_allowed_while_paused` (devnet). |
| 26b | A post cannot rewrite the mark freely: the mainnet source slot must strictly advance; while the stored mark is under 150 devnet slots old a post moves it at most 10%; one post per market per slot; at most 12 markets; tick size, decimals, symbol and market account are fixed when the entry is created. | REPRODUCIBLE | `src/ix/mirror.rs`; tests `post_marks_source_slot_moves_forward`, `post_marks_step_bound_fresh_then_free`, `post_marks_one_per_entry_per_slot`, `post_marks_caps_at_twelve_assets`, `post_marks_static_fields_are_fixed` (devnet). |
| 26c | Fail closed: the mark window (50 slots) sits inside the 150-slot step window, a stale mirror stops buys and early closes (as a stale Phoenix mark does on mainnet) while finalize and redeem need no mark, and the relay skips any Phoenix mark older than 150 mainnet slots. | REPRODUCIBLE | Tests `mark_window_within_the_step_window`, `stale_mirror_blocks_buys_not_exits`, `mark_reads_pin_the_mirror` (devnet); relay selection tests in the keeper and SDK suites. |
| 26d | The mirror on devnet matches the Phoenix entries it mirrors, is owned by the program, and is being written by the keeper while the relay is up. | VERIFIED-LIVE | `pnpm verify:devnet` (10 entries, each matched to its market's tick size and lot decimals, each mark posted inside the 50-slot window); `https://136-115-247-9.sslip.io/health` (relay per market). |

## Deployment and demo

| # | Claim | Tier | Evidence |
| --- | --- | --- | --- |
| 27 | The program at `uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG` on devnet is the devnet build of this repo. | VERIFIED-LIVE | Deploy `3tGWP56oFpZk2oteZ1VRhJ4F19HtDnjBaAGFJS3PCtpeY6dZ7VQf1ZMRQga5A1fuPyAbhpBSCQebaL3KC9bauzPV`; executable hash `af35f04055abe318fd2661abf8fe29b039c3efcc87cb6b5d6ea59876b52e6ffc` (`solana-verify get-program-hash -u https://api.devnet.solana.com <program>`, and `pnpm verify:devnet`). |
| 28 | "Try it live" places a real devnet trade with test USDC. | VERIFIED-LIVE | https://unwicked.vercel.app; example buy `55ukZXSCXR5RHSxSRDcLHhdECG8ZFLULEEWSjamN6muEaDP5Gob6sWSQk1DDePDip6tYyZCWcVAuUUCNGLCEGGCm` (BTC long 10x, $15 margin, daily series `3A3QP3yMUiH1U8tFGbJZJxy3pqy939f3f4nmvsM3VuKB`). |
| 29 | Buy, settle and redeem have run on devnet, on one position. | VERIFIED-LIVE | Buy [`55ukZXSC…`](https://explorer.solana.com/tx/55ukZXSCXR5RHSxSRDcLHhdECG8ZFLULEEWSjamN6muEaDP5Gob6sWSQk1DDePDip6tYyZCWcVAuUUCNGLCEGGCm?cluster=devnet) (BTC long 10x, daily series of 6 Dec 2026), settlement [`4Z3MiS7d…`](https://explorer.solana.com/tx/4Z3MiS7dZGNhhDsFsjkwF2J4R6ksDkKJinnB2yqogtxsCm8SAVWAyw6J5VpbkCZNhoRCJoB7SkyYM9mkapWkAXiB?cluster=devnet), redeem [`3kvbVT2w…`](https://explorer.solana.com/tx/3kvbVT2wqhXnj8MSZVkRba5GrXP2HyMwNQJkUiVsgjtijhHA8EYg7stVbmujQqhb5ydKnfcSW7n2XSWxAK3Pyz8E?cluster=devnet). The lifecycle with real hedges runs in tests (claims 21 to 24). |
| 29a | Devnet is initialised as recorded: ten markets, a 100,000 test USDC vault seed, keeper, risk authority, mirror and lookup table. | VERIFIED-LIVE | `pnpm verify:devnet`: 158 PASS, 0 FAIL on 6 Dec 2026 with the demo trading, including that every recorded signature exists and succeeded, and that the recorded seed deposit and demo funding moved exactly 100,000 and 1,000 test USDC (the live balances, which trades move, are printed as INFO). |
| 29b | The mainnet build is ready: SBPF v0, executable hash `394616601db30a39aba6572e76bd69a8cd4002a5004d21bfe19509a3261f437d`, deploy and init scripts that default to a dry run. | REPRODUCIBLE | `pnpm build:program` then `solana-verify get-executable-hash target/deploy/unwicked.so`; `deployments/mainnet.json`; `pnpm register:hedger` and `pnpm init:mainnet` (no `--send`); [DEPLOY.md](DEPLOY.md). |
| 29c | The Phoenix CPI hedge works against Phoenix's mainnet binaries (exchange, Ember, Hawkeye). | REPRODUCIBLE | `programs/unwicked/tests/hedge.rs`, `programs/unwicked/tests/phoenix_cpi.rs` (claims 21 to 24). |

## Backtest

All MODELED, from `backtest/` (BTC, ETH, SOL hourly, 2023 to Nov 2026). Rendered into the README by `pnpm render:numbers` from `backtest/results/*.json`; method in [backtest/README.md](backtest/README.md).

| # | Claim | Tier | Evidence |
| --- | --- | --- | --- |
| 30 | 28.7% of 10x weekly perp longs were liquidated, and 55.3% of those closed the week above the liquidation price. | MODELED | `backtest/results/headline.json`, `crypto_pooled.L10_long.perp.*`. |
| 31 | A week of protection costs 0.8% / 1.5% of margin at 5x (long / short), 8.0% / 10.2% at 10x, 37.7% / 41.1% at 20x. | MODELED | `headline.json`, `*.unwicked.mean_fee_over_intrinsic_pct_of_margin`. |
| 32 | An underwriter selling this protection and hedging hourly made +$193,221 on 2025-26 entries, 95% annualised on capital at risk, max drawdown -$25,905, 71% positive weeks. | MODELED | `backtest/results/underwriter.json`. Spread chosen on 2023-24 only; capital at risk uses hindsight; no funding. |

## Not claimed

- **A live mainnet hedge.** The hedge has only run in tests. Nothing is deployed on mainnet.
- **Real money.** Devnet uses test USDC with no value; no mainnet funds have been at risk.
- **Users.** No one outside our own testing is claimed to use it.
- **A hedged vault on devnet.** The devnet vault holds no Phoenix position.
- **Cheaper or better on average than a perp.** It isn't at 10x and above, nor for shorts (numbers below).
- **A smaller worst case than a perp.** The opposite: you can lose margin plus fee.
- **A live underwriter return.** The vault return above is a backtest.
- **An audit.** The program has not been audited.
- **A decentralised price feed.** Marks come from Phoenix; on devnet they are relayed by our keeper (bounded on-chain, see Honest limits); volatility, skew and funding come from one risk-oracle key, bounded on-chain.
- **An immutable program.** Until the upgrade authority is revoked, it can replace the program. Status on devnet: held by the deployer key `4jT49J3RBwYCAQCCaLPDLZGW7xt21CiaY83giuvfuFgT`, not revoked. Mainnet: not deployed.
- **Payouts beyond the vault.** Payouts are owed by the vault and are only as good as its NAV and its hedge.
- **Uptime.** Sales stop when the Phoenix mark, the risk parameters, the series caches or the NAV are stale, and when the stress or notional caps bind.
- **Instant liquidity for every exit.** A close or redeem can wait for collateral to come back from Phoenix (see below).
- **A settlement no one can influence.** Bounded, not eliminated (see below).
- **20x on weekly or longer horizons.** Not offered.

## Honest limits

**Returns.** In the backtest (pooled crypto, % of margin, Unwicked vs perp; `backtest/results/by_market.json`, `pooled_crypto.*.mean_pnl_pct_of_margin`) mean PnL is: 5x long +3.2 vs +2.4 (Unwicked ahead), 5x short -3.9 vs -3.2, 10x long +3.7 vs +4.3, 10x short -8.4 vs -3.5, 20x long +0.6 vs +6.2, 20x short -19.2 vs -2.1. So no mean-PnL edge over a plain perp at 10x and above or for shorts; only 5x long is slightly ahead. The case for the product is surviving the wick, not a lower average cost.

**Tail loss.** The p95 loss can exceed a perp's because the full outlay can be lost: 109% vs 80% of margin at 10x long, 163% vs 76% at 20x long (`backtest/results/headline.json`, `crypto_pooled.*.p95_loss_pct_of_margin`).

**Trust in the relayer (devnet).** On devnet the mark is what our keeper posted from Phoenix's mainnet PerpAssetMap. On-chain bounds limit it: relayer key only, the mainnet source slot must strictly advance, at most 10% per post while the stored mark is under 150 slots old (after a longer gap it may re-anchor to anything), one post per market per slot, immutable market identity. A relayer that posts nothing stops sales; one that posts a wrong but in-bounds mark can walk it 10% per post inside the window, so devnet prices are only as good as that key. The admin can replace the relayer. The relayer signs no USDC movement, but vault value is exposed to its marks.

**Devnet operations.** The keeper's faucet watches its pending claims in memory: after a restart an unconfirmed claim stays counted against its caps until its 24 h window ends (fail closed). A mainnet keeper reads `deployments/mainnet.json` at start and refuses to run after a program upgrade until the recorded `executableHash` is updated. The public devnet and mainnet RPCs rate-limit a full keeper (the relay backs off on a 429, and sales halt while marks age): run it on a keyed endpoint.

**Trust in Phoenix.** Entry prices, the hedge and settlement all use Phoenix's mark. If Phoenix's oracle or mark is wrong, our prices and settlement are wrong with it. A stale mark stops sales and early closes (redeems don't need a mark). The hedge also lives on Phoenix: its margin, positions and liquidation rules are Phoenix's, and a hedge loss is the vault's loss.

**Trust in the risk-oracle key.** One key sets volatility, skew, spread, min fee and funding. On-chain bounds limit it: sigma inside the market's admin-set range, at most a 25% change per update for sigma and both skews, skew at most 1.5, funding at most 500 ppm per hour, spread at most 50% of time value, min fee at most 1%. Parameters older than 3 h halt new sales but never block a close, a withdrawal or a redeem.

**Trust in the admin key.** The admin can add markets, change a market's limits within the program's bounds (leverage cap at most 50x, hedge slippage at most 1%, the sigma range, gap, notional cap), set risk parameters without the 25% step, and pause new sales, deposits and settlement samples. It can't move an open series' strikes or change a payoff, and a pause never blocks a close or a withdrawal. A pause that lasts through a series' settlement window does hold up that settlement, and so its redeems, until the pause is lifted.

**Trust in the keeper key.** The keeper can move idle vault USDC to Phoenix as hedge margin. That can make a close (and a redeem, if the vault's idle USDC is short of a payout) wait with `InsufficientLiquidity` until the collateral comes back. It can never send funds outside the vault's USDC account and the hedger's own token and Phoenix accounts, and it can't touch the payouts already reserved for redeemers.

**Settlement sampling.** The price is the mean of bucketed samples. Inside the 300 s window anyone can sample, so a single sampler can still choose which of at most 15 bucket starts to use, within each bucket's 5 s window. After the window, samples are keeper or admin only and only until there are 3: the keeper is trusted not to cherry-pick when the window ended short. A pause during the window blocks sampling and can push settlement into that keeper-only path.

**Strike-slot griefing.** A series holds 16 strike slots. Opening a new one takes at least $25 of notional, which is $1.25 to $12.50 of margin depending on leverage plus the fee, mostly refundable by closing. Filling a series therefore costs real but small money. On a full series the SDK quotes a used strike within one grid step instead.

**Direct burns.** A holder who burns position tokens directly through Token-2022, rather than `close` or `redeem`, leaves that quantity counted in the strike slot until settlement, and its payout stays reserved and is never claimed.

**Backtest.** Binance spot stands in for Phoenix perps; equities history is under 13 months (NVDA, TSLA from Nov 2025, SPY from Jan 2026); no funding is modelled on either side; a perp liquidation is filled at the liquidation price with no penalty, which flatters the perp. The 2025-26 underwriter result is out of sample for the spread only.

**Hedge execution.** The permissionless `hedge` (mainnet build) can be sandwiched. The damage is bounded: at most 1% slippage per order (0.3% by default), one order per market per slot.

**Not audited.** The tests and these documents are our own.
