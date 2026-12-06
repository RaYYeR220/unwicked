# Unwicked

**Leverage that can't be liquidated.**

Videos: [pitch, 2:45](https://youtu.be/nXPpzIdxbRY) · [code walkthrough, 4:41](https://youtu.be/SrJ6Llrsom4) · Live: https://unwicked.vercel.app

**Status: live on Solana devnet** at https://unwicked.vercel.app with test USDC and a keeper at https://136-115-247-9.sslip.io. The vault is not hedged on devnet, and the mainnet build is ready but not deployed: see [Status](#status).

You called the week right and still lost your margin: a wick took out your 10x long on Tuesday, and by Friday the price was back above your liquidation price. In our backtest on BTC, ETH and SOL that happened to more than half of the 10x weekly longs a perp liquidated (55.3%, table at the bottom).

## What it is

Unwicked sells protected longs and shorts on Phoenix markets: BTC, ETH, SOL, NVDA, TSLA, SPY, QQQ, GOLD, WTIOIL and EURUSD.

- You pick a market, a side, a leverage from 2x to 20x and a horizon.
- You pay your margin plus a protection fee. Both are shown before you sign, and the transaction refuses to charge more.
- Above your floor (long) or below your ceiling (short) your PnL moves one-for-one with the price, as on a perp.
- Nothing closes the position before the horizon: no liquidation, no margin call, no weekend gap. The most you can lose is the margin plus the fee.
- You can sell it back any time before expiry (this needs a fresh Phoenix mark and enough idle vault USDC), or hold it to settlement and redeem.

Horizons: daily (21:00 UTC), weekly (Friday 21:00 UTC), through the weekend (Friday 21:00 to Monday 15:00 UTC) and event series such as through FOMC on Wednesday 9 December 2026 (expiry 20:00 UTC). 20x is offered on daily series only. Weekly, weekend and event series stop at 10x, because at 20x a week of protection costs about 40% of the margin.

## Status

| | Devnet (live) | Mainnet (ready, not deployed) |
| --- | --- | --- |
| Program | `uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG`, SBPF v3 build, executable hash `af35f04055abe318fd2661abf8fe29b039c3efcc87cb6b5d6ea59876b52e6ffc` | same program ID, SBPF v0 build, executable hash `394616601db30a39aba6572e76bd69a8cd4002a5004d21bfe19509a3261f437d` |
| Money | test USDC from the keeper's faucet (1,000 per claim) | USDC |
| Marks | Phoenix mainnet marks, relayed every 8 s by our keeper into an on-chain `MarkMirror` account | read from Phoenix directly |
| Hedge | none: the vault is **not hedged** on devnet (`hedge` and the other hedging instructions fail with `HedgingUnavailable`, 6026) | `hedge` by CPI to Phoenix, signed by the hedger PDA |
| Record | [deployments/devnet.json](deployments/devnet.json), checked by `pnpm verify:devnet` | [deployments/mainnet.json](deployments/mainnet.json), dry runs `pnpm register:hedger` and `pnpm init:mainnet` |

What that means:

- **Why devnet looks like this.** Phoenix perps run on mainnet only, and devnet refuses SBPF v0 programs, so the devnet program is a v3 build of the same source with the `devnet` cargo feature. The mainnet build is the default feature set and has no `MarkMirror` code path.
- **The relayer is the trust.** On devnet the mark is whatever our keeper posted from Phoenix's mainnet PerpAssetMap. The program bounds it (`post_marks`): only the recorded relayer may post, the mainnet source slot must strictly advance, a mark moves at most 10% per post while the stored one is under 150 devnet slots old, one post per market per slot, and the market's identity fields are immutable. When the relay stops, the mirror ages and sales halt: fail closed.
- **The hedge is proven in tests, not live.** The Phoenix CPI hedge runs in LiteSVM against Phoenix's own mainnet binaries: [`programs/unwicked/tests/hedge.rs`](programs/unwicked/tests/hedge.rs) and [`programs/unwicked/tests/phoenix_cpi.rs`](programs/unwicked/tests/phoenix_cpi.rs) (commands in [Run locally](#run-locally)). No live mainnet hedge has run.
- **The mainnet build depends on a pending feature.** SBPF v0 deploys only while feature `B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g` stays pending on mainnet; see [DEPLOY.md](DEPLOY.md).

## How it works

1. **Price.** A protected long is a European call struck at your floor; a protected short is a put struck at your ceiling. The program prices it on-chain with Black-Scholes in integer fixed point, at the Phoenix mark, on a volatility smile, with extra variance for a scheduled event inside the horizon. The fee is the option's time value (the value of the protection) plus a spread on it (20% by default), 5 bps of notional and the expected funding the hedge pays. The SDK runs the same integer math, so the quote you see is the price you are charged, to the micro-USDC for the same inputs; the maximum cost you sign bounds any difference if the mark moves before the transaction lands.
2. **Buy.** You pay once and receive Token-2022 tokens for (series, strike, side) with on-chain metadata, for example `SOL ↑ floor 135.00 · 05 Dec 21:00 UTC`. The mint has no freeze authority and no delegate: only your signature can move or burn them.
3. **Underwrite.** An underwriter vault of USDC sells the protection and earns the fees. Depositors get shares at NAV. A sale is refused if the vault's worst-case loss under a price gap would pass the stress cap (30% of NAV by default), and each refusal comes back as a named error code.
4. **Hedge.** On mainnet the vault is short the options it sold. The permissionless `hedge` instruction adds up the series' deltas, reads the vault's Phoenix position and sends an IOC order to Phoenix perps by CPI, signed by the program's hedger PDA. One order per market per slot, priced at most 1% past the mark (0.3% by default). On devnet there is no Phoenix, so the vault is not hedged and these instructions are switched off; the stress cap still binds every sale, and NAV is idle vault USDC minus liabilities and pending payouts.
5. **Settle.** After expiry the program samples the Phoenix mark in 20-second buckets for 5 minutes: one sample per bucket, only in its first 5 seconds, each on a newer print. The series settles on the mean of at least 3 samples. Holders burn their tokens and receive the payoff in USDC, rounded down to the micro-USDC.

## Architecture

```mermaid
flowchart LR
  trader(["Trader wallet"])
  underwriter(["Underwriter wallet"])

  subgraph client["Clients (off-chain)"]
    web["Web app"]
    widget["Widget"]
    sdk["@unwicked/sdk: quote engine + tx builders"]
  end

  subgraph solana["Solana (devnet live, mainnet build ready)"]
    program["Unwicked program"]
    vault[("Vault: USDC + share mint")]
    mints[("Position mints, Token-2022")]
    hedger["Hedger PDA (mainnet build)"]
    phoenix["Phoenix perps (mainnet)"]
    mirror[("MarkMirror (devnet build)")]
  end

  keeper["Keeper: risk oracle, series scheduler, cranks, indexer, API, demo signer"]

  web -.-> sdk
  widget -.-> sdk
  sdk -.->|"builds the tx to sign"| trader
  trader -->|"buy / close / redeem"| program
  underwriter -->|"deposit / withdraw"| program
  program --> vault
  program --> mints
  program -->|"CPI: order, collateral"| hedger
  hedger --> phoenix
  phoenix -->|"mark, position, equity"| program
  keeper -.->|"devnet: post_marks, Phoenix mainnet marks"| mirror
  mirror -->|"devnet: mark"| program
  keeper -.->|"set_risk_params, create_series, move_collateral"| program
  keeper -.->|"update_series, refresh_nav, hedge, sync_hedge, record_sample, finalize"| program
  keeper -.->|"indexes events and refusals"| solana
  web -.->|"positions, proof feed"| keeper
```

Solid arrows execute on-chain inside a transaction. Dotted arrows are off-chain calls or cranks. On devnet the keeper also relays Phoenix's mainnet marks into the MarkMirror (`post_marks`, relayer key only) and serves the test USDC faucet. Risk parameters need the risk-oracle key; series creation, collateral moves and late settlement samples need the keeper key (the admin key can do both). Every other crank is permissionless: anyone can send it.

## Why Solana

- **The hedge is part of the program (mainnet build).** `hedge` reads the series' deltas and the vault's Phoenix position, places the order by CPI signed by a PDA, reads the position again and stores it, all in one instruction. No operator wallet holds the hedge, and anyone can crank it.
- **Positions are tokens.** Each position is a Token-2022 token with on-chain name and metadata, so it shows up in a wallet like any other token and can be transferred.
- **Fast blocks make fair settlement practical.** Settlement takes one sample per 20-second bucket, only in the bucket's first 5 seconds, each on a newer Phoenix print. At ~400 ms per slot that window spans about a dozen slots, so the keeper gets a dozen chances to land each sample, while a sampler looking for a favourable print can only choose among fifteen 5-second windows.
- **One-transaction roll.** Closing (or redeeming) the old position and buying the next one go in a single transaction, so a roll can't half-fail.

## Repo map

```
programs/unwicked/      Anchor program (Rust)
  src/math/             fixed-point ln, exp, sqrt, normal cdf; Black-Scholes; quote, leverage and payoff
  src/ix/               instructions: trade, cache, vault, hedge, collateral, settle, risk, series, mint, admin
  src/phoenix/          Phoenix reads (mark, position, equity) and CPI (orders, collateral)
  src/state/            Config, Market, Series, Vault accounts; MarkMirror (devnet build)
  src/ix/mirror.rs      post_marks and the mirror's admin instructions (devnet build only)
  src/errors.rs         the refusal codes (6000-6025; devnet adds 6026)
  tests/                LiteSVM suites against Phoenix's mainnet programs (hedge.rs, phoenix_cpi.rs prove the CPI hedge);
                        devnet.rs (the devnet build, no Phoenix); vectors/*.json
packages/sdk/           TypeScript SDK: bit-exact quote engine, decoders, transaction builders
packages/widget/        embeddable trade widget
apps/web/               web app: trade, positions, vault, proof
services/keeper/        risk oracle, series scheduler, cranks, indexer, HTTP API, demo signer; on devnet the mark relay and the test USDC faucet
backtest/               the historical study behind the numbers below
scripts/                init-devnet, init-mainnet, register-hedger, verify-onchain, render-numbers (README table from backtest/results)
deployments/            devnet.json (live) and mainnet.json (pre-launch) launch records
```

## Run locally

Requirements: Rust with Anchor 1.2 and the Solana CLI, Node 22.18+, pnpm 9, Python 3.11.

```sh
pnpm install

# program, mainnet build (SBPF v0)
pnpm build:program                       # anchor build --tools-version v1.52 --arch v0

# program, devnet build (SBPF v3, feature `devnet`; needs platform-tools v1.57, see DEPLOY.md)
anchor build -- --features devnet

# program unit tests: fixed-point math, pricing, quotes, caches, settlement (93 default, 103 with the devnet feature)
cargo test -p unwicked --lib
cargo test -p unwicked --features devnet --lib

# devnet suite on LiteSVM, runs the v3 binary above and refuses any other (17)
cargo test -p unwicked --features devnet --test devnet

# LiteSVM integration suites against Phoenix's mainnet programs need the test build of the mainnet program (109)
anchor build --tools-version v1.52 --arch v0 -- --features localnet-debug
for s in admin phoenix_cpi series vault trade hedge settle; do
  cargo test -p unwicked --features localnet-debug --test $s
done
pnpm build:program                       # back to the production build afterwards

# SDK, widget, keeper, scripts, backtest
pnpm --filter @unwicked/sdk test         # 140
pnpm --filter @unwicked/widget test      # 49
pnpm --filter @unwicked/keeper test      # 224
pnpm test:scripts                        # 130
python -I -m pytest backtest             # 10

# web app, Playwright (builds and serves the app)
pnpm --filter @unwicked/web test:e2e     # 69

# read-only checks against the chain (after `pnpm install`; they build the SDK first if its dist/ is missing,
# or run `pnpm --filter @unwicked/sdk build` yourself)
DEVNET_RPC_URL=https://api.devnet.solana.com pnpm verify:devnet    # devnet record vs the live program
pnpm verify:onchain --expect-undeployed                           # mainnet: passes while the program is absent
```

The first LiteSVM run downloads Phoenix's deployed programs (exchange, Ember, Hawkeye) over public mainnet RPC and caches them for 24 h under `target/deploy/.cache`. Set `PHOENIX_MAINNET_RPC_URL` to use your own endpoint. The devnet suite needs no Phoenix programs.

**Keeper.** `pnpm --filter @unwicked/sdk build`, then `KEEPER_RPC_URL=... KEEPER_KEYPAIR_PATH=... pnpm --filter @unwicked/keeper start` (mainnet) or `NETWORK=devnet DEVNET_RPC_URL=... KEEPER_KEYPAIR_PATH=... FAUCET_KEYPAIR_PATH=... pnpm --filter @unwicked/keeper start` (devnet; marks come from `MAINNET_READ_RPC_URL`). Keys are file paths, never values. `DRY_RUN=1` runs every job without sending anything. The public devnet and mainnet RPCs rate-limit a full keeper: use a keyed endpoint. All variables: [services/keeper/README.md](services/keeper/README.md).

**Web app without a chain.** `pnpm --filter @unwicked/web dev:fixture` runs the app on built-in fixture data (labelled "preview data"); no RPC, keeper or wallet needed.

## Deployed addresses

### Devnet (live)

Everything below is recorded in [deployments/devnet.json](deployments/devnet.json) and checked against the chain by `pnpm verify:devnet` (it prints PASS or FAIL per line, plus INFO lines with today's vault and demo-wallet balances that never fail it; our run on 6 Dec 2026, with the demo trading, was 158 PASS, 0 FAIL, 0 SKIP). Explorer: `https://explorer.solana.com/address/<address>?cluster=devnet`.

| What | Address / record |
| --- | --- |
| Program | `uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG` (SBPF v3 build) |
| Deploy transaction | `3tGWP56oFpZk2oteZ1VRhJ4F19HtDnjBaAGFJS3PCtpeY6dZ7VQf1ZMRQga5A1fuPyAbhpBSCQebaL3KC9bauzPV` |
| Verified build hash | `af35f04055abe318fd2661abf8fe29b039c3efcc87cb6b5d6ea59876b52e6ffc` |
| Upgrade authority | `4jT49J3RBwYCAQCCaLPDLZGW7xt21CiaY83giuvfuFgT` (the deployer key; not revoked on devnet) |
| Test USDC mint (6 decimals, classic SPL Token) | `3ASDMGjf3aSBMCs5FwwPhLN6PHTRUuJQswhRwtn94KXW` |
| Faucet key (test USDC mint authority, held by the keeper) | `AyDXAi6BKiwTSq9bpwobmDc99hW2zomHk32tVD4tq9hU` |
| MarkMirror PDA (seed `marks`) | `GPdQ9hJMZGmTz6qoYGhHWFF8DRwpiqZiMp9dPGBzvZyM` |
| Config PDA | `912qu5SJxvm6zkD3YQG9Y7uv1j4g7Rj4qRgB2xZCm78c` |
| Vault PDA | `3xaFSkzrCakzaZG3mB6vGLi8HtbNXFvPzqRMYXb2hwz8` |
| Vault USDC account (test USDC) | `96BoFf4m1RyrukFpAAEU3pPYCmjfX7xi1EiuNKw8f1it` |
| Vault share mint (UWV) | `APcdSUzBE1EJrNq75gMc5ebPfmfyJgfQXaXcd4nHfEut` |
| Market accounts | BTC `B9L4RPtNGpRoWeD5T41Xe5VbhwPtSNQ9uoPXvf5vZ5Ud`, ETH `2gyWNrbPN4jbAAfjTLs3L7KHMSwKrmtbGLEC7bCcehWC`, SOL `WisjXFiK2FoqBn2XGVmmXcDXY3Yq4jewHsQcLGR2TSu`, NVDA `8CSVSFYfp9wMjBBSdcDQBKs4Mq5TnAWQoVCgb8Sn4F4b`, TSLA `8U5Bng8D6DvKhhZ9mqS3KV2kQZ1CzZKsC2Jb9HvjCq1J`, SPY `HJ2KYhwSxkxZgHNvSdVdrX165HaiyUemLx6X8B15vd93`, QQQ `2B9d8Y9Q7Ny5P8XDhS8UYcyaLndfwjAc54HUFuithYh9`, GOLD `Ek9DVQQa3nzaYCwqek6TrPNeJwysnxTxXgMFgf1w86AN`, WTIOIL `FsoMG5PAgXnrHVe9wrrPFJAEvuaHehPdiSfofxeqAC6o`, EURUSD `J9JNUYzF8RvkGVg5WyoiKmcTMxJmEnHE9FUE4CxbM9L4` |
| Keeper key (also the mark relayer) | `GtxiiaCmKqkJXxnTiLwoRQspmdVgmP8rFyg4ij9ytyr8` |
| Risk-oracle key | `4CsbWWAFosSdZ3T5W7UcKYspPjpCMCwE5tAiS9Cgs7n6` |
| Demo signer | `8u3kiGgg1qcmcn4bZDr8TofqP2oQ2jTDYaXNkjrH29UV` |
| Address lookup table | `EebCUHwXkT8rpc3nTqfrhNU9npNygbzivA8cfHEuveCw` |
| Init transactions | the 52 signatures in `signatures.init` of the record; among them the seed deposit (`signatures.seedDeposit`) and the demo wallet's funding (`signatures.demoFund`) |
| Keeper API | https://136-115-247-9.sslip.io (`/health`, `/config`, `/faucet`, `/oracle`) |
| Live app | https://unwicked.vercel.app |

The vault was seeded with 100,000 test USDC, each market's open notional is capped at $50,000, and the demo wallet was funded with 1,000 test USDC (the keeper tops it up with 1,000 more whenever it falls under 200). `pnpm verify:devnet` proves both amounts from their recorded transactions, since trades move the live balances. There is no Hedger PDA position on devnet: Phoenix perps do not exist there.

### Mainnet (not deployed)

The program ID, the PDAs derived from it and the ten Phoenix market accounts are fixed (they depend only on the program ID and Phoenix's markets, so they are the same values as above). Nothing is deployed on mainnet: the rows marked "not deployed" are filled at launch. Launch record: [deployments/mainnet.json](deployments/mainnet.json) (`status: pre-launch`); runbook: [DEPLOY.md](DEPLOY.md).

| What | Address / record |
| --- | --- |
| Program | `uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG` |
| Build hash (SBPF v0, from `pnpm build:program`) | `394616601db30a39aba6572e76bd69a8cd4002a5004d21bfe19509a3261f437d` |
| Deploy transaction | — (mainnet not deployed) |
| Upgrade authority | `4jT49J3RBwYCAQCCaLPDLZGW7xt21CiaY83giuvfuFgT` once deployed; — (mainnet not deployed) |
| Hedger PDA (Phoenix trader authority) | `FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6A` |
| Hedger's Phoenix trader account (created by `pnpm register:hedger --send --yes`) | `HoQZrTxPQprVxwDoH3wcMuWXue5uUc2AjoVAUjMTq3hR` |
| Keeper key | — (mainnet not deployed) |
| Risk-oracle key | — (mainnet not deployed) |
| Address lookup table | — (mainnet not deployed) |
| Phoenix program | `EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih` |

## Honest limits

Unwicked protects you from being liquidated by a wick. It does not make leverage cheaper on average:

- In the backtest, mean PnL is below a plain perp's at 10x and 20x and for shorts at every leverage; only 5x long comes out slightly ahead (+3.2% vs +2.4% of margin).
- Your worst case is larger than a perp's: you can lose the whole outlay, margin plus fee, where a liquidated perp loses about the margin.
- The backtest uses Binance spot hourly bars as a stand-in for Phoenix perps, models no funding, and fills perp liquidations at the liquidation price with no penalty, which flatters the perp.
- The underwriter result covers 2025-26 entries and is out of sample only for the spread choice: the other inputs were fixed in advance, but 2025-26 data was seen while building the study, and capital at risk is measured with hindsight.
- Payouts are backed by the vault, not beyond it, and prices come from Phoenix's mark and a risk-oracle key whose powers are bounded on-chain.
- On devnet the mark is relayed by our keeper (bounded on-chain, see [Status](#status)) and the vault is not hedged. Test USDC has no value. Devnet is a rehearsal of the product, not evidence of mainnet performance: no live mainnet hedge, real money or users are claimed.
- The keeper can move idle vault USDC to Phoenix as hedge margin, which can make a close or a redeem wait until it comes back; it can never send funds outside the vault's and the hedger's own accounts.
- Settlement averages at least 3 bucketed samples; a sampler can still choose which buckets to sample.
- The program is not audited.

Every claim, how to check it, and the full list of limits: [CLAIMS.md](CLAIMS.md). What is live and what is simulated: [MOCKS.md](MOCKS.md). A five-minute review path: [JUDGES.md](JUDGES.md).

## License

MIT, see [LICENSE](LICENSE).

## Backtest numbers

Generated by `pnpm render:numbers` from `backtest/results/*.json`. Method and limits: [backtest/README.md](backtest/README.md).

<!-- numbers:start -->
| Metric (BTC, ETH, SOL pooled, 2023 to Nov 2026) | Result |
| --- | --- |
| 10x weekly longs liquidated [1] | 28.7% |
| 10x: of those, closed the week above the liquidation price [2] | 55.3% |
| 20x weekly longs liquidated [1] | 63.7% |
| 20x: of those, closed the week above the liquidation price [2] | 52.6% |
| 5x weekly protection fee over intrinsic, long / short (% of margin) [3] | 0.8% / 1.5% |
| 10x weekly protection fee over intrinsic, long / short (% of margin) [3] | 8.0% / 10.2% |
| 20x weekly protection fee over intrinsic, long / short (% of margin) [3] | 37.7% / 41.1% |
| Underwriter, 2025-26, out-of-sample for the spread choice (one $1,000 protected long and short per hour per market) [4] | +$193,221; 95% annualised on capital at risk; max drawdown -$25,905; 71% positive weeks |

Definitions:

1. Positions opened at the close of every hourly bar (first entry after 720 bars of history), held 168 h, settled at the close 168 bars later. Margin normalised to 1. No funding anywhere. Phoenix isolated perp liquidated if the hourly low (long) / high (short) crosses E*(1-1/L+0.5/maxLevTier) (short mirror) at any point in the 168 h.
2. Among liquidated perp positions: share whose 168 h close is on the trader's side of the liquidation price (long: close > liq price; short: close < liq price).
3. Mean of (ask - X)/X in percent: what Unwicked costs per week over the margin X (= the intrinsic value of the option at entry).
4. book: Every hour per market the vault sells one $1000-notional protected long (calls at the grid floor) and one protected short (puts at the grid ceiling), L=10, 168 h, priced at ask = model + time_value*2000bps + 5bps*notional with trailing-30d vol and skew table. Held to expiry. hedge: Aggregate delta (sum q*N(d1) for calls, -q*N(-d1) for puts, vol re-estimated hourly) hedged on perps at each hourly close; taker fee 3.5 bps on traded notional; no funding. pnl: Hourly mark-to-market (open-option liability revalued with the model) + hedge PnL - hedge fees; the sum equals cash PnL because every position expires inside the sample. capital_at_risk: max over time of [hedge perp margin |H|*S/5 + max(0, -cumulative PnL)]: the margin the hedge needs plus the realised losses it must fund, hindsight over this path. Pooled: same on summed series. annualised: total PnL / capital_at_risk * 365 / days. weeks: calendar weeks (Mon-Sun), first and last partial weeks dropped.
<!-- numbers:end -->
