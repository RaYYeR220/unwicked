"""Run the full backtest and write results/{headline,by_market,underwriter}.json."""
import json
from pathlib import Path
import numpy as np
import pandas as pd
import sim
import pricing as P

RES = Path(__file__).parent / "results"
RES.mkdir(exist_ok=True)
CRYPTO = ["BTC", "ETH", "SOL"]
EQ = ["NVDA", "TSLA", "SPY"]
SPLIT = int(pd.Timestamp("2025-01-01", tz="UTC").timestamp() * 1000)

COMMON = ("Positions opened at the close of every hourly bar (first entry after 720 bars of history), held 168 h, "
          "settled at the close 168 bars later. Margin normalised to 1. No funding anywhere. ")
DEFS = {
    "liq_rate": COMMON + "Phoenix isolated perp liquidated if the hourly low (long) / high (short) crosses E*(1-1/L+0.5/maxLevTier) "
                "(short mirror) at any point in the 168 h.",
    "above_liq": "Among liquidated perp positions: share whose 168 h close is on the trader's side of the liquidation price "
                 "(long: close > liq price; short: close < liq price).",
    "profit": "Among liquidated perp positions: share whose 168 h close is in profit vs entry (long: close > E; short: close < E).",
    "mean_loss": "Mean over ALL positions of max(0, -PnL)/margin (percent). Perp: liquidation realised at the liq price, "
                 "no liquidation penalty, taker fee 3.5 bps/side on notional L*margin. Unwicked: PnL = q*max(0,S_T-K) - ask, "
                 "ask = model + time_value*spread + 5bps*notional (funding add-on 0; spread chosen on 2023-24, see underwriter.json), margin = X, so the all-in outlay is >100% of X.",
    "p95_loss": "95th percentile over ALL positions of max(0, -PnL)/margin (percent), same PnL definitions as mean_loss.",
    "stop_rate": "Stop at the same grid-snapped floor K as Unwicked (short: ceiling), triggered when the hourly low (high) crosses K; "
                 "fill = K if that hour opened on the safe side of K, else that hour's open. Perp liquidation ignored (stop assumed to "
                 "execute before liquidation).",
    "fee": "Mean of (ask - X)/X in percent: what Unwicked costs per week over the margin X (= the intrinsic value of the option at entry).",
}


def m(metric_id, value, definition):
    return {"id": metric_id, "value": value, "definition": definition}


def headline(markets, label, r):
    out = []
    for L in sim.LEVS:
        for side in ("long", "short"):
            k = f"L{L}_{side}"
            p, s, u = r[k]["perp"], r[k]["stop_loss"], r[k]["unwicked"]
            tag = f"{label}.{k}"
            out += [
                m(f"{tag}.perp.liq_rate_pct", p["liq_rate_pct"], DEFS["liq_rate"]),
                m(f"{tag}.perp.liq_then_close_beyond_liq_price_in_favour_pct", p["liq_then_close_beyond_liq_price_in_favour_pct"], DEFS["above_liq"]),
                m(f"{tag}.perp.liq_then_close_in_profit_vs_entry_pct", p["liq_then_close_in_profit_vs_entry_pct"], DEFS["profit"]),
                m(f"{tag}.perp.mean_loss_pct_of_margin", p["mean_loss_pct_of_margin"], DEFS["mean_loss"]),
                m(f"{tag}.perp.p95_loss_pct_of_margin", p["p95_loss_pct_of_margin"], DEFS["p95_loss"]),
                m(f"{tag}.stop_loss.stop_rate_pct", s["stop_rate_pct"], DEFS["stop_rate"]),
                m(f"{tag}.stop_loss.stopped_then_close_beyond_stop_in_favour_pct", s["stopped_then_close_beyond_stop_in_favour_pct"], DEFS["stop_rate"] + " Share of stopped whose 168 h close is beyond K in the trader's favour."),
                m(f"{tag}.stop_loss.mean_loss_pct_of_margin", s["mean_loss_pct_of_margin"], DEFS["mean_loss"] + " Stop-loss variant: " + DEFS["stop_rate"]),
                m(f"{tag}.stop_loss.p95_loss_pct_of_margin", s["p95_loss_pct_of_margin"], DEFS["p95_loss"]),
                m(f"{tag}.unwicked.mean_loss_pct_of_margin", u["mean_loss_pct_of_margin"], DEFS["mean_loss"]),
                m(f"{tag}.unwicked.p95_loss_pct_of_margin", u["p95_loss_pct_of_margin"], DEFS["p95_loss"]),
                m(f"{tag}.unwicked.max_loss_pct_of_margin", u["max_loss_pct_of_margin"], "Maximum over positions of (ask - payoff)/X in percent; bounded by the ask."),
                m(f"{tag}.unwicked.mean_fee_over_intrinsic_pct_of_margin", u["mean_fee_over_intrinsic_pct_of_margin"], DEFS["fee"]),
                m(f"{tag}.unwicked.floor_touched_intrahold_rate_pct", u["floor_touched_intrahold_rate_pct"], "Share of positions whose hourly low (high) crossed K within the 168 h (Unwicked is European: only the expiry close matters)."),
                m(f"{tag}.unwicked.touched_then_close_beyond_floor_in_favour_pct", u["touched_then_close_beyond_floor_in_favour_pct"], "Among positions that touched K intra-hold: share finishing on the favourable side of K (option pays)."),
            ]
    return out


