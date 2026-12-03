"""Wick-loss study + underwriter simulation. Definitions are in README.md and in results/*.json.

Timing convention: a position is opened at the CLOSE of hourly bar i (entry price E = close[i]) and held
168 hourly bars; it settles at close[i+168]. Intra-hold extremes use bars i+1 .. i+168.
Trailing vol: std of the previous 720 hourly log-returns (ending at close[i]) * sqrt(24*365).
"""
import json
from pathlib import Path
import numpy as np
import pandas as pd
from numpy.lib.stride_tricks import sliding_window_view as swv

import pricing as P

DATA = Path(__file__).parent / "data"
HOLD = 168
VOLWIN = 720
LEVS = (5, 10, 20)
MAX_LEV_TIER = {"BTC": 40, "ETH": 25, "SOL": 25, "NVDA": 20, "TSLA": 20, "SPY": 20}
CLASS = {"BTC": "crypto", "ETH": "crypto", "SOL": "crypto", "NVDA": "equity", "TSLA": "equity", "SPY": "equity"}
PERP_TAKER = 0.00035   # 3.5 bps per side on notional (Phoenix taker fee)
HEDGE_FEE = 0.00035
HEDGE_LEV = 5.0        # leverage assumed for the vault's perp hedge margin
UW_NOTIONAL = 1000.0
UW_LEV = 10
DEF_SPREAD_BPS = 2000  # overridden by report.py after the 2023-24 selection


def load(market):
    if CLASS[market] == "crypto":
        d = pd.read_csv(DATA / f"{market}USDT_1h.csv")
        d = d[["t", "open", "high", "low", "close"]]
    else:  # Phoenix mark-price OHLC (what liquidations reference)
        d = pd.read_csv(DATA / f"{market}_phoenix_1h.csv")
        d = d[["t", "markOpen", "markHigh", "markLow", "markClose"]]
        d.columns = ["t", "open", "high", "low", "close"]
    d = d.dropna().drop_duplicates("t").set_index("t")
    full = np.arange(d.index[0], d.index[-1] + 1, 3_600_000)
    n_missing = len(full) - len(d)
    d = d.reindex(full)
    # fill missing hours (exchange maintenance) with a flat bar at the previous close
    d["close"] = d["close"].ffill()
    for k in ("open", "high", "low"):
        d[k] = d[k].fillna(d["close"])
    d.index.name = "t"
    d = d.reset_index()
    d.attrs["n_filled_hours"] = int(n_missing)
    return d


def trailing_vol(close):
    r = np.diff(np.log(close), prepend=np.nan)
    s = pd.Series(r).rolling(VOLWIN).std().to_numpy() * np.sqrt(24 * 365)
    return s  # s[i] uses returns ending at close[i]; valid from i = VOLWIN


def _pct(x, q):
    return float(np.percentile(x, q)) if len(x) else float("nan")


def perp_metrics(side, E, ST, minlow, maxhigh, L, maxlev, X=1.0):
    """Isolated perp. Margin X=1 (results in fractions of margin). Liquidation loss realised at the liq price
    (no liquidation penalty modelled); otherwise settle at ST with entry+exit taker fees."""
    n = len(E)
    notional = L * X
    if side == "long":
        liqp = E * (1 - 1 / L + 0.5 / maxlev)
        liq = minlow <= liqp
        fav_close = ST > liqp
        pnl_settle = notional * (ST / E - 1)
    else:
        liqp = E * (1 + 1 / L - 0.5 / maxlev)
        liq = maxhigh >= liqp
        fav_close = ST < liqp
        pnl_settle = notional * (1 - ST / E)
    pnl_liq = -(1 - 0.5 * L / maxlev) * X
    pnl = np.where(liq, pnl_liq - PERP_TAKER * notional, pnl_settle - 2 * PERP_TAKER * notional)
    profit = (ST > E) if side == "long" else (ST < E)
    loss = np.maximum(0.0, -pnl / X) * 100
    nl = int(liq.sum())
    return dict(
        n=n, liq_rate_pct=100 * liq.mean(),
        liq_then_close_beyond_liq_price_in_favour_pct=100 * float(fav_close[liq].mean()) if nl else None,
        liq_then_close_in_profit_vs_entry_pct=100 * float(profit[liq].mean()) if nl else None,
        wick_loss_rate_pct_of_all=100 * float((liq & fav_close).mean()),
        mean_loss_pct_of_margin=float(loss.mean()), p95_loss_pct_of_margin=_pct(loss, 95),
        mean_pnl_pct_of_margin=float(pnl.mean() * 100 / X),
        mean_loss_pct_given_liquidated=float(loss[liq].mean()) if nl else None,
    )


