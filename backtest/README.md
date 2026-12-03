# Backtest: wick losses and underwriter returns

Two questions, answered on historical hourly candles:

1. How often does a weekly leveraged perp get liquidated by a wick, and what would Unwicked protection have cost?
2. What would an underwriter selling that protection and delta-hedging it on perps have earned?

The headline numbers in the root README are rendered from `results/*.json` by `pnpm render:numbers`. Nothing there is typed by hand.

## Setup

- **Data**: Binance spot 1h klines for BTC, ETH, SOL (2023-01-01 to 2026-11-30); Phoenix mark-price 1h candles for NVDA (2025-11-14), TSLA (2025-11-21), SPY (2026-01-22), each to its last candle (2026-12-03).
- **Positions**: opened at the close of every hourly bar, held 168 h, settled at the close 168 bars later. Margin X is normalised to 1. Leverage 5x, 10x, 20x, long and short.
- **Vol**: trailing 720 h realised, annualised. Skew 0.25 (crypto) / 0.20 (equities), a stand-in for the on-chain risk table.
- **Fixed a priori, not selected on any sample**: the skew values, the 720 h vol window, the 65% positive-week threshold and the spread grid {0, 500, 1000, 2000, 3000} bps (the grid includes the on-chain default of 2000).

## Definitions

- **Perp liquidation (Phoenix isolated)**: liquidated if the hourly low (long) or high (short) crosses `E * (1 - 1/L + 0.5/maxLevTier)` (short mirrored) at any point in the 168 h. Liquidation fills at the liquidation price.
- **Lost to a wick**: liquidated, yet the 168 h close is on the trader's side of the liquidation price.
- **Stop-loss baseline**: a stop at the same grid-snapped floor as Unwicked, triggered by the hourly low (high); fills at the floor, or at the hour's open if it opened beyond it.
- **Unwicked**: a European option at the grid floor (long) or ceiling (short), priced with `pricing.py`, a float port of the on-chain Black-Scholes formula checked against `programs/unwicked/tests/vectors/bs.json`. Fee rule: `ask = model + time_value * spread_bps / 1e4 + notional * 5 bps`, where `time_value = model - intrinsic`. The program's integer `ceil()` rounding is ignored.
- **Spread**: 2000 bps of time value, the lowest of {0, 500, 1000, 2000, 3000} whose pooled-crypto underwriter PnL on 2023-24 is positive with at least 65% positive weeks. 2025-26 is not used by `report.py`'s selection. The other inputs above were set in advance rather than tuned, but the author saw 2025-26 data while building the study, so treat it as out-of-sample for the spread only.
- **Fee over intrinsic**: mean of `(ask - X) / X` in percent.
- **Loss caps**: a perp's loss is capped at 100% of margin, while Unwicked's outlay is margin plus fee (above 100% of X), so its loss can exceed 100%.
- **Underwriter**: one $1,000 protected long and one short per hour per market at 10x, held to expiry, delta-hedged hourly on perps with a 3.5 bps taker fee. PnL is hourly mark-to-market plus hedge PnL minus hedge fees.
- **Capital at risk**: max over time of `|hedge| * S / 5 + max(0, -cumulative PnL)`, with hindsight over the path.
- **Annualised return**: total PnL / capital at risk * 365 / days. Weeks are calendar weeks (Mon-Sun), partial first and last weeks dropped.

Every metric in `results/headline.json` carries its own definition string.

## Run

```
pip install -r backtest/requirements.txt
python backtest/fetch.py binance phoenix      # writes backtest/data/*.csv (gitignored)
cd backtest && python report.py               # rewrites backtest/results/*.json
cd .. && python -m pytest backtest            # pricing unit tests + on-chain vector cross-check
pnpm render:numbers                           # refreshes the table in the root README
```

## Honest limits

- No funding anywhere: perp funding and the Unwicked funding add-on are both zero.
- Liquidation is modelled at the liquidation price with no penalty (no figure is published), which flatters the perp's loss.
- The stop-loss baseline ignores perp liquidation, so it is a stop that always executes.
- Binance spot stands in for Phoenix perp prices. One missing exchange hour per crypto series is filled with a flat bar.
- Equities history is under 13 months and candles run 24/7; no earnings variance is priced. Crypto is the headline for that reason.
- The underwriter profit comes from the spread and fees, not model edge, and depends on the skew table and the trailing-vol input. At 0 bps spread the 2023-24 positive-week rate is only 60.6%.
- Unwicked does not beat the perp on average. Pooled crypto mean PnL, Unwicked vs perp, % of margin: 5x long +3.2 vs +2.4 (Unwicked ahead; mean loss 14.8 vs 15.7), 5x short -3.9 vs -3.2, 10x long +3.7 vs +4.3, 10x short -8.4 vs -3.5, 20x long +0.6 vs +6.2, 20x short -19.3 vs -2.1. At 10x and above, and for shorts at every leverage, Unwicked's mean PnL is below the perp's. Mean loss is lower only at 5x long (14.8 vs 15.7) and 10x long (29.2 vs 29.9); at 20x it is 56.0 vs 42.2 (long) and 60.0 vs 42.2 (short).
- p95 loss is higher for Unwicked from 10x up (109% vs 80% at 10x long, 163% vs 76% at 20x long) because the full outlay (X plus fee) can be lost. The case for the product is wick survival, not a lower average cost; the 20x fee (38-41% of margin per week) is probably not sellable.
- NVDA underwriting loses money in the short sample. The capital definition understates tail risk for low-vol assets.
