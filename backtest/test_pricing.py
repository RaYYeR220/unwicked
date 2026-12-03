import math
import numpy as np
import pricing as P


def test_known_value():
    c = P.call_price(100, 90, 7 * 86400, 0.65, 0.0, 0.0)
    p = P.put_price(100, 90, 7 * 86400, 0.65, 0.0, 0.0)
    assert abs(p - 0.50849239) < 1e-6
    assert abs(c - 10.50849239) < 1e-6


def test_put_call_parity():
    for K in (80, 95, 100, 120):
        for s in (3600, 86400, 30 * 86400):
            c = P.call_price(100, K, s, 0.5, 0.0, 0.0)
            p = P.put_price(100, K, s, 0.5, 0.0, 0.0)
            assert abs((c - p) - (100 - K)) < 1e-9


def test_parity_with_skew():
    # skew is a function of (S, K) only, so parity still holds
    c = P.call_price(100, 90, 7 * 86400, 0.5, 0.25, 0.25)
    p = P.put_price(100, 90, 7 * 86400, 0.5, 0.25, 0.25)
    assert abs((c - p) - 10) < 1e-9


def test_zero_variance_intrinsic():
    assert P.call_price(100, 90, 0, 0.5, 0, 0) == 10.0
    assert P.put_price(100, 110, 0, 0.5, 0, 0) == 10.0
    assert P.call_price(100, 110, 0, 0.5, 0, 0) == 0.0


def test_event_variance_raises_price():
    a = P.call_price(100, 90, 7 * 86400, 0.5, 0, 0)
    b = P.call_price(100, 90, 7 * 86400, 0.5, 0, 0, event_var=0.01)
    assert b > a


def test_skew_side():
    # K<S uses skew_put, K>S uses skew_call
    v1 = P.strike_vol(100, 90, 0.5, 0.25, 0.0)
    v2 = P.strike_vol(100, 110, 0.5, 0.25, 0.0)
    assert abs(v1 - (0.5 + 0.25 * math.log(100 / 90))) < 1e-12
    assert v2 == 0.5


def test_grid_snapping():
    assert abs(P.snap_floor(100, 10, 50) - 90.0) < 1e-9
    assert abs(P.snap_floor(100, 7, 50) - 85.5) < 1e-9      # 85.714 -> 85.5
    assert abs(P.snap_floor(100, 20, 25) - 95.0) < 1e-9
    assert abs(P.snap_ceiling(100, 10, 50) - 110.0) < 1e-9
    assert abs(P.snap_ceiling(100, 7, 50) - 114.5) < 1e-9   # 114.286 -> 114.5
    for L in (5, 10, 20):
        assert P.snap_floor(250.0, L, 50) <= 250.0 * (1 - 1 / L) + 1e-9
        assert P.snap_ceiling(250.0, L, 50) >= 250.0 * (1 + 1 / L) - 1e-9


def test_ask():
    assert abs(P.ask(100.0, 1000.0) - (102.0 + 0.5)) < 1e-12


def test_delta_bounds():
    d = P.call_delta(100, np.array([80, 100, 120.0]), 7 * 86400, 0.6, 0.2, 0.2)
    assert np.all(d > 0) and np.all(d < 1) and d[0] > d[1] > d[2]


def test_ask_v2():
    # model 12, intrinsic 10 -> time value 2; 1000 bps -> +0.2; notional 1000 * 5bps = 0.5
    assert abs(P.ask_v2(12.0, 10.0, 1000.0, 1000) - 12.7) < 1e-12
    assert abs(P.ask_v2(10.0, 10.0, 1000.0, 3000) - 10.5) < 1e-12