def stop_metrics(side, E, ST, K, o_win, l_win, h_win, L):
    """Stop at the same floor K as Unwicked (short: ceiling). Triggered when the hourly low (high) crosses K.
    Fill = K if that hour opened on the safe side of K, else that hour's open (gap slippage).
    Perp liquidation is IGNORED here (liq price lies inside the stop, so isolated margin would be liquidated
    first); this models a stop that always executes, i.e. a position with enough collateral to reach the stop."""
    n = len(E)
    q = L / E  # perp units for margin 1, notional L
    if side == "long":
        hit = l_win <= K[:, None]
    else:
        hit = h_win >= K[:, None]
    stopped = hit.any(1)
    j = hit.argmax(1)
    o_j = o_win[np.arange(n), j]
    if side == "long":
        fill = np.where(o_j > K, K, o_j)
        pnl_stop = q * (fill - E)
        pnl_settle = q * (ST - E)
        fav_close = ST > K
        profit = ST > E
    else:
        fill = np.where(o_j < K, K, o_j)
        pnl_stop = q * (E - fill)
        pnl_settle = q * (E - ST)
        fav_close = ST < K
        profit = ST < E
    notional = L
    pnl = np.where(stopped, pnl_stop - PERP_TAKER * notional * 2, pnl_settle - 2 * PERP_TAKER * notional)
    loss = np.maximum(0.0, -pnl) * 100
    ns = int(stopped.sum())
    return dict(
        n=n, stop_rate_pct=100 * stopped.mean(),
        stopped_then_close_beyond_stop_in_favour_pct=100 * float(fav_close[stopped].mean()) if ns else None,
        stopped_then_close_in_profit_vs_entry_pct=100 * float(profit[stopped].mean()) if ns else None,
        wick_loss_rate_pct_of_all=100 * float((stopped & fav_close).mean()),
        mean_loss_pct_of_margin=float(loss.mean()), p95_loss_pct_of_margin=_pct(loss, 95),
        mean_pnl_pct_of_margin=float(pnl.mean() * 100),
        mean_loss_pct_given_stopped=float(loss[stopped].mean()) if ns else None,
    )


def unwicked_metrics(side, E, ST, K, q, cost, minlow, maxhigh, L):
    """Margin X = 1. PnL = payoff - cost; payoff = q*max(0,ST-K) (long) / q*max(0,K-ST) (short)."""
    n = len(E)
    payoff = q * (np.maximum(0, ST - K) if side == "long" else np.maximum(0, K - ST))
    pnl = payoff - cost
    touched = (minlow <= K) if side == "long" else (maxhigh >= K)
    loss = np.maximum(0.0, -pnl) * 100
    profit = (ST > E) if side == "long" else (ST < E)
    # share of positions a stop/liquidation at the floor would have killed, yet the option paid out
    fav = (ST > K) if side == "long" else (ST < K)
    nt = int(touched.sum())
    return dict(
        n=n, liquidation_rate_pct=0.0,
        floor_touched_intrahold_rate_pct=100 * touched.mean(),
        touched_then_close_beyond_floor_in_favour_pct=100 * float(fav[touched].mean()) if nt else None,
        touched_then_close_in_profit_vs_entry_pct=100 * float(profit[touched].mean()) if nt else None,
        mean_loss_pct_of_margin=float(loss.mean()), p95_loss_pct_of_margin=_pct(loss, 95),
        max_loss_pct_of_margin=float(loss.max()),
        mean_pnl_pct_of_margin=float(pnl.mean() * 100),
        mean_all_in_cost_pct_of_margin=float(cost.mean() * 100),
        mean_fee_over_intrinsic_pct_of_margin=float((cost - 1.0).mean() * 100),
        mean_payoff_pct_of_margin=float(payoff.mean() * 100),
    )


def _cost(model, intrinsic, notional, spread, mode):
    if mode == 'legacy':  # spread = fraction applied to the whole model value
        return P.ask_legacy(model, notional, spread)
    return P.ask_v2(model, intrinsic, notional, spread)  # spread in bps on time value


