# Unwicked

**Leverage that can't be liquidated.**

You called the week right and still lost your margin: a wick took out your 10x long on Tuesday, and by Friday the price was back above your liquidation price. In our backtest on BTC, ETH and SOL that happened to more than half of the 10x weekly longs a perp liquidated (55.3%, table at the bottom).

## What it is

Unwicked sells protected longs and shorts on Phoenix markets: BTC, ETH, SOL, NVDA, TSLA, SPY, QQQ, GOLD, WTIOIL and EURUSD.

- You pick a market, a side, a leverage from 2x to 20x and a horizon.
- You pay your margin plus a protection fee. Both are shown before you sign, and the transaction refuses to charge more.
- Above your floor (long) or below your ceiling (short) your PnL moves one-for-one with the price, as on a perp.
- Nothing closes the position before the horizon: no liquidation, no margin call, no weekend gap. The most you can lose is the margin plus the fee.
- You can sell it back any time before expiry (this needs a fresh Phoenix mark and enough idle vault USDC), or hold it to settlement and redeem.

Horizons: daily (21:00 UTC), weekly (Friday 21:00 UTC), through the weekend (Friday 21:00 to Monday 15:00 UTC) and event series such as through FOMC on Wednesday 9 December 2026 (expiry 20:00 UTC). 20x is offered on daily series only. Weekly, weekend and event series stop at 10x, because at 20x a week of protection costs about 40% of the margin.

## How it works

1. **Price.** A protected long is a European call struck at your floor; a protected short is a put struck at your ceiling. The program prices it on-chain with Black-Scholes in integer fixed point, at the Phoenix mark, on a volatility smile, with extra variance for a scheduled event inside the horizon. The fee is the option's time value (the value of the protection) plus a spread on it (20% by default), 5 bps of notional and the expected funding the hedge pays. The SDK runs the same integer math, so the quote you see is the price you are charged, to the micro-USDC for the same inputs; the maximum cost you sign bounds any difference if the mark moves before the transaction lands.
2. **Buy.** You pay once and receive Token-2022 tokens for (series, strike, side) with on-chain metadata, for example `SOL ↑ floor 135.00 · 05 Dec 21:00 UTC`. The mint has no freeze authority and no delegate: only your signature can move or burn them.
3. **Underwrite.** An underwriter vault of USDC sells the protection and earns the fees. Depositors get shares at NAV. A sale is refused if the vault's worst-case loss under a price gap would pass the stress cap (30% of NAV by default), and each refusal comes back as a named error code.
4. **Hedge.** The vault is short the options it sold. The permissionless `hedge` instruction adds up the series' deltas, reads the vault's Phoenix position and sends an IOC order to Phoenix perps by CPI, signed by the program's hedger PDA. One order per market per slot, priced at most 1% past the mark (0.3% by default).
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

  subgraph solana["Solana mainnet"]
    program["Unwicked program"]
    vault[("Vault: USDC + share mint")]
    mints[("Position mints, Token-2022")]
    hedger["Hedger PDA"]
    phoenix["Phoenix perps"]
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
  keeper -.->|"set_risk_params, create_series, move_collateral"| program
  keeper -.->|"update_series, refresh_nav, hedge, sync_hedge, record_sample, finalize"| program
  keeper -.->|"indexes events and refusals"| solana
  web -.->|"positions, proof feed"| keeper
```

Solid arrows execute on-chain inside a transaction. Dotted arrows are off-chain calls or cranks. Risk parameters need the risk-oracle key; series creation, collateral moves and late settlement samples need the keeper key (the admin key can do both). Every other crank is permissionless: anyone can send it.

## Why Solana

- **The hedge is part of the program.** `hedge` reads the series' deltas and the vault's Phoenix position, places the order by CPI signed by a PDA, reads the position again and stores it, all in one instruction. No operator wallet holds the hedge, and anyone can crank it.
- **Positions are tokens.** Each position is a Token-2022 token with on-chain name and metadata, so it shows up in a wallet like any other token and can be transferred.
- **Fast blocks make fair settlement practical.** Settlement takes one sample per 20-second bucket, only in the bucket's first 5 seconds, each on a newer Phoenix print. At ~400 ms per slot that window spans about a dozen slots, so the keeper gets a dozen chances to land each sample, while a sampler looking for a favourable print can only choose among fifteen 5-second windows.
- **One-transaction roll.** Closing (or redeeming) the old position and buying the next one go in a single transaction, so a roll can't half-fail.

## Repo map

```
programs/unwicked/      Anchor program (Rust)
  src/math/             fixed-point ln, exp, sqrt, normal cdf; Black-Scholes; quote, leverage and payoff
  src/ix/               instructions: trade, cache, vault, hedge, collateral, settle, risk, series, mint, admin
  src/phoenix/          Phoenix reads (mark, position, equity) and CPI (orders, collateral)
  src/state/            Config, Market, Series, Vault accounts
  src/errors.rs         the refusal codes (6000-6025)
  tests/                LiteSVM suites against Phoenix's mainnet programs; vectors/*.json
packages/sdk/           TypeScript SDK: bit-exact quote engine, decoders, transaction builders
packages/widget/        embeddable trade widget
apps/web/               web app: trade, positions, vault, proof
services/keeper/        risk oracle, series scheduler, cranks, indexer, HTTP API, demo signer
backtest/               the historical study behind the numbers below
scripts/                render-numbers.ts (README table from backtest/results)
```

## Run locally

Requirements: Rust with Anchor 1.2 and the Solana CLI, Node 22.18+, pnpm 9, Python 3.11.

```sh
pnpm install

