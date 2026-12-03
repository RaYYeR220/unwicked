"""Cross-check the Python port against the Rust program's bs.json vectors.

Fixed-point scales (inferred from the vectors): prices and values 1e12, vol/skew/event_var 1e6.
Only the `vectors` list is checked (call, put, and deltas); other sections are on-chain-only.
"""
import json
from pathlib import Path
import pytest
import pricing as P

PATH = Path(__file__).resolve().parent.parent / "programs" / "unwicked" / "tests" / "vectors" / "bs.json"


def test_python_port_matches_bs_vectors():
    data = json.load(open(PATH))
    vecs = data["vectors"]
    assert vecs
    for v in vecs:
        S, K = int(v["S"]) / 1e12, int(v["K"]) / 1e12
        ev = int(v["event_var_ppm"]) / 1e6 if v.get("event_before_expiry") else 0.0
        args = (S, K, int(v["secs"]), int(v["sigma_atm"]) / 1e6, int(v["skew_put"]) / 1e6, int(v["skew_call"]) / 1e6, ev)
        tol = dict(rel=1e-5, abs=1e-8 * S)
        assert P.call_price(*args) == pytest.approx(int(v["call"]) / 1e12, **tol), v
        assert P.put_price(*args) == pytest.approx(int(v["put"]) / 1e12, **tol), v
        assert float(P.call_delta(*args)) == pytest.approx(int(v["call_delta"]) / 1e12, rel=1e-5, abs=1e-6), v
        assert float(P.put_delta(*args)) == pytest.approx(int(v["put_delta"]) / 1e12, rel=1e-5, abs=1e-6), v