def _market_arrays(market, spread, mode):
    d = load(market)
    o, h, l, c = (d[k].to_numpy() for k in ("open", "high", "low", "close"))
    N = len(c)
    sig = trailing_vol(c)
    skew = P.SKEW[CLASS[market]]
    spacing = P.GRID_BPS[market]
    idx = np.arange(VOLWIN, N - HOLD)
    E, ST, sg = c[idx], c[idx + HOLD], sig[idx]
    o_win = swv(o, HOLD)[idx + 1]
    l_win = swv(l, HOLD)[idx + 1]
    h_win = swv(h, HOLD)[idx + 1]
    base = dict(E=E, ST=ST, o_win=o_win, l_win=l_win, h_win=h_win, minlow=l_win.min(1), maxhigh=h_win.max(1),
                maxlev=np.full(len(idx), float(MAX_LEV_TIER[market])), t=d.t.to_numpy()[idx])
    per = {}
    for L in LEVS:
        for side in ("long", "short"):
            if side == "long":
                K = np.array([P.snap_floor(s, L, spacing) for s in E])
                q = 1.0 / (E - K)
                model = q * P.call_price(E, K, HOLD * 3600, sg, skew, skew)
            else:
                K = np.array([P.snap_ceiling(s, L, spacing) for s in E])
                q = 1.0 / (K - E)
                model = q * P.put_price(E, K, HOLD * 3600, sg, skew, skew)
            intr = q * (np.maximum(0, E - K) if side == 'long' else np.maximum(0, K - E))
            cost = _cost(model, intr, q * E, spread, mode)
            per[(L, side)] = dict(K=K, q=q, cost=cost)
    return base, per


def user_study(markets, spread=DEF_SPREAD_BPS, t_mask=None, mode='time_value'):
    """markets: list of symbols, positions pooled (exact pooling over positions). t_mask(t_ms)->bool array
    optionally restricts entry times."""
    parts = [_market_arrays(m, spread, mode) for m in markets]
    out = {"markets": list(markets)}

    def cat(get):
        a = np.concatenate([get(b, p) for b, p in parts])
        return a
    keep = np.ones(sum(len(b["E"]) for b, _ in parts), bool)
    if t_mask is not None:
        keep = t_mask(cat(lambda b, p: b["t"]))
    B = {k: cat(lambda b, p, k=k: b[k])[keep] for k in ("E", "ST", "o_win", "l_win", "h_win", "minlow", "maxhigh", "maxlev")}
    out["n_positions"] = int(keep.sum())
    for L in LEVS:
        for side in ("long", "short"):
            g = lambda k: cat(lambda b, p: p[(L, side)][k])[keep]  # noqa: E731
            K, q, cost = g("K"), g("q"), g("cost")
            out[f"L{L}_{side}"] = {
                "perp": perp_metrics(side, B["E"], B["ST"], B["minlow"], B["maxhigh"], L, B["maxlev"]),
                "stop_loss": stop_metrics(side, B["E"], B["ST"], K, B["o_win"], B["l_win"], B["h_win"], L),
                "unwicked": unwicked_metrics(side, B["E"], B["ST"], K, q, cost, B["minlow"], B["maxhigh"], L),
            }
    return out