# program (production build)
pnpm build:program                       # anchor build --tools-version v1.52 --arch v0

# program unit tests: fixed-point math, pricing, quotes, caches, settlement (89)
cargo test -p unwicked --lib

# LiteSVM integration suites need the test build of the program
anchor build --tools-version v1.52 --arch v0 -- --features localnet-debug
for s in admin phoenix_cpi series vault trade hedge settle; do
  cargo test -p unwicked --features localnet-debug --test $s
done
pnpm build:program                       # back to the production build afterwards

# SDK, keeper, backtest
pnpm --filter @unwicked/sdk test         # 91
pnpm --filter @unwicked/keeper test      # 113
python -I -m pytest backtest             # 10
```

The first LiteSVM run downloads Phoenix's deployed programs (exchange, Ember, Hawkeye) over public mainnet RPC and caches them for 24 h under `target/deploy/.cache`. Set `PHOENIX_MAINNET_RPC_URL` to use your own endpoint.

**Keeper.** `pnpm --filter @unwicked/sdk build`, then `KEEPER_RPC_URL=... KEEPER_KEYPAIR_PATH=... pnpm --filter @unwicked/keeper start`. Keys are file paths, never values. `DRY_RUN=1` runs every job without sending anything. All variables: [services/keeper/README.md](services/keeper/README.md).

**Web app without a chain.** `pnpm --filter @unwicked/web dev:fixture` runs the app on built-in fixture data (labelled "preview data"); no RPC, keeper or wallet needed.

## Deployed addresses

Mainnet. The PDAs are derived from the program ID and exist once the program is initialised.

| What | Address / record |
| --- | --- |
| Program | `uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG` |
| Deploy transaction | `{{MAINNET_DEPLOY_TX}}` |
| Verified build hash | `{{VERIFY_HASH}}` |
| Upgrade authority | `{{UPGRADE_AUTHORITY}}` |
| Config PDA | `912qu5SJxvm6zkD3YQG9Y7uv1j4g7Rj4qRgB2xZCm78c` |
| Vault PDA | `3xaFSkzrCakzaZG3mB6vGLi8HtbNXFvPzqRMYXb2hwz8` |
| Vault USDC account | `96BoFf4m1RyrukFpAAEU3pPYCmjfX7xi1EiuNKw8f1it` |
| Vault share mint (UWV) | `APcdSUzBE1EJrNq75gMc5ebPfmfyJgfQXaXcd4nHfEut` |
| Hedger PDA (Phoenix trader) | `FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6A` |
| Market accounts | BTC `B9L4RPtNGpRoWeD5T41Xe5VbhwPtSNQ9uoPXvf5vZ5Ud`, ETH `2gyWNrbPN4jbAAfjTLs3L7KHMSwKrmtbGLEC7bCcehWC`, SOL `WisjXFiK2FoqBn2XGVmmXcDXY3Yq4jewHsQcLGR2TSu`, NVDA `8CSVSFYfp9wMjBBSdcDQBKs4Mq5TnAWQoVCgb8Sn4F4b`, TSLA `8U5Bng8D6DvKhhZ9mqS3KV2kQZ1CzZKsC2Jb9HvjCq1J`, SPY `HJ2KYhwSxkxZgHNvSdVdrX165HaiyUemLx6X8B15vd93`, QQQ `2B9d8Y9Q7Ny5P8XDhS8UYcyaLndfwjAc54HUFuithYh9`, GOLD `Ek9DVQQa3nzaYCwqek6TrPNeJwysnxTxXgMFgf1w86AN`, WTIOIL `FsoMG5PAgXnrHVe9wrrPFJAEvuaHehPdiSfofxeqAC6o`, EURUSD `J9JNUYzF8RvkGVg5WyoiKmcTMxJmEnHE9FUE4CxbM9L4` |
| Keeper key | `{{KEEPER_PUBKEY}}` |
| Risk-oracle key | `{{RISK_AUTHORITY_PUBKEY}}` |
| Demo signer | `{{DEMO_PUBKEY}}` |
| Address lookup table | `{{LOOKUP_TABLE}}` |
| Phoenix program | `EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih` |
| Live app | {{LIVE_URL}} |

## Honest limits

Unwicked protects you from being liquidated by a wick. It does not make leverage cheaper on average:

- In the backtest, mean PnL is below a plain perp's at 10x and 20x and for shorts at every leverage; only 5x long comes out slightly ahead (+3.2% vs +2.4% of margin).
- Your worst case is larger than a perp's: you can lose the whole outlay, margin plus fee, where a liquidated perp loses about the margin.
- The backtest uses Binance spot hourly bars as a stand-in for Phoenix perps, models no funding, and fills perp liquidations at the liquidation price with no penalty, which flatters the perp.
- The underwriter result covers 2025-26 entries and is out of sample only for the spread choice: the other inputs were fixed in advance, but 2025-26 data was seen while building the study, and capital at risk is measured with hindsight.
- Payouts are backed by the vault, not beyond it, and prices come from Phoenix's mark and a risk-oracle key whose powers are bounded on-chain.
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
