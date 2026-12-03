"""Python port of the on-chain protected-perp pricing formula (float64, zero rates).

All functions accept scalars or numpy arrays (broadcasting).
"""
import math
import numpy as np
from scipy.special import ndtr as N  # standard normal CDF

SECS_PER_YEAR = 31_536_000.0
SPREAD = 0.02          # multiplicative markup on model price
NOTIONAL_FEE = 0.0005  # 5 bps of notional
# Risk-oracle skew table stand-in (annualised vol per unit |ln(K/S)|), same for put/call side.
SKEW = {"crypto": 0.25, "equity": 0.20}
GRID_BPS = {"BTC": 50, "ETH": 50, "SOL": 50, "NVDA": 50, "TSLA": 50, "SPY": 25}


def strike_vol(S, K, sigma_atm, skew_put, skew_call):
    S = np.asarray(S, dtype=float)
    K = np.asarray(K, dtype=float)
    skew = np.where(K < S, skew_put, skew_call)
    return sigma_atm + skew * np.abs(np.log(K / S))


def total_variance(S, K, secs, sigma_atm, skew_put, skew_call, event_var=0.0):
    sig = strike_vol(S, K, sigma_atm, skew_put, skew_call)
    T = np.maximum(np.asarray(secs, dtype=float), 0.0) / SECS_PER_YEAR  # expired -> 0
    return np.where(np.asarray(secs, dtype=float) > 0, sig * sig * T + event_var, 0.0)  # secs<=0 -> intrinsic


def _d(S, K, w):
    sw = np.sqrt(w)
    with np.errstate(divide="ignore", invalid="ignore"):
        d1 = (np.log(S / K) + w / 2.0) / sw
    return d1, d1 - sw


def call_price(S, K, secs, sigma_atm, skew_put, skew_call, event_var=0.0):
    S, K = np.asarray(S, float), np.asarray(K, float)
    w = total_variance(S, K, secs, sigma_atm, skew_put, skew_call, event_var)
    d1, d2 = _d(S, K, np.where(w > 0, w, 1.0))
    val = S * N(d1) - K * N(d2)
    out = np.where(w > 0, val, np.maximum(S - K, 0.0))
    return out if out.ndim else float(out)


def put_price(S, K, secs, sigma_atm, skew_put, skew_call, event_var=0.0):
    S, K = np.asarray(S, float), np.asarray(K, float)
    w = total_variance(S, K, secs, sigma_atm, skew_put, skew_call, event_var)
    d1, d2 = _d(S, K, np.where(w > 0, w, 1.0))
    val = K * N(-d2) - S * N(-d1)
    out = np.where(w > 0, val, np.maximum(K - S, 0.0))
    return out if out.ndim else float(out)


def call_delta(S, K, secs, sigma_atm, skew_put, skew_call, event_var=0.0):
    """N(d1) with the strike-dependent vol held fixed (no smile-slope term)."""
    S, K = np.asarray(S, float), np.asarray(K, float)
    w = total_variance(S, K, secs, sigma_atm, skew_put, skew_call, event_var)
    d1, _ = _d(S, K, np.where(w > 0, w, 1.0))
    return np.where(w > 0, N(d1), (S > K).astype(float))


def put_delta(S, K, secs, sigma_atm, skew_put, skew_call, event_var=0.0):
    """Delta of the put = -N(-d1) (negative)."""
    S, K = np.asarray(S, float), np.asarray(K, float)
    w = total_variance(S, K, secs, sigma_atm, skew_put, skew_call, event_var)
    d1, _ = _d(S, K, np.where(w > 0, w, 1.0))
    return np.where(w > 0, -N(-d1), -(S < K).astype(float))


def snap_floor(S, L, spacing_bps, S_ref=None):
    """Highest grid strike <= S*(1-1/L); grid K_i = S_ref*(1+i*spacing_bps/1e4)."""
    S_ref = S if S_ref is None else S_ref
    step = spacing_bps / 1e4
    target = S * (1 - 1.0 / L)
    i = math.floor((target / S_ref - 1) / step + 1e-9)
    return S_ref * (1 + i * step)


def snap_ceiling(S, L, spacing_bps, S_ref=None):
    """Lowest grid strike >= S*(1+1/L)."""
    S_ref = S if S_ref is None else S_ref
    step = spacing_bps / 1e4
    target = S * (1 + 1.0 / L)
    i = math.ceil((target / S_ref - 1) / step - 1e-9)
    return S_ref * (1 + i * step)


def ask(model_total, notional):
    """ask = model*(1+2%) + notional*5bps (funding add-on = 0 in the backtest)."""
    return model_total * (1 + SPREAD) + notional * NOTIONAL_FEE


DEFAULT_SPREAD_BPS = 2000  # the report picks the spread on 2023-2024 data only
MIN_FEE_BPS = 5


def ask_v2(model_total, intrinsic_total, notional, spread_bps, min_fee_bps=MIN_FEE_BPS):
    """Current on-chain rule: ask = model + time_value*spread + notional*min_fee (funding 0 in the backtest).
    Float version: the program's ceil() on the two fee terms is ignored (sub-unit effect)."""
    tv = np.maximum(model_total - intrinsic_total, 0.0)
    return model_total + tv * spread_bps / 1e4 + notional * min_fee_bps / 1e4


def ask_legacy(model_total, notional, spread=SPREAD):
    return ask(model_total, notional) if spread == SPREAD else model_total * (1 + spread) + notional * NOTIONAL_FEE