def underwriter(market, spread=DEF_SPREAD_BPS, mode='time_value'):
    """Vault sells one $1000-notional protected long (calls at floor) and one protected short (puts at ceiling)
    at L=10 every hour, holds to expiry, delta-hedges the aggregate on perps hourly (3.5 bps on traded notional,
    no funding). Hourly PnL is mark-to-market (liability revalued with the model at the vault's current trailing
    vol); the sum equals cash PnL since every position settles inside the sample."""
    d = load(market)
    c = d.close.to_numpy()
    N = len(c)
    sig = trailing_vol(c)
    skew = P.SKEW[CLASS[market]]
    spacing = P.GRID_BPS[market]
    Nl = N - 1 - HOLD
    ent = np.arange(VOLWIN, Nl + 1)
    q = np.zeros(N)
    Kl = np.ones(N)
    Ks = np.ones(N)
    cost_l = np.zeros(N)
    cost_s = np.zeros(N)
    S0 = c[ent]
    q[ent] = UW_NOTIONAL / S0
    Kl[ent] = [P.snap_floor(s, UW_LEV, spacing) for s in S0]
    Ks[ent] = [P.snap_ceiling(s, UW_LEV, spacing) for s in S0]
    cl = q[ent] * P.call_price(S0, Kl[ent], HOLD * 3600, sig[ent], skew, skew)
    cs = q[ent] * P.put_price(S0, Ks[ent], HOLD * 3600, sig[ent], skew, skew)
    il = q[ent] * np.maximum(0, S0 - Kl[ent])
    is_ = q[ent] * np.maximum(0, Ks[ent] - S0)
    cost_l[ent] = _cost(cl, il, UW_NOTIONAL, spread, mode)
    cost_s[ent] = _cost(cs, is_, UW_NOTIONAL, spread, mode)
    T = np.arange(VOLWIN, N)
    Lval = np.zeros(len(T))
    H = np.zeros(len(T))
    payoff = np.zeros(len(T))
    prem = np.zeros(len(T))
    ages = np.arange(0, HOLD)
    secs = (HOLD - ages) * 3600.0
    CH = 3000
    for s0 in range(0, len(T), CH):
        tt = T[s0:s0 + CH]
        I = tt[:, None] - ages[None, :]          # alive-after-t positions
        valid = (I >= VOLWIN) & (I <= Nl)
        Ic = np.where(valid, I, 0)
        St = c[tt][:, None]
        sg = sig[tt][:, None]
        qi = np.where(valid, q[Ic], 0.0)
        kl, ks = Kl[Ic], Ks[Ic]
        args = (St, None, secs[None, :], sg, skew, skew)
        cp = P.call_price(St, kl, secs[None, :], sg, skew, skew)
        pp = P.put_price(St, ks, secs[None, :], sg, skew, skew)
        cd = P.call_delta(St, kl, secs[None, :], sg, skew, skew)
        pd_ = P.put_delta(St, ks, secs[None, :], sg, skew, skew)
        sl = slice(s0, s0 + len(tt))
        Lval[sl] = (qi * (cp + pp)).sum(1)
        H[sl] = (qi * (cd + pd_)).sum(1)
        # expiring at t: position entered at t-HOLD
        ie = tt - HOLD
        ve = (ie >= VOLWIN) & (ie <= Nl)
        iec = np.where(ve, ie, 0)
        St1 = c[tt]
        payoff[sl] = np.where(ve, q[iec] * (np.maximum(0, St1 - Kl[iec]) + np.maximum(0, Ks[iec] - St1)), 0.0)
        vn = (tt >= VOLWIN) & (tt <= Nl)
        prem[sl] = np.where(vn, cost_l[tt] + cost_s[tt], 0.0)
    S = c[T]
    Lprev = np.concatenate([[0.0], Lval[:-1]])
    Hprev = np.concatenate([[0.0], H[:-1]])
    Sprev = np.concatenate([[S[0]], S[:-1]])
    hedge_pnl = Hprev * (S - Sprev)
    hedge_fee = HEDGE_FEE * np.abs(H - Hprev) * S
    dEq = prem - payoff - (Lval - Lprev) + hedge_pnl - hedge_fee
    return pd.DataFrame({"t": d.t.to_numpy()[T], "dEq": dEq, "hedge_margin": np.abs(H) * S / HEDGE_LEV,
                         "prem": prem, "payoff": payoff, "hedge_pnl": hedge_pnl, "hedge_fee": hedge_fee})


def uw_stats(df, mask=None):
    """df has columns t, dEq, hedge_margin. Returns metrics dict."""
    if mask is not None:
        df = df[mask]
    if len(df) == 0:
        return {}
    ts = pd.to_datetime(df.t, unit="ms")
    eq = df.dEq.cumsum().to_numpy()
    peak = np.maximum.accumulate(np.concatenate([[0.0], eq]))[1:]
    dd = float((peak - eq).max())
    cap = float((df.hedge_margin.to_numpy() + np.maximum(0.0, -eq)).max())
    w = df.set_index(ts).dEq.resample("W-SUN").sum()
    # drop first/last partial weeks
    w = w.iloc[1:-1] if len(w) > 2 else w
    days = (ts.iloc[-1] - ts.iloc[0]).total_seconds() / 86400
    tot = float(eq[-1])
    return dict(
        total_pnl_usd=tot, days=days, capital_at_risk_usd=cap,
        pnl_pct_of_capital=100 * tot / cap if cap > 0 else None,
        annualised_return_pct_of_capital=100 * tot / cap * 365 / days if cap > 0 else None,
        max_drawdown_usd=dd, max_drawdown_pct_of_capital=100 * dd / cap if cap > 0 else None,
        worst_week_usd=float(w.min()), worst_week_pct_of_capital=100 * float(w.min()) / cap if cap > 0 else None,
        pct_positive_weeks=100 * float((w > 0).mean()), n_weeks=int(len(w)),
        premium_collected_usd=float(df.prem.sum()) if "prem" in df else None,
        payoff_paid_usd=float(df.payoff.sum()) if "payoff" in df else None,
        hedge_pnl_usd=float(df.hedge_pnl.sum()) if "hedge_pnl" in df else None,
        hedge_fees_usd=float(df.hedge_fee.sum()) if "hedge_fee" in df else None,
    )
