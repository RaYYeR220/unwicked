# What is real and what is simulated

## Live on Solana mainnet

Once deployed (addresses in the [README](README.md#deployed-addresses)), these run for real, with real USDC and real Phoenix markets:

- The Unwicked program at `uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG`, built without test features: the debug and benchmark instructions in `lib.rs` exist only in the `localnet-debug` test build.
- The underwriter vault, its USDC and its share mint.
- Position tokens (Token-2022) bought by the demo signer and by anyone with a wallet.
- Hedge orders on Phoenix perps, placed by CPI from the hedger PDA.
- Settlement on Phoenix mark samples, and redeems.
- The keeper: risk-parameter updates, series creation, cache and NAV cranks, hedges, collateral moves, settlement samples.
- The "Try it live" button: a real mainnet buy from a demo wallet holding a small amount of USDC, capped per visitor and per day.

Mainnet evidence: deploy `{{MAINNET_DEPLOY_TX}}`, demo trade `{{DEMO_TX}}`, refusal `{{REFUSAL_TX}}`, hedge `{{HEDGE_TX}}`, settlement `{{SETTLE_TX}}`, redeem `{{REDEEM_TX}}`.

## Simulated in tests

**Program unit tests** (`cargo test -p unwicked --lib`) call the Rust functions directly: math, pricing, caches, settlement arithmetic. No chain.

**LiteSVM integration suites** (`--test admin|phoenix_cpi|series|vault|trade|hedge|settle`) run our compiled program in LiteSVM, an in-process Solana VM, next to Phoenix's own programs:

- Real: the Phoenix exchange, Ember (its USDC wrap) and Hawkeye (its risk reader) are the binaries deployed on mainnet, downloaded over RPC on the first run. Our program reads and trades against them by CPI exactly as on mainnet.
- Simulated: the USDC mint is a test mint; the exchange is set up by Phoenix's localnet fixture with BTC, ETH and SOL perps and a market maker on every book; prices are oracle pushes we choose; the clock is moved by the test; the hedger PDA is registered as a Phoenix trader by the fixture (on mainnet, through Phoenix's onboarding).
- Test-only instructions (`debug_*`, `bench_*`) are compiled in for these suites and are absent from the production build.

**SDK tests** (`pnpm --filter @unwicked/sdk test`) replay the program's test vectors and build transactions offline. No RPC.

**Keeper tests** (`pnpm --filter @unwicked/keeper test`) run the jobs with a fake RPC and transaction sender, price and candle data supplied by the test, an in-memory SQLite store and fake timers. No network.

## Only on mainnet, not yet exercised in simulation

These follow Phoenix's and the program's documentation and are checked for the first time on mainnet: the Ember account derivation used by the SDK, the compute-unit budgets the SDK requests for hedge, collateral and settlement transactions, the account order of `hedge` and `move_collateral` as built by the SDK, the field names of Phoenix's REST margin endpoint used by the keeper's collateral policy, and the keeper's estimate of the cluster clock for settlement buckets. A Phoenix withdrawal that arrives late (queued) is simulated in LiteSVM with a test-only instruction.

## The web app in preview mode

`pnpm --filter @unwicked/web dev:fixture` runs the app on built-in fixture data with no chain, keeper or wallet. Every screen in that mode is labelled **preview data**. The deployed app at {{LIVE_URL}} reads mainnet and the keeper's API.

Position token images served by the metadata endpoint are placeholders.

## The backtest is historical simulation

`backtest/` replays hourly candles: Binance spot for BTC, ETH and SOL (2023 to Nov 2026) standing in for Phoenix perps, and Phoenix's own candles for NVDA, TSLA and SPY (from late 2025 or early 2026). It prices protection with a float port of the on-chain formula, simulates perp liquidations and an hourly-hedged underwriter, and models no funding. Nothing in it traded. Method and limits: [backtest/README.md](backtest/README.md).