def uw_block(df):
    b = {"full_sample": sim.uw_stats(df)}
    m_in = df.t < SPLIT
    b["2023_2024"] = sim.uw_stats(df, m_in)
    b["2025_2026"] = sim.uw_stats(df, ~m_in)
    return b


SWEEP = [0, 500, 1000, 2000, 3000]


def sweep():
    """Spread selection on 2023-2024 ONLY: lowest spread (bps of time value) whose pooled-crypto underwriter PnL
    in 2023-24 is positive with >= 65% positive weeks. 2025-26 is reported for every spread but never used to choose."""
    rows = {}
    for sp in SWEEP:
        dd = {mk: sim.underwriter(mk, spread=sp) for mk in CRYPTO}
        pc = pd.concat(dd.values()).groupby("t", as_index=False).sum()
        rows[sp] = uw_block(pc)
    chosen = None
    for sp in SWEEP:
        a = rows[sp]["2023_2024"]
        if a["total_pnl_usd"] > 0 and a["pct_positive_weeks"] >= 65:
            chosen = sp
            break
    return rows, chosen


def main():
    sw, chosen = sweep()
    assert chosen is not None, "no spread in the grid meets the 2023-24 criterion"
    sim.DEF_SPREAD_BPS = chosen
    SP = chosen
    byk = {}
    for mk in CRYPTO + EQ:
        r = sim.user_study([mk], SP)
        d = sim.load(mk)
        r["data"] = dict(rows=len(d), first=str(pd.to_datetime(d.t.iloc[0], unit="ms")), last=str(pd.to_datetime(d.t.iloc[-1], unit="ms")),
                         filled_missing_hours=d.attrs["n_filled_hours"], max_lev_tier=sim.MAX_LEV_TIER[mk], grid_bps=P.GRID_BPS[mk],
                         skew=P.SKEW[sim.CLASS[mk]], price_source="Binance spot 1h OHLC" if mk in CRYPTO else "Phoenix candles_v2 1h mark-price OHLC")
        byk[mk] = r
    pooled_c = sim.user_study(CRYPTO, SP)
    pooled_e = sim.user_study(EQ, SP)
    # out-of-sample view for crypto (entries 2025+) is informational: nothing is tuned on this data
    pooled_c_late = sim.user_study(CRYPTO, SP, t_mask=lambda t: t >= SPLIT)
    json.dump({"markets": byk, "pooled_crypto": pooled_c, "pooled_equities": pooled_e}, open(RES / "by_market.json", "w"), indent=1)

    ms = headline(CRYPTO, "crypto_pooled", pooled_c) + headline(EQ, "equities_pooled", pooled_e) \
        + headline(CRYPTO, "crypto_pooled_2025_2026_entries", pooled_c_late)
    for mk in CRYPTO + EQ:
        k = "L10_long"
        ms += [m(f"{mk}.{k}.perp.liq_rate_pct", byk[mk][k]["perp"]["liq_rate_pct"], DEFS["liq_rate"]),
               m(f"{mk}.{k}.perp.liq_then_close_beyond_liq_price_in_favour_pct", byk[mk][k]["perp"]["liq_then_close_beyond_liq_price_in_favour_pct"], DEFS["above_liq"]),
               m(f"{mk}.{k}.perp.liq_then_close_in_profit_vs_entry_pct", byk[mk][k]["perp"]["liq_then_close_in_profit_vs_entry_pct"], DEFS["profit"])]
    hl = {
        "assumptions": {
            "entry": "close of each hourly bar", "hold_hours": sim.HOLD, "vol": "trailing 720h realised, sqrt(24*365)",
            "skew_put_call": P.SKEW, "spread_bps_on_time_value": SP, "fee_rule": "ask = model + time_value*spread_bps/1e4 + notional*5bps/1e4 (funding 0)", "notional_fee": P.NOTIONAL_FEE, "funding": "none (perp funding and Unwicked funding add-on both 0)",
            "grid_bps": P.GRID_BPS, "max_lev_tier": sim.MAX_LEV_TIER, "perp_taker_fee": sim.PERP_TAKER,
            "crypto_range": "2023-01-01..2026-11-30 (Binance spot as proxy for Phoenix perp)",
            "equities_range": {k: [byk[k]["data"]["first"], byk[k]["data"]["last"]] for k in EQ},
            "n_positions": {"crypto_pooled": pooled_c["n_positions"], "equities_pooled": pooled_e["n_positions"]},
        },
        "metrics": ms,
    }
    json.dump(hl, open(RES / "headline.json", "w"), indent=1)

    # ---- underwriter
    dfs = {mk: sim.underwriter(mk, SP) for mk in CRYPTO + EQ}
    def pool(keys):
        x = pd.concat([dfs[k][["t", "dEq", "hedge_margin", "prem", "payoff", "hedge_pnl", "hedge_fee"]] for k in keys])
        return x.groupby("t", as_index=False).sum()
    uw = {
        "definition": {
            "book": f"Every hour per market the vault sells one ${sim.UW_NOTIONAL:.0f}-notional protected long (calls at the grid floor) and one protected short "
                    f"(puts at the grid ceiling), L={sim.UW_LEV}, 168 h, priced at ask = model + time_value*{SP}bps + 5bps*notional with trailing-30d vol and skew table. Held to expiry.",
            "hedge": f"Aggregate delta (sum q*N(d1) for calls, -q*N(-d1) for puts, vol re-estimated hourly) hedged on perps at each hourly close; "
                     f"taker fee {sim.HEDGE_FEE*1e4:.1f} bps on traded notional; no funding.",
            "pnl": "Hourly mark-to-market (open-option liability revalued with the model) + hedge PnL - hedge fees; the sum equals cash PnL because every position expires inside the sample.",
            "capital_at_risk": f"max over time of [hedge perp margin |H|*S/{sim.HEDGE_LEV:g} + max(0, -cumulative PnL)]: the margin the hedge needs plus the realised losses it must fund, hindsight over this path. Pooled: same on summed series.",
            "weeks": "calendar weeks (Mon-Sun), first and last partial weeks dropped.",
            "annualised": "total PnL / capital_at_risk * 365 / days.",
            "equities_caveat": "Phoenix equity candles run 24/7 (market-closed hours use order-book impact pricing) and cover under 13 months; earnings event variance not modelled.",
        },
        "per_market": {mk: uw_block(dfs[mk]) for mk in CRYPTO + EQ},
        "pooled_crypto": uw_block(pool(CRYPTO)),
        "pooled_all": uw_block(pool(CRYPTO + EQ)),
    }
    # equities-only window pooled: restrict crypto to the same window too, informational
    first_eq = int(min(dfs[k].t.iloc[0] for k in EQ))
    allp = pool(CRYPTO + EQ)
    uw["pooled_all_since_first_equity_data"] = sim.uw_stats(allp, allp.t >= first_eq)
    uw["pooled_crypto_since_first_equity_data"] = sim.uw_stats(pool(CRYPTO), pool(CRYPTO).t >= first_eq)
    uw["spread_sweep_pooled_crypto"] = {"selection_rule": "lowest spread_bps with 2023-24 pooled-crypto PnL > 0 and >= 65% positive weeks; chosen on 2023-24 only",
                                        "chosen_spread_bps": SP, "by_spread_bps": {str(k): v for k, v in sw.items()}}
    # legacy rule (2% on whole model value) for comparison, pooled crypto
    lg = {mk: sim.underwriter(mk, 0.02, mode="legacy") for mk in CRYPTO}
    uw["legacy_fee_rule_2pct_on_model_pooled_crypto"] = uw_block(pd.concat(lg.values()).groupby("t", as_index=False).sum())
    json.dump(uw, open(RES / "underwriter.json", "w"), indent=1)
    print(json.dumps({k: v["full_sample"] for k, v in uw["per_market"].items()}, indent=1)[:3000])
    print(json.dumps(uw["pooled_crypto"], indent=1)[:4000])


if __name__ == "__main__":
    main()
