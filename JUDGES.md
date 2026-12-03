# Review Unwicked in 5 minutes

Unwicked sells leverage that can't be liquidated: a protected long or short on a Phoenix market, priced on-chain as an option, underwritten by a vault that hedges itself on Phoenix perps. The question this page helps you answer: is it real, and does it do what it says?

Every step below works without a wallet.

## 1. Place a real trade (1 min)

Open {{LIVE_URL}} and press **Try it live**.

- Our demo wallet buys a small protected position ($2 of margin) on the daily series and shows you the transaction. It is a real Solana mainnet transaction against program `uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG`.
- In the explorer: the `buy` instruction, the USDC paid to the vault, and the Token-2022 position tokens minted to the demo wallet with a readable name such as `SOL ↑ floor 135.00 · 05 Dec 21:00 UTC`.
- Example: {{DEMO_TX}}

The demo is capped at 3 trades per IP per UTC day and 40 per UTC day overall; the "see a refusal" button counts against the same caps. If the $2 demo can't use an existing strike, it answers `NeedsExistingStrike`.

## 2. See a refusal (30 s)

Press **see a refusal**.

- The demo sends a deliberately over-leveraged buy (21x, past the 10x or 20x cap of the series) and skips simulation, so the failure lands on-chain with a signature.
- The explorer shows `custom program error: 0x1776`, which is 6006, `LeverageOutOfBounds`. Nothing moved: no USDC left the wallet and no tokens were minted; only the network fee was paid.
- Example: {{REFUSAL_TX}}

Every refusal in the program has its own code; the list is at the bottom of this page. The app keeps a scoreboard of refusals seen on-chain.

## 3. Check the hedges on Phoenix (1 min)

Open {{LIVE_URL}}/proof.

- Every hedge, settlement and refusal, newest first, each with an explorer link.
- Open a hedge: the `hedge` instruction of our program makes an inner call to Phoenix (`EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih`), signed by the hedger PDA `FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6A`. No person's wallet places these orders.
- Example: {{HEDGE_TX}}. A settlement: {{SETTLE_TX}}. A redeem: {{REDEEM_TX}}.

## 4. Verify the build (1 min)

The program on mainnet should be the code in this repo.

```sh
solana-verify get-program-hash -u https://api.mainnet-beta.solana.com uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG
```

This is the executable hash: sha256 of the program bytes with trailing zero padding removed (the deployed account is padded, so a plain sha256 of the account data differs). Locally, `solana-verify get-executable-hash target/deploy/unwicked.so` after `pnpm build:program` gives the same number for the same commit. Expected: `{{VERIFY_HASH}}`. Verified-build record: {{VERIFY_BUILD_URL}}.

## 5. Check the deployment against the repo (30 s)

```sh
pnpm verify:onchain
```

It reads the launch facts committed in `deployments/mainnet.json` (executable hash, program id, config keys, lookup table, init and smoke signatures) and checks mainnet against them: the program and its hash, Config, the ten markets against the launch table and Phoenix's PerpAssetMap, the vault and share mint, the hedger's Phoenix account, live series, and that every recorded signature exists and succeeded. It prints PASS or FAIL per line and exits non-zero on any FAIL; a missing hash or signature list is a FAIL, not a skip. Before the deploy, the same file holds placeholders and the command fails, which is correct: `pnpm verify:onchain --expect-undeployed` is the pre-launch form.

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

The tests, with the counts from our last full run:

| Command | Tests |
| --- | --- |
| `cargo test -p unwicked --lib` | 89: math against an f64 reference, put-call parity, monotonicity, bounds, quotes, caches, settlement |
| `anchor build --tools-version v1.52 --arch v0 -- --features localnet-debug`, then `cargo test -p unwicked --features localnet-debug --test <suite>` | 102 on LiteSVM with Phoenix's mainnet programs: admin 13, phoenix_cpi 13, series 7, vault 19, trade 20, hedge 13, settle 17 |
| `pnpm --filter @unwicked/sdk test` | 91, including a byte-exact replay of the program's test vectors |
| `pnpm --filter @unwicked/keeper test` | 113 |
| `python -I -m pytest backtest` | 10, including the backtest's pricing against the program's vectors |

Not counted above: the 3 compute-unit probes in `programs/unwicked/tests/bench_math.rs`, ignored by default (`--test bench_math -- --ignored --nocapture` on the test build).

Rebuild the production program with `pnpm build:program` after the LiteSVM suites. The first suite run downloads Phoenix's deployed programs over public RPC.

Good tests to read first: `buy_update_hedge_matches_target` (hedge.rs), `full_lifecycle_settles_and_pays` (settle.rs), `buy_refusal_order_around_the_mark_read` (trade.rs), `inflation_attack_unprofitable` (vault.rs), `move_collateral_cannot_leave_vault` (hedge.rs).

What we claim and what we don't: [CLAIMS.md](CLAIMS.md). What is simulated: [MOCKS.md](MOCKS.md).

## Refusal codes

A refused transaction fails with `custom program error: 0x...`; subtract 6000 from the decimal value for the row.

| Code | Name | Meaning |
| --- | --- | --- |
| 6000 | Paused | New sales, deposits and settlement samples are paused; closes, withdrawals and redeems still work |
| 6001 | MarkStale | Phoenix mark too old |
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
| 6020 | ParamOutOfBounds | Parameter outside its on-chain bounds |
| 6021 | ParamStepTooLarge | Risk parameter moved more than 25% in one update |
| 6022 | ExpiryOutOfRange | Series expiry outside 1 h to 14 days |
| 6023 | HedgeBandNotExceeded | Hedge gap inside the band, or a hedge already sent this slot |
| 6024 | Unauthorized | Signer or account not allowed |
| 6025 | MathOverflow | Arithmetic out of range |
