# Review Unwicked in 5 minutes

Unwicked sells leverage that can't be liquidated: a protected long or short on a Phoenix market, priced on-chain as an option, underwritten by a vault. The question this page helps you answer: is it real, and does it do what it says?

Where it stands: **live on Solana devnet** with test USDC, marks relayed from Phoenix mainnet by our keeper, and a vault that is **not hedged** there (Phoenix perps do not exist on devnet). The Phoenix hedge is proven in tests against Phoenix's mainnet binaries. The mainnet build is ready and not deployed. Details: [README](README.md#status).

Videos: [pitch, 2:45](https://youtu.be/nXPpzIdxbRY) · [code walkthrough, 4:41](https://youtu.be/SrJ6Llrsom4).

Every step below works without a wallet.

## 1. Place a trade on devnet (1 min)

Open https://unwicked.vercel.app and press **Try it live**.

- Our demo wallet buys a small protected position ($15 of test USDC margin) on the daily series and shows you the transaction. It is a real Solana devnet transaction against program `uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG`.
- In the explorer (cluster devnet): the `buy` instruction, the test USDC paid to the vault, and the Token-2022 position tokens minted to the demo wallet with a readable name such as `SOL ↑ floor 135.00 · 05 Dec 21:00 UTC`.
- Example, a BTC long at 10x with $15 of margin on the daily series `3A3QP3yMUiH1U8tFGbJZJxy3pqy939f3f4nmvsM3VuKB`: [55ukZXSC..GGCm](https://explorer.solana.com/tx/55ukZXSCXR5RHSxSRDcLHhdECG8ZFLULEEWSjamN6muEaDP5Gob6sWSQk1DDePDip6tYyZCWcVAuUUCNGLCEGGCm?cluster=devnet). Its position mint is `FPnZJK8nEijfdaN8ufG5Ed9nG8UWhAVbGBHUbnuPBfSr`.

The demo is capped at 3 trades per IP per UTC day and 40 per UTC day overall; the "see a refusal" button counts against the same caps. "Try it live" opens a $15 test-USDC position (the amount comes from the keeper's `/config`, so the page and the trade always agree), and $15 is enough to open a new strike at any leverage from 2x. If the marks are mid-refresh, the page says "Refreshing prices — try again in a few seconds" and that try is not counted against your caps. The keeper tops the demo wallet up with 1,000 test USDC whenever it falls under 200. To trade with your own wallet, switch it to devnet and use the faucet in the app: it sends 1,000 test USDC (and 0.02 devnet SOL if you hold under 0.01), once per wallet per 24 h.

## 2. See a refusal (30 s)

Press **see a refusal**.

- The demo sends a deliberately over-leveraged buy (21x, past the 10x or 20x cap of the series) and skips simulation, so the failure lands on-chain with a signature.
- The explorer shows `custom program error: 0x1776`, which is 6006, `LeverageOutOfBounds`. Nothing moved: no test USDC left the wallet and no tokens were minted; only the network fee was paid.
- Example, 21x tried on the daily series: [4yu4kxdV..94wy](https://explorer.solana.com/tx/4yu4kxdVCFbXvZwDpnMADZsCnRPi31jHDpiHT3yZmHsxUTBQxzDJ3cDM7Rre1CPTupZHC9jsKVX16A4gnspR94wy?cluster=devnet), which failed with 6006 `LeverageOutOfBounds` as expected.

Every refusal in the program has its own code; the list is at the bottom of this page. The app keeps a scoreboard of refusals seen on-chain.

## 3. Check the marks and the keeper (1 min)

Open https://unwicked.vercel.app/proof and https://136-115-247-9.sslip.io/health.

- On devnet the mark comes from the **MarkMirror** account `GPdQ9hJMZGmTz6qoYGhHWFF8DRwpiqZiMp9dPGBzvZyM`, written by `post_marks` from our keeper's key (`GtxiiaCmKqkJXxnTiLwoRQspmdVgmP8rFyg4ij9ytyr8`) every 8 s with Phoenix's mainnet marks. `/health` shows the relay per market: how old Phoenix's mark is, how far the mirror trails it, the last post. This is the one extra thing you have to trust on devnet; the program bounds it (relayer-only, the mainnet source slot must advance, at most 10% per post inside 150 slots, one post per market per slot, immutable market identity), and when posting stops, sales halt.
- `/proof` lists settlements and refusals, newest first, each with an explorer link. Hedges are not listed on devnet: the vault holds no Phoenix position, and every hedging instruction fails with `HedgingUnavailable` (6026).
- `https://136-115-247-9.sslip.io/config` returns the program, the mirror, the test USDC mint and the faucet caps. The full lifecycle of one demo position: buy [`55ukZXSC…`](https://explorer.solana.com/tx/55ukZXSCXR5RHSxSRDcLHhdECG8ZFLULEEWSjamN6muEaDP5Gob6sWSQk1DDePDip6tYyZCWcVAuUUCNGLCEGGCm?cluster=devnet), settlement at 21:00 UTC on 6 Dec 2026 [`4Z3MiS7d…`](https://explorer.solana.com/tx/4Z3MiS7dZGNhhDsFsjkwF2J4R6ksDkKJinnB2yqogtxsCm8SAVWAyw6J5VpbkCZNhoRCJoB7SkyYM9mkapWkAXiB?cluster=devnet), redeem [`3kvbVT2w…`](https://explorer.solana.com/tx/3kvbVT2wqhXnj8MSZVkRba5GrXP2HyMwNQJkUiVsgjtijhHA8EYg7stVbmujQqhb5ydKnfcSW7n2XSWxAK3Pyz8E?cluster=devnet).

**The hedge itself** is proven in tests, not live: `hedge` makes an inner call to Phoenix (`EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih`) signed by the hedger PDA `FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6A`, against the exchange, Ember and Hawkeye binaries deployed on mainnet. Run `cargo test -p unwicked --features localnet-debug --test hedge` and `--test phoenix_cpi` after the test build (commands in step 6); [`hedge.rs`](programs/unwicked/tests/hedge.rs) has 14 tests, [`phoenix_cpi.rs`](programs/unwicked/tests/phoenix_cpi.rs) 13, and `buy_update_hedge_matches_target` is the one to read first.

## 4. Verify the build (1 min)

The program on devnet should be the code in this repo, built with the `devnet` feature.

```sh
solana-verify get-program-hash -u https://api.devnet.solana.com uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG
```

This is the executable hash: sha256 of the program bytes with trailing zero padding removed (the deployed account is padded, so a plain sha256 of the account data differs). Expected: `af35f04055abe318fd2661abf8fe29b039c3efcc87cb6b5d6ea59876b52e6ffc`. Locally, `solana-verify get-executable-hash target/deploy/unwicked.so` after `anchor build -- --features devnet` gives the same number for the same commit (toolchain notes in [DEPLOY.md](DEPLOY.md#devnet-build)). The deploy transaction is `3tGWP56oFpZk2oteZ1VRhJ4F19HtDnjBaAGFJS3PCtpeY6dZ7VQf1ZMRQga5A1fuPyAbhpBSCQebaL3KC9bauzPV`.

The mainnet build is a different binary (SBPF v0, no mirror code): `pnpm build:program` gives executable hash `394616601db30a39aba6572e76bd69a8cd4002a5004d21bfe19509a3261f437d`, recorded in `deployments/mainnet.json`.

## 5. Check the deployment against the repo (30 s)

```sh
pnpm install
DEVNET_RPC_URL=https://api.devnet.solana.com pnpm verify:devnet
```

On a fresh clone the command first builds the SDK the scripts import (`pnpm --filter @unwicked/sdk build`, once). It reads the launch facts committed in `deployments/devnet.json` (executable hash, program id, config keys, MarkMirror and its relayer, test USDC mint, lookup table, init signatures) and checks devnet against them: the program and its hash, Config, the ten markets against the launch table and the mirror's entries, the vault and share mint, risk params fresh, the recorded lookup table, at least one live open series per market, and that every recorded signature exists and succeeded. The launch amounts are proven from their recorded transactions: the seed deposit put exactly 100,000 test USDC into the vault, and the demo wallet's funding exactly 1,000 into its token account. Today's vault and demo-wallet balances, which trades move, are printed as INFO lines and never fail the run. It prints PASS or FAIL per line and exits non-zero on any FAIL; a missing hash or signature list is a FAIL, not a skip. Our run on 6 Dec 2026, with the demo trading: 158 PASS, 0 FAIL, 0 SKIP, plus the 2 INFO lines (the mark-freshness lines pass while the keeper is relaying; they fail if the relay is down, which is the point).

The mainnet form is `pnpm verify:onchain` against `deployments/mainnet.json`; it fails today because nothing is deployed there, and `pnpm verify:onchain --expect-undeployed` is the pre-launch form.

## 6. Read the math and run the tests (optional)

Where the pricing lives:

| What | File |
| --- | --- |
| Fixed-point ln, exp, sqrt, normal cdf (1e12 scale, no floats) | `programs/unwicked/src/math/fixed.rs` |
| Black-Scholes with smile and event variance, exact integer recipe in the module doc | `programs/unwicked/src/math/bs.rs` |
| Ask, bid, strike grid, leverage bounds, funding add-on, payoff | `programs/unwicked/src/math/quote.rs` |
| Buy and close, every check in order | `programs/unwicked/src/ix/trade.rs` (module doc) |
| Per-series delta, liability and stress cache | `programs/unwicked/src/ix/cache.rs` |
| NAV, stress cap, deposits and withdrawals | `programs/unwicked/src/ix/vault.rs` |
| Hedge by CPI | `programs/unwicked/src/ix/hedge.rs`, `programs/unwicked/src/phoenix/cpi.rs` |
| Settlement sampling, finalize, redeem | `programs/unwicked/src/ix/settle.rs` |
| Risk-oracle bounds | `programs/unwicked/src/ix/risk.rs`, `programs/unwicked/src/constants.rs` |
| The same math in TypeScript (BigInt) | `packages/sdk/src/math/` |

The tests, with the counts from our last full run (6 Dec 2026):

| Command | Tests |
| --- | --- |
| `cargo test -p unwicked --lib` | 93: math against an f64 reference, put-call parity, monotonicity, bounds, quotes, caches, settlement |
| `cargo test -p unwicked --features devnet --lib` | 103: the same plus the mirror's bounds |
| `anchor build -- --features devnet`, then `cargo test -p unwicked --features devnet --test devnet` | 17 on LiteSVM with the v3 binary and no Phoenix: `post_marks` bounds, a full lifecycle on mirror marks, a stale mirror stopping buys and early closes while redeem needs no mark, NAV without Phoenix, hedging failing closed |
| `anchor build --tools-version v1.52 --arch v0 -- --features localnet-debug`, then `cargo test -p unwicked --features localnet-debug --test <suite>` | 109 on LiteSVM with Phoenix's mainnet programs: admin 13, phoenix_cpi 13, series 8, vault 21, trade 21, hedge 14, settle 19 |
| `pnpm --filter @unwicked/sdk test` | 140, including a byte-exact replay of the program's test vectors |
| `pnpm --filter @unwicked/widget test` | 49 |
| `pnpm --filter @unwicked/keeper test` | 224 |
| `pnpm test:scripts` | 130 |
| `pnpm --filter @unwicked/web test:e2e` | 69 (Playwright, a devnet and a mainnet build of the app) |
| `python -I -m pytest backtest` | 10, including the backtest's pricing against the program's vectors |

Not counted above: the 3 compute-unit probes in `programs/unwicked/tests/bench_math.rs`, ignored by default (`--test bench_math -- --ignored --nocapture` on the test build).

Rebuild the production program afterwards (`pnpm build:program` for mainnet, `anchor build -- --features devnet` for devnet; the two need different platform-tools, see [DEPLOY.md](DEPLOY.md#devnet-build)). The first suite run downloads Phoenix's deployed programs over public RPC.

Good tests to read first: `buy_update_hedge_matches_target` (hedge.rs), `post_marks_step_bound_fresh_then_free`, `stale_mirror_blocks_buys_not_exits`, `hedging_fails_closed` (devnet.rs), `full_lifecycle_settles_and_pays` (settle.rs), `buy_refusal_order_around_the_mark_read` (trade.rs), `inflation_attack_unprofitable` (vault.rs), `move_collateral_cannot_leave_vault` (hedge.rs).

What we claim and what we don't: [CLAIMS.md](CLAIMS.md). What is simulated: [MOCKS.md](MOCKS.md).

## Refusal codes

A refused transaction fails with `custom program error: 0x...`; subtract 6000 from the decimal value for the row.

| Code | Name | Meaning |
| --- | --- | --- |
| 6000 | Paused | New sales, deposits and settlement samples are paused; closes, withdrawals and redeems still work |
| 6001 | MarkStale | Phoenix mark too old (devnet: the mirror mark is too old or the market has no mirror entry; on `post_marks`, the mainnet source slot did not advance) |
| 6002 | ParamsStale | Risk parameters older than the limit (3 h by default): sales stop |
| 6003 | SeriesNotOpen | Series not open, expired, or no series slot free |
| 6004 | InsideSaleCutoff | Too close to expiry to sell |
| 6005 | StrikeOffGrid | Strike not on the series grid |
| 6006 | LeverageOutOfBounds | Leverage outside 2x to the series cap |
| 6007 | StrikeSlotsFull | All 16 strike slots of the series are taken |
| 6008 | BelowMinNotional | Under $1 notional, under $25 to open a new strike, or zero quantity |
| 6009 | NotionalCapExceeded | Market's open-notional cap reached |
| 6010 | StressCapExceeded | Vault's stress loss would pass the cap |
| 6011 | SlippageExceeded | Price moved past your limit |
| 6012 | CacheStale | A series' risk cache is too old |
| 6013 | NavStale | Vault NAV is too old |
| 6014 | InvalidSeriesSet | Accounts don't match the live series |
| 6015 | InsufficientLiquidity | Not enough idle vault USDC right now |
| 6016 | SettlementNotReady | Not expired, or not settled yet |
| 6017 | SampleTooSoon | Settlement sample outside its bucket rules |
| 6018 | NotEnoughSamples | Fewer than 3 settlement samples, or window still open |
| 6019 | AlreadySettled | Series already settled |
| 6020 | ParamOutOfBounds | Parameter outside its on-chain bounds (devnet `post_marks`: a zero mark, a changed market identity, or a full mirror) |
| 6021 | ParamStepTooLarge | Risk parameter moved more than 25% in one update (devnet `post_marks`: a mark step over 10% while the stored one is under 150 slots old, or a second post for the market in the same slot) |
| 6022 | ExpiryOutOfRange | Series expiry outside 1 h to 14 days |
| 6023 | HedgeBandNotExceeded | Hedge gap inside the band, or a hedge already sent this slot |
| 6024 | Unauthorized | Signer or account not allowed |
| 6025 | MathOverflow | Arithmetic out of range |
| 6026 | HedgingUnavailable | Devnet build only: `init_hedger`, `hedge`, `sync_hedge`, `move_collateral`, `sweep_collateral` and the Phoenix debug instructions are switched off (there is no Phoenix on devnet) |
