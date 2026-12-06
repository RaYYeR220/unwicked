# What is real and what is simulated

## Live on Solana devnet

Addresses are in the [README](README.md#deployed-addresses); `pnpm verify:devnet` checks them against the chain. These run for real on devnet, with test USDC:

- The Unwicked program at `uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG`, the SBPF v3 devnet build (`devnet` cargo feature). The debug and benchmark instructions in `lib.rs` exist only in the `localnet-debug` test build.
- The underwriter vault (100,000 test USDC seed), its share mint, ten markets with their series.
- Position tokens (Token-2022) bought by the demo signer and by anyone with a wallet.
- The test USDC mint, a classic SPL Token mint whose authority is the keeper's faucet key, and the faucet: 1,000 test USDC per claim (plus 0.02 devnet SOL under 0.01), capped at 1 per wallet, 3 per IP and 200 in total per 24 h.
- The keeper at https://136-115-247-9.sslip.io: the mark relay, risk-parameter updates, series creation, cache and NAV cranks, settlement samples.
- The "Try it live" button: a real devnet buy from a demo wallet holding test USDC, capped per visitor and per day.
- The web app at https://unwicked.vercel.app.

Devnet evidence: deploy `3tGWP56oFpZk2oteZ1VRhJ4F19HtDnjBaAGFJS3PCtpeY6dZ7VQf1ZMRQga5A1fuPyAbhpBSCQebaL3KC9bauzPV`, the 52 init signatures in `deployments/devnet.json`; demo trade `55ukZXSCXR5RHSxSRDcLHhdECG8ZFLULEEWSjamN6muEaDP5Gob6sWSQk1DDePDip6tYyZCWcVAuUUCNGLCEGGCm`, refusal `4yu4kxdVCFbXvZwDpnMADZsCnRPi31jHDpiHT3yZmHsxUTBQxzDJ3cDM7Rre1CPTupZHC9jsKVX16A4gnspR94wy` (6006); settlement and redeem links will be added after the first daily series settles (21:00 UTC, 6 Dec 2026).

## Simulated or relayed on devnet

- **Marks are relayed, not read.** Phoenix perps exist on mainnet only. Our keeper reads Phoenix's mainnet PerpAssetMap and writes the marks into the `MarkMirror` account with `post_marks` every 8 s. The prices are real Phoenix marks; the path is ours, bounded on-chain (relayer key only, strictly advancing source slot, at most 10% per post inside 150 slots, one post per market per slot, immutable market identity). The mirror's posted slot is a devnet slot, so every freshness rule works unchanged. If the relay stops, the mirror ages and sales halt.
- **The vault is not hedged.** There is no Phoenix on devnet, so `init_hedger`, `hedge`, `sync_hedge`, `move_collateral`, `sweep_collateral` and the Phoenix debug instructions fail with `HedgingUnavailable` (6026), and the keeper's hedge jobs are off. NAV is idle vault USDC minus liabilities and pending payouts; the stress cap still binds every sale. The vault therefore carries the full directional risk of what it sells on devnet.
- **Test USDC is test money.** It has no value and anyone can claim it from the faucet.
- **Settlement samples** use the mirrored mark with the devnet slot it was posted in.

## Not live anywhere

- **Mainnet.** The mainnet build is ready (SBPF v0, executable hash `394616601db30a39aba6572e76bd69a8cd4002a5004d21bfe19509a3261f437d`, `deployments/mainnet.json`, `pnpm register:hedger` and `pnpm init:mainnet` as dry runs) and not deployed. It needs SBPF v0 deployments to stay accepted on mainnet (feature `B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g` pending); see [DEPLOY.md](DEPLOY.md).
- **A live Phoenix hedge.** The CPI hedge is exercised only in the LiteSVM suites below, against Phoenix's mainnet binaries.

## Simulated in tests

**Program unit tests** (`cargo test -p unwicked --lib`) call the Rust functions directly: math, pricing, caches, settlement arithmetic. No chain.

**LiteSVM integration suites** (`--test admin|phoenix_cpi|series|vault|trade|hedge|settle`) run our compiled program in LiteSVM, an in-process Solana VM, next to Phoenix's own programs:

- Real: the Phoenix exchange, Ember (its USDC wrap) and Hawkeye (its risk reader) are the binaries deployed on mainnet, downloaded over RPC on the first run. Our program reads and trades against them by CPI exactly as on mainnet.
- Simulated: the USDC mint is a test mint; the exchange is set up by Phoenix's localnet fixture with BTC, ETH and SOL perps and a market maker on every book; prices are oracle pushes we choose; the clock is moved by the test; the hedger PDA is registered as a Phoenix trader by the fixture (on mainnet, through Phoenix's onboarding).
- Test-only instructions (`debug_*`, `bench_*`) are compiled in for these suites and are absent from the production build.

**Devnet suite** (`cargo test -p unwicked --features devnet --test devnet`) runs the compiled SBPF v3 devnet binary in LiteSVM with no Phoenix programs: the mirror's bounds, a full lifecycle on mirror marks, stale-mirror behaviour, NAV without Phoenix and hedging failing closed. It refuses to run on any other binary.

**SDK tests** (`pnpm --filter @unwicked/sdk test`) replay the program's test vectors and build transactions offline. No RPC.

**Keeper tests** (`pnpm --filter @unwicked/keeper test`) run the jobs, the mark relay and the faucet with a fake RPC and transaction sender, price and candle data supplied by the test, an in-memory SQLite store and fake timers. No network.

**Web app tests** (`pnpm --filter @unwicked/web test:e2e`) drive the app in a browser against built-in fixtures, with a mocked keeper and RPC.

## Only on mainnet, not yet exercised live

The hedge path was never run live (devnet has no Phoenix). These follow Phoenix's and the program's documentation and are checked for the first time on mainnet: the Ember account derivation used by the SDK, the compute-unit budgets the SDK requests for hedge, collateral and settlement transactions, the account order of `hedge` and `move_collateral` as built by the SDK, the field names of Phoenix's REST margin endpoint used by the keeper's collateral policy, and the keeper's estimate of the cluster clock for settlement buckets. A Phoenix withdrawal that arrives late (queued) is simulated in LiteSVM with a test-only instruction.

## The web app in preview mode

`pnpm --filter @unwicked/web dev:fixture` runs the app on built-in fixture data with no chain, keeper or wallet. Every screen in that mode is labelled **preview data**. The deployed app at https://unwicked.vercel.app reads devnet and the keeper's API.

Position token images served by the metadata endpoint are placeholders.

## The backtest is historical simulation

`backtest/` replays hourly candles: Binance spot for BTC, ETH and SOL (2023 to Nov 2026) standing in for Phoenix perps, and Phoenix's own candles for NVDA, TSLA and SPY (from late 2025 or early 2026). It prices protection with a float port of the on-chain formula, simulates perp liquidations and an hourly-hedged underwriter, and models no funding. Nothing in it traded. Method and limits: [backtest/README.md](backtest/README.md).
